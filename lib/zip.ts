import {
  Transform,
  type Readable,
  type TransformCallback,
  type Writable,
} from "node:stream";
import { finished } from "node:stream/promises";
import { crc32, createInflateRaw } from "node:zlib";
import { toError } from "./helpers.js";

// the records of a zip, by their signatures
const LOCAL_FILE = 0x04034b50;
const DATA_DESCRIPTOR = 0x08074b50;
const CENTRAL_FILE = 0x02014b50;
const END = 0x06054b50;
const ZIP64_END = 0x06064b50;
const ZIP64_LOCATOR = 0x07064b50;
const DIGITAL_SIGNATURE = 0x05054b50;
const ARCHIVE_EXTRA_DATA = 0x08064b50;
// "PK00": a zip meant to be split, which fit in one piece
const SPLIT_MARKER = 0x30304b50;

/** The records that may follow an entry's data descriptor. */
const AFTER_DESCRIPTOR = new Set([
  LOCAL_FILE,
  CENTRAL_FILE,
  END,
  ZIP64_END,
  DIGITAL_SIGNATURE,
  ARCHIVE_EXTRA_DATA,
]);

const STORED = 0;
const DEFLATED = 8;

const ENCRYPTED = 0x0001;
const HAS_DESCRIPTOR = 0x0008;
const STRONG_ENCRYPTION = 0x0040;

const ZIP64_EXTRA = 0x0001;
const ZIP64_SIZE = 0xffffffff;

const LOCAL_FILE_LENGTH = 30;
const CENTRAL_FILE_LENGTH = 46;
const END_LENGTH = 22;
// the longest descriptor, with its signature and 8-byte sizes, and the
// signature of the record after it
const DESCRIPTOR_LOOKAHEAD = 4 + 4 + 16 + 4;

const EMPTY: Buffer = Buffer.alloc(0);

type Callback = (error?: Error | null) => void;

/** Thrown inside the reader when its input ends before the zip does. */
class InputEnded extends Error {
  /** The entry the input ended in. */
  path: string | undefined;
  /** The entry is stored with a data descriptor, whose end is found by it. */
  storedWithDescriptor = false;

  describe(received: number): Error {
    if (this.path === undefined) {
      return new Error(
        `The zip is cut short: it ends after ${received} bytes, before its end of central directory record`,
      );
    }
    if (this.storedWithDescriptor) {
      return new Error(
        `The zip ends after ${received} bytes, in ${this.path}: the zip is cut short, or ${this.path} is stored with a data descriptor that has no signature, which can't be found while streaming`,
      );
    }
    return new Error(
      `The zip is cut short: it ends after ${received} bytes, in ${this.path}`,
    );
  }
}

/**
 * The bytes written to a reader, which it takes as it needs them. A write
 * is acknowledged once the reader has taken its bytes, so the writer waits
 * while the reader is busy; after `close`, at once. Writes that wait are
 * taken together, so many small ones make one large one.
 */
class Input {
  #writes: { chunk: Buffer; callback: Callback }[] = [];
  #buffer = EMPTY;
  #ended = false;
  #closed = false;
  #error: Error | undefined;
  #wake: (() => void) | undefined;
  /** How many bytes the reader has read: where it is in the zip. */
  position = 0;
  /** How many bytes have been written. */
  received = 0;

  write(chunk: Buffer, callback: Callback): void {
    this.received += chunk.length;
    if (this.#closed || chunk.length === 0) {
      callback();
      return;
    }
    this.#writes.push({ chunk, callback });
    this.#signal();
  }

  /** No more bytes will come. */
  end(): void {
    this.#ended = true;
    this.#signal();
  }

  /** Fails what the reader waits for, now or next. */
  destroy(error: Error): void {
    this.#error = error;
    this.#signal();
  }

  /** The reader is done: every write is acknowledged from now on. */
  close(): void {
    this.#closed = true;
    this.#buffer = EMPTY;
    for (const { callback } of this.#writes.splice(0)) {
      callback();
    }
  }

  /** The next `length` bytes. */
  async read(length: number): Promise<Buffer> {
    while (this.#buffer.length < length) {
      if (!(await this.#more())) {
        throw new InputEnded();
      }
    }
    return this.#advance(length);
  }

  /** The next `length` bytes, left to be read: fewer at the input's end. */
  async peek(length: number): Promise<Buffer> {
    while (this.#buffer.length < length) {
      if (!(await this.#more())) {
        break;
      }
    }
    return this.#buffer.subarray(0, length);
  }

  /** Up to `length` bytes, at least one: none only at the input's end. */
  async take(length: number): Promise<Buffer | undefined> {
    if (this.#buffer.length === 0 && !(await this.#more())) {
      return undefined;
    }
    return this.#advance(Math.min(length, this.#buffer.length));
  }

  async skip(length: number): Promise<void> {
    for (let left = length; left > 0;) {
      const chunk = await this.take(left);
      if (chunk === undefined) {
        throw new InputEnded();
      }
      left -= chunk.length;
    }
  }

  /** Puts back the last bytes taken, which turned out not to be needed. */
  unread(bytes: Buffer): void {
    this.#buffer = Buffer.concat([bytes, this.#buffer]);
    this.position -= bytes.length;
  }

  #advance(length: number): Buffer {
    const bytes = this.#buffer.subarray(0, length);
    this.#buffer = this.#buffer.subarray(length);
    this.position += length;
    return bytes;
  }

  #signal(): void {
    const wake = this.#wake;
    this.#wake = undefined;
    wake?.();
  }

  /** Takes the waiting writes: false when none wait and none will come. */
  async #more(): Promise<boolean> {
    for (;;) {
      if (this.#error !== undefined) {
        throw this.#error;
      }
      if (this.#writes.length > 0) {
        break;
      }
      if (this.#ended) {
        return false;
      }
      await new Promise<void>((resolve) => {
        this.#wake = resolve;
      });
    }

    const writes = this.#writes.splice(0);
    const [only] = writes;
    this.#buffer =
      this.#buffer.length === 0 && writes.length === 1 && only !== undefined
        ? only.chunk
        : Buffer.concat([this.#buffer, ...writes.map(({ chunk }) => chunk)]);
    for (const { callback } of writes) {
      callback();
    }
    return true;
  }
}

/** What the zip says an entry's bytes are: their CRC-32 and size. */
interface Expected {
  crc: number;
  size: number;
}

/** The bytes all entries may inflate to, and have so far. */
interface Budget {
  readonly limit: number;
  used: number;
}

/** What an entry's local file header says. */
interface LocalFile {
  path: string;
  flags: number;
  method: number;
  crc: number;
  compressedSize: number;
  size: number;
  /** It has a Zip64 extra field, so its data descriptor has 8-byte sizes. */
  zip64: boolean;
}

function parseLocalFile(
  header: Buffer,
  name: Buffer,
  extra: Buffer,
): LocalFile {
  const file = {
    path: name.toString("utf8"),
    flags: header.readUInt16LE(6),
    method: header.readUInt16LE(8),
    crc: header.readUInt32LE(14),
    compressedSize: header.readUInt32LE(18),
    size: header.readUInt32LE(22),
    zip64: false,
  };

  for (let at = 0; at + 4 <= extra.length;) {
    const id = extra.readUInt16LE(at);
    const length = extra.readUInt16LE(at + 2);
    if (id === ZIP64_EXTRA) {
      // the sizes the header can't hold, in this order, as 8 bytes each
      const field = extra.subarray(at + 4, at + 4 + length);
      let offset = 0;
      const next = (value: number): number => {
        if (value !== ZIP64_SIZE || offset + 8 > field.length) {
          return value;
        }
        offset += 8;
        return Number(field.readBigUInt64LE(offset - 8));
      };
      file.size = next(file.size);
      file.compressedSize = next(file.compressedSize);
      file.zip64 = true;
      break;
    }
    at += 4 + length;
  }

  return file;
}

/**
 * The data descriptor at the start of `bytes`, for an entry of `compressed`
 * bytes, given `DESCRIPTOR_LOOKAHEAD` bytes. Its signature is optional and
 * its sizes take 4 or 8 bytes, so each layout is tried: the one whose
 * compressed size matches, and that a known record follows, if one does.
 */
function parseDescriptor(
  bytes: Buffer,
  compressed: number,
  zip64: boolean,
): (Expected & { length: number }) | undefined {
  const signed = bytes.readUInt32LE(0) === DATA_DESCRIPTOR;
  const widths = zip64 ? [8, 4] : [4, 8];
  const found: (Expected & { length: number; followed: boolean })[] = [];

  for (const start of signed ? [4, 0] : [0]) {
    for (const width of widths) {
      const read = (at: number) =>
        width === 4
          ? bytes.readUInt32LE(at)
          : Number(bytes.readBigUInt64LE(at));
      if (read(start + 4) === compressed) {
        const length = start + 4 + 2 * width;
        found.push({
          crc: bytes.readUInt32LE(start),
          size: read(start + 4 + width),
          length,
          followed: AFTER_DESCRIPTOR.has(bytes.readUInt32LE(length)),
        });
      }
    }
  }

  return found.find(({ followed }) => followed) ?? found[0];
}

/**
 * Where, in `bytes`, a data descriptor starts that ends a stored entry: its
 * signature, then the CRC-32 and the size of the entry's bytes so far, which
 * are `size` bytes of CRC-32 `crc` and then `bytes` up to it. A signature
 * whose descriptor isn't all there yet gives `wait`; none at all, the bytes
 * that can be let go, all but three, which may start a signature.
 */
function findStoredDescriptor(
  bytes: Buffer,
  size: number,
  crc: number,
): { found: number } | { wait: number } {
  const signature = Buffer.from([0x50, 0x4b, 0x07, 0x08]);
  for (let at = bytes.indexOf(signature); at !== -1;) {
    if (bytes.length < at + DESCRIPTOR_LOOKAHEAD) {
      return { wait: at };
    }
    const descriptor = parseDescriptor(bytes.subarray(at), size + at, false);
    if (
      descriptor?.size === size + at &&
      descriptor.crc === crc32(bytes.subarray(0, at), crc)
    ) {
      return { found: at };
    }
    at = bytes.indexOf(signature, at + 1);
  }
  return { wait: Math.max(0, bytes.length - 3) };
}

/** A zlib error as the entry's, with zlib's as its cause; others as they are. */
function corrupt(path: string, error: unknown): unknown {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && code.startsWith("Z_")
    ? new Error(`${path} is corrupt: ${(error as Error).message}`, {
        cause: error,
      })
    : error;
}

/** Writes a chunk to a stream, resolving once the stream has taken it. */
function write(stream: Writable, chunk: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    stream.write(chunk, (error) => {
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    });
  });
}

/**
 * An entry's bytes on their way to whoever reads them. They count towards
 * the budget, past which they fail with a RangeError, and, for an entry that
 * was opened, they fail at their end if their CRC-32 or size isn't what the
 * zip says.
 */
class EntryBytes extends Transform {
  verify = false;
  readonly #path: string;
  readonly #expected: Promise<Expected>;
  readonly #budget: Budget;
  #crc = 0;
  #size = 0;

  constructor(path: string, expected: Promise<Expected>, budget: Budget) {
    super();
    this.#path = path;
    this.#expected = expected;
    this.#budget = budget;
  }

  override _transform(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: TransformCallback,
  ): void {
    this.#budget.used += chunk.length;
    if (this.#budget.used > this.#budget.limit) {
      callback(
        new RangeError(
          `The zip inflates to more than ${this.#budget.limit} bytes, the maxUncompressedBytes limit, in ${this.#path}`,
        ),
      );
      return;
    }
    this.#size += chunk.length;
    if (this.verify) {
      this.#crc = crc32(chunk, this.#crc);
    }
    callback(null, chunk);
  }

  override _flush(callback: TransformCallback): void {
    this.#expected.then(
      ({ crc, size }) => {
        callback(this.verify ? this.#mismatch(crc, size) : null);
      },
      (error: unknown) => {
        callback(toError(error));
      },
    );
  }

  #mismatch(crc: number, size: number): Error | null {
    if (this.#size !== size) {
      return new Error(
        `${this.#path} is corrupt: it holds ${this.#size} bytes, not ${size}`,
      );
    }
    if (this.#crc !== crc) {
      return new Error(
        `${this.#path} is corrupt: its CRC-32 is ${this.#crc.toString(16)}, not ${crc.toString(16)}`,
      );
    }
    return null;
  }
}

/** One of the zip's entries, as the handler gets it. */
export interface ZipEntry {
  /** Its name in the zip, read as UTF-8. */
  readonly path: string;
  /**
   * Its bytes, inflated, which fail at their end if their CRC-32 or size
   * isn't what the zip says. Call it before the handler's first `await`, or
   * not at all: an entry not opened is read past.
   */
  open(): Readable;
}

/**
 * Called with each entry in zip order. The next entry waits until the
 * promise settles; if it rejects, the reader fails with its error.
 */
export type ZipEntryHandler = (entry: ZipEntry) => Promise<void>;

export interface ZipReaderOptions {
  /** The most bytes all the entries together may inflate to. */
  maxUncompressedBytes?: number;
}

/** Calls the handler, so that a throw is a rejection. */
async function handle(
  handler: ZipEntryHandler,
  entry: ZipEntry,
): Promise<void> {
  await handler(entry);
}

/** Reads the rest of an entry's bytes, once its handler is done. */
async function drain(bytes: Readable): Promise<void> {
  bytes.resume();
  await finished(bytes);
}

/** A promise, with what settles it. */
class Deferred<T> {
  readonly promise: Promise<T>;
  resolve!: (value: T) => void;
  reject!: (error: unknown) => void;

  constructor() {
    this.promise = new Promise<T>((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
    });
  }
}

/**
 * Reads a zip as its bytes are written, from the local file headers, and
 * hands each entry to the handler in turn. It never needs the central
 * directory at the end, so the zip can't be checked against it, but nothing
 * has to be kept until then either.
 *
 * Where an entry's data ends: where its local file header says. With a data
 * descriptor after the data, whose sizes the header doesn't hold: where the
 * deflate data ends, for a deflated entry, as zlib tells; and, for a stored
 * one, at the first descriptor whose signature, CRC-32 and sizes match the
 * bytes before it.
 *
 * `done` settles when the reader has read the end of central directory
 * record and the handler is done with every entry, or when it fails. Bytes
 * after the record are taken and ignored.
 */
export class ZipReader {
  readonly #input = new Input();
  readonly #handler: ZipEntryHandler;
  readonly #budget: Budget;
  // rejected by destroy, to stop the reader whatever it waits for
  readonly #stopped = new Deferred<never>();
  readonly done: Promise<void>;

  constructor(
    handler: ZipEntryHandler,
    { maxUncompressedBytes = Infinity }: ZipReaderOptions = {},
  ) {
    this.#handler = handler;
    this.#budget = { limit: maxUncompressedBytes, used: 0 };
    this.#stopped.promise.catch(() => undefined);
    this.done = this.#read();
    // whoever made the reader learns of a failure through done
    this.done.catch(() => undefined);
  }

  /** Gives the reader bytes; `callback` is called once it has taken them. */
  write(chunk: Buffer, callback: Callback): void {
    this.#input.write(chunk, callback);
  }

  /** Says no more bytes will come: a zip that isn't done is cut short. */
  end(): void {
    this.#input.end();
  }

  /**
   * Stops the reader: `done` fails with `error`, if it hasn't settled, and
   * so do the bytes of the entry it is on.
   */
  destroy(error: Error): void {
    this.#input.destroy(error);
    this.#stopped.reject(error);
  }

  async #read(): Promise<void> {
    try {
      for (let first = true; ; first = false) {
        const at = this.#input.position;
        const head = await this.#input.peek(4);
        if (head.length < 4) {
          throw new InputEnded();
        }

        const signature = head.readUInt32LE(0);
        if (signature === END) {
          await this.#input.read(END_LENGTH);
          this.#input.close();
          return;
        }
        if (!(await this.#record(signature, first))) {
          const bytes = [...head].map((byte) =>
            byte.toString(16).padStart(2, "0"),
          );
          throw new Error(
            `The zip is corrupt: at byte ${at} it holds no zip record but the bytes ${bytes.join(" ")}`,
          );
        }
      }
    } catch (error) {
      // the writer learns of the failure through done, not by waiting
      this.#input.close();
      throw error instanceof InputEnded
        ? error.describe(this.#input.received)
        : error;
    }
  }

  /** Reads the record with this signature: false if it isn't one. */
  async #record(signature: number, first: boolean): Promise<boolean> {
    const input = this.#input;
    switch (signature) {
      case LOCAL_FILE:
        await this.#entry();
        return true;

      case CENTRAL_FILE: {
        const header = await input.read(CENTRAL_FILE_LENGTH);
        await input.skip(
          header.readUInt16LE(28) +
            header.readUInt16LE(30) +
            header.readUInt16LE(32),
        );
        return true;
      }

      case ZIP64_END: {
        // its size counts the bytes after the size itself
        const header = await input.read(12);
        await input.skip(Number(header.readBigUInt64LE(4)));
        return true;
      }

      case ZIP64_LOCATOR:
        await input.skip(20);
        return true;

      case DIGITAL_SIGNATURE: {
        const header = await input.read(6);
        await input.skip(header.readUInt16LE(4));
        return true;
      }

      case ARCHIVE_EXTRA_DATA: {
        const header = await input.read(8);
        await input.skip(header.readUInt32LE(4));
        return true;
      }

      case DATA_DESCRIPTOR:
      case SPLIT_MARKER:
        // the marker a split zip starts with
        if (first) {
          await input.skip(4);
          return true;
        }
        return false;

      default:
        return false;
    }
  }

  async #entry(): Promise<void> {
    const header = await this.#input.read(LOCAL_FILE_LENGTH);
    const name = await this.#input.read(header.readUInt16LE(26));
    const extra = await this.#input.read(header.readUInt16LE(28));
    const file = parseLocalFile(header, name, extra);

    try {
      await this.#handleEntry(file);
    } catch (error) {
      if (error instanceof InputEnded) {
        error.path ??= file.path;
      }
      throw error;
    }
  }

  async #handleEntry(file: LocalFile): Promise<void> {
    if ((file.flags & (ENCRYPTED | STRONG_ENCRYPTION)) !== 0) {
      throw new Error(`${file.path} is encrypted, so it can't be read`);
    }

    const descriptor = (file.flags & HAS_DESCRIPTOR) !== 0;
    // whether the header gives the data's length, which it may with a
    // descriptor too
    const sized = !descriptor || file.compressedSize > 0;
    const supported = file.method === STORED || file.method === DEFLATED;
    const expected = new Deferred<Expected>();
    if (!descriptor) {
      expected.resolve({ crc: file.crc, size: file.size });
    }
    expected.promise.catch(() => undefined);
    const bytes = new EntryBytes(file.path, expected.promise, this.#budget);
    // a failure reaches the reader's owner through done, whoever reads these
    bytes.on("error", () => undefined);

    // an object, as the handler changes it out of the compiler's sight
    const state = { opened: false, passed: false };
    const handled = handle(this.#handler, {
      path: file.path,
      open: () => {
        if (state.opened || state.passed) {
          throw new Error(
            `${file.path} was opened twice, or after its handler's first await`,
          );
        }
        if (!supported) {
          throw new Error(
            `${file.path} is compressed with method ${file.method}, which can't be read: only stored and deflated entries can`,
          );
        }
        state.opened = true;
        bytes.verify = true;
        return bytes;
      },
    });
    state.passed = true;

    if (!supported) {
      // it was not opened, or the handler failed: read past it
      handled.catch(() => undefined);
      await this.#skipUnsupported(file, sized, descriptor);
      await Promise.race([handled, this.#stopped.promise]);
      return;
    }

    if (!state.opened) {
      bytes.resume();
    }
    const read = this.#transfer(file, bytes, sized).then(async (compressed) => {
      if (descriptor) {
        expected.resolve(await this.#descriptor(file, compressed));
      }
    });
    const consumed = handled.then(() => drain(bytes));

    try {
      await Promise.race([
        Promise.all([read, consumed]),
        this.#stopped.promise,
      ]);
    } catch (error) {
      expected.reject(error);
      read.catch(() => undefined);
      consumed.catch(() => undefined);
      if (error instanceof InputEnded) {
        error.path ??= file.path;
        bytes.destroy(error.describe(this.#input.received));
      } else {
        bytes.destroy(toError(error));
      }
      throw error;
    }
  }

  /** Reads past an entry that can't be inflated, if its size is known. */
  async #skipUnsupported(
    file: LocalFile,
    sized: boolean,
    descriptor: boolean,
  ): Promise<void> {
    if (!sized) {
      throw new Error(
        `${file.path} is compressed with method ${file.method}, and its size is known only after it: it can't be read past`,
      );
    }
    await this.#input.skip(file.compressedSize);
    if (descriptor) {
      await this.#descriptor(file, file.compressedSize);
    }
  }

  /** Moves an entry's data to its bytes: the compressed length it read. */
  async #transfer(
    file: LocalFile,
    bytes: EntryBytes,
    sized: boolean,
  ): Promise<number> {
    try {
      if (file.method === DEFLATED) {
        return await this.#inflate(file, bytes, sized);
      }
      return sized
        ? await this.#copy(file.compressedSize, bytes)
        : await this.#scanStored(bytes);
    } catch (error) {
      // the bytes failed first, such as past the budget
      throw bytes.errored ?? corrupt(file.path, error);
    }
  }

  async #copy(length: number, bytes: EntryBytes): Promise<number> {
    for (let left = length; left > 0;) {
      const chunk = await this.#input.take(left);
      if (chunk === undefined) {
        throw new InputEnded();
      }
      left -= chunk.length;
      await write(bytes, chunk);
    }
    bytes.end();
    return length;
  }

  /** Copies a stored entry of unknown size, up to its data descriptor. */
  async #scanStored(bytes: EntryBytes): Promise<number> {
    let size = 0;
    let crc = 0;
    let held = EMPTY;

    for (;;) {
      // a descriptor is followed by a record, at least the end record, so
      // the input can't end with the bytes that would hold one
      const chunk = await this.#input.take(Infinity);
      if (chunk === undefined) {
        const error = new InputEnded();
        error.storedWithDescriptor = true;
        throw error;
      }

      const scanned = Buffer.concat([held, chunk]);
      const result = findStoredDescriptor(scanned, size, crc);
      const end = "found" in result ? result.found : result.wait;
      const data = scanned.subarray(0, end);
      size += data.length;
      crc = crc32(data, crc);
      if (data.length > 0) {
        await write(bytes, data);
      }

      if ("found" in result) {
        this.#input.unread(scanned.subarray(end));
        bytes.end();
        return size;
      }
      held = scanned.subarray(end);
    }
  }

  /**
   * Inflates a deflated entry into its bytes. With no size to go by, the
   * entry ends where zlib stops taking input, which is where the deflate
   * data ends: what it didn't take goes back to the input.
   */
  async #inflate(
    file: LocalFile,
    bytes: EntryBytes,
    sized: boolean,
  ): Promise<number> {
    if (sized && file.compressedSize === 0) {
      // nothing to inflate, as some writers give an empty entry
      bytes.end();
      return 0;
    }

    const inflater = createInflateRaw();
    inflater.on("error", (error) => {
      bytes.destroy(toError(corrupt(file.path, error)));
    });
    bytes.on("close", () => {
      // the bytes failed or were destroyed: the data goes nowhere now
      if (!bytes.writableFinished) {
        inflater.destroy();
      }
    });
    inflater.pipe(bytes);

    let fed = 0;
    for (;;) {
      const left = sized ? file.compressedSize - fed : Infinity;
      if (left === 0) {
        break;
      }
      const chunk = await this.#input.take(left);
      if (chunk === undefined) {
        throw new InputEnded();
      }
      await write(inflater, chunk);
      fed += chunk.length;

      const over = fed - inflater.bytesWritten;
      if (!sized && over > 0) {
        this.#input.unread(chunk.subarray(chunk.length - over));
        fed -= over;
        break;
      }
    }

    inflater.end();
    await finished(inflater, { readable: false });
    return fed;
  }

  /** Reads the data descriptor after an entry of `compressed` bytes. */
  async #descriptor(file: LocalFile, compressed: number): Promise<Expected> {
    const head = await this.#input.peek(DESCRIPTOR_LOOKAHEAD);
    // a descriptor is followed by a record, at least the end record: with
    // fewer bytes, the zip is cut short, and a shorter layout would misread
    // what there is of a longer one
    if (head.length < DESCRIPTOR_LOOKAHEAD) {
      throw new InputEnded();
    }
    const descriptor = parseDescriptor(head, compressed, file.zip64);
    if (descriptor === undefined) {
      throw new Error(
        `${file.path} is corrupt: no data descriptor for its ${compressed} bytes follows them`,
      );
    }
    await this.#input.skip(descriptor.length);
    return { crc: descriptor.crc, size: descriptor.size };
  }
}
