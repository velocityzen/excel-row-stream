import { crc32, deflateRawSync } from "node:zlib";
import { ZipReader, type ZipReaderOptions } from "../../lib/zip.js";

/**
 * An entry for `writeZip`. Its data is stored or deflated, and may be
 * followed by a data descriptor, with or without its signature, in which
 * case the local file header leaves the CRC-32 and the sizes out, unless
 * `sizesInHeader`. With `zip64`, the sizes are in a Zip64 extra field, and
 * a descriptor's take 8 bytes.
 */
export interface ZipEntrySpec {
  path: string;
  data: Uint8Array;
  method?: "stored" | "deflated";
  /** The deflate level, 0 to 9. */
  level?: number;
  descriptor?: "none" | "signed" | "unsigned";
  sizesInHeader?: boolean;
  zip64?: boolean;
  /** With `zip64`, the sizes the extra field holds: both, by default. */
  zip64Fields?: "both" | "size" | "compressedSize";
  /** Flags to add, such as 0x0001 for an encrypted entry. */
  flags?: number;
  /** A compression method number to write in place of the real one. */
  methodNumber?: number;
}

export interface ZipSpec {
  /** The zip's comment, after its end of central directory record. */
  comment?: Uint8Array;
  /** Zip64 end of central directory records before the end record. */
  zip64End?: boolean;
  /** A marker the zip starts with, as a split zip does. */
  marker?: "spanned" | "split";
  /** A digital signature record after the central directory. */
  signature?: Uint8Array;
  /** An archive extra data record before the central directory. */
  archiveExtra?: Uint8Array;
}

const UTF8_NAMES = 0x0800;
const HAS_DESCRIPTOR = 0x0008;
const ZIP64_SIZE = 0xffffffff;
// 1980-01-01, the first date a zip can hold
const DOS_DATE = 0x21;

function u16(value: number): Buffer {
  const bytes = Buffer.alloc(2);
  bytes.writeUInt16LE(value);
  return bytes;
}

function u32(value: number): Buffer {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(value);
  return bytes;
}

function u64(value: number): Buffer {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt(value));
  return bytes;
}

/** The bytes of an entry's data, as the zip holds them. */
export function compressedData(entry: ZipEntrySpec): Buffer {
  return entry.method === "deflated"
    ? deflateRawSync(entry.data, { level: entry.level ?? 6 })
    : Buffer.from(entry.data);
}

// CRC-32's table: each byte's effect on the register, and which byte has
// an effect with a given top byte, which is one byte for each
const CRC_TABLE = Array.from({ length: 256 }, (_, byte) => {
  let value = byte;
  for (let bit = 0; bit < 8; bit += 1) {
    value = value & 1 ? (value >>> 1) ^ 0xedb88320 : value >>> 1;
  }
  return value >>> 0;
});
const CRC_BY_TOP_BYTE = new Map(
  CRC_TABLE.map((value, byte) => [value >>> 24, byte]),
);

/**
 * The data with four bytes after it that make its CRC-32 `target`: the
 * register is four bytes, and four bytes set it to anything.
 */
export function withCrc(data: Uint8Array, target: number): Buffer {
  // which table entry each of the four steps must use, found backwards from
  // the register `target` leaves
  let register = ~target >>> 0;
  const steps: number[] = [];
  for (let i = 0; i < 4; i += 1) {
    const step = CRC_BY_TOP_BYTE.get(register >>> 24) ?? 0;
    steps.unshift(step);
    register = ((register ^ (CRC_TABLE[step] ?? 0)) << 8) >>> 0;
  }

  // the bytes that make the data's register use them
  register = ~crc32(data) >>> 0;
  const bytes = steps.map((step) => {
    const byte = (register ^ step) & 0xff;
    register = ((register >>> 8) ^ (CRC_TABLE[step] ?? 0)) >>> 0;
    return byte;
  });

  const out = Buffer.concat([data, Buffer.from(bytes)]);
  if (crc32(out) !== target >>> 0) {
    throw new Error(`withCrc gave ${crc32(out)}, not ${target}`);
  }
  return out;
}

/** Where a field of one of a zip's records is, for mutations that aim. */
export interface ZipField {
  /** The record and the field, such as `local.flags` or `end.comment`. */
  name: string;
  offset: number;
  length: number;
}

/** Collects a zip's bytes, and where each field goes. */
class ZipBuilder {
  readonly parts: Buffer[] = [];
  readonly fields: ZipField[] = [];
  offset = 0;

  add(record: string, fields: [string, Buffer][]): void {
    for (const [name, bytes] of fields) {
      this.fields.push({
        name: `${record}.${name}`,
        offset: this.offset,
        length: bytes.length,
      });
      this.parts.push(bytes);
      this.offset += bytes.length;
    }
  }
}

/**
 * Writes a zip of these entries, each laid out as its spec says, with a
 * central directory that agrees with them, and says where each field is.
 */
export function writeZipLayout(
  entries: readonly ZipEntrySpec[],
  spec: ZipSpec = {},
): { zip: Buffer; fields: ZipField[] } {
  const zip = new ZipBuilder();
  if (spec.marker !== undefined) {
    zip.add("marker", [
      ["signature", u32(spec.marker === "spanned" ? 0x08074b50 : 0x30304b50)],
    ]);
  }

  const central: [string, Buffer][][] = [];
  for (const entry of entries) {
    const name = Buffer.from(entry.path, "utf8");
    const data = compressedData(entry);
    const crc = crc32(entry.data);
    const descriptor = entry.descriptor ?? "none";
    const zip64 = entry.zip64 ?? false;
    const method = entry.methodNumber ?? (entry.method === "deflated" ? 8 : 0);
    const flags =
      UTF8_NAMES |
      (descriptor === "none" ? 0 : HAS_DESCRIPTOR) |
      (entry.flags ?? 0);
    // with a descriptor, the header gives the sizes only if asked
    const inHeader = descriptor === "none" || (entry.sizesInHeader ?? false);
    const version = u16(zip64 ? 45 : 20);
    const start = zip.offset;

    // the extra field holds the sizes the header doesn't: the size first
    const fields = entry.zip64Fields ?? "both";
    const inExtra = {
      size: zip64 && fields !== "compressedSize",
      compressedSize: zip64 && fields !== "size",
    };
    const extraSizes = [
      ...(inExtra.size ? [u64(inHeader ? entry.data.length : 0)] : []),
      ...(inExtra.compressedSize ? [u64(inHeader ? data.length : 0)] : []),
    ];
    const localExtra = zip64
      ? Buffer.concat([u16(0x0001), u16(8 * extraSizes.length), ...extraSizes])
      : Buffer.alloc(0);
    const headerSize = (size: number, extra: boolean) => {
      if (extra) {
        return ZIP64_SIZE;
      }
      return inHeader ? size : 0;
    };
    zip.add("local", [
      ["signature", u32(0x04034b50)],
      ["version", version],
      ["flags", u16(flags)],
      ["method", u16(method)],
      ["time", u16(0)],
      ["date", u16(DOS_DATE)],
      ["crc", u32(inHeader ? crc : 0)],
      ["compressedSize", u32(headerSize(data.length, inExtra.compressedSize))],
      ["size", u32(headerSize(entry.data.length, inExtra.size))],
      ["nameLength", u16(name.length)],
      ["extraLength", u16(localExtra.length)],
      ["name", name],
      ["extra", localExtra],
      ["data", data],
    ]);

    if (descriptor !== "none") {
      const size = zip64 ? u64 : u32;
      zip.add("descriptor", [
        ...(descriptor === "signed"
          ? [["signature", u32(0x08074b50)] as [string, Buffer]]
          : []),
        ["crc", u32(crc)],
        ["compressedSize", size(data.length)],
        ["size", size(entry.data.length)],
      ]);
    }

    const centralExtra = zip64
      ? Buffer.concat([
          u16(0x0001),
          u16(24),
          u64(entry.data.length),
          u64(data.length),
          u64(start),
        ])
      : Buffer.alloc(0);
    central.push([
      ["signature", u32(0x02014b50)],
      ["versionMadeBy", version],
      ["version", version],
      ["flags", u16(flags)],
      ["method", u16(method)],
      ["time", u16(0)],
      ["date", u16(DOS_DATE)],
      ["crc", u32(crc)],
      ["compressedSize", u32(zip64 ? ZIP64_SIZE : data.length)],
      ["size", u32(zip64 ? ZIP64_SIZE : entry.data.length)],
      ["nameLength", u16(name.length)],
      ["extraLength", u16(centralExtra.length)],
      ["commentLength", u16(0)],
      ["disk", u16(0)],
      ["internalAttributes", u16(0)],
      ["externalAttributes", u32(0)],
      ["offset", u32(zip64 ? ZIP64_SIZE : start)],
      ["name", name],
      ["extra", centralExtra],
    ]);
  }

  if (spec.archiveExtra !== undefined) {
    zip.add("archiveExtra", [
      ["signature", u32(0x08064b50)],
      ["length", u32(spec.archiveExtra.length)],
      ["data", Buffer.from(spec.archiveExtra)],
    ]);
  }

  const centralStart = zip.offset;
  for (const record of central) {
    zip.add("central", record);
  }
  if (spec.signature !== undefined) {
    zip.add("signature", [
      ["signature", u32(0x05054b50)],
      ["length", u16(spec.signature.length)],
      ["data", Buffer.from(spec.signature)],
    ]);
  }
  const centralSize = zip.offset - centralStart;

  if (spec.zip64End === true) {
    const zip64EndStart = zip.offset;
    zip.add("zip64End", [
      ["signature", u32(0x06064b50)],
      ["length", u64(44)],
      ["versionMadeBy", u16(45)],
      ["version", u16(45)],
      ["disk", u32(0)],
      ["centralDisk", u32(0)],
      ["entriesOnDisk", u64(entries.length)],
      ["entries", u64(entries.length)],
      ["centralSize", u64(centralSize)],
      ["centralOffset", u64(centralStart)],
    ]);
    zip.add("zip64Locator", [
      ["signature", u32(0x07064b50)],
      ["disk", u32(0)],
      ["offset", u64(zip64EndStart)],
      ["disks", u32(1)],
    ]);
  }

  const comment = Buffer.from(spec.comment ?? new Uint8Array());
  zip.add("end", [
    ["signature", u32(0x06054b50)],
    ["disk", u16(0)],
    ["centralDisk", u16(0)],
    ["entriesOnDisk", u16(entries.length)],
    ["entries", u16(entries.length)],
    ["centralSize", u32(centralSize)],
    ["centralOffset", u32(centralStart)],
    ["commentLength", u16(comment.length)],
    ["comment", comment],
  ]);

  return { zip: Buffer.concat(zip.parts), fields: zip.fields };
}

/** Writes a zip of these entries, each laid out as its spec says. */
export function writeZip(
  entries: readonly ZipEntrySpec[],
  spec: ZipSpec = {},
): Buffer {
  return writeZipLayout(entries, spec).zip;
}

/** What `unzip` read: each entry's path, and its bytes if it was opened. */
export interface Unzipped {
  path: string;
  data?: Buffer;
}

/**
 * What a handler does with an entry: read it, skip it, read it slowly,
 * open it after an await, which fails, throw, open it and never read, or
 * never settle.
 */
export type Behavior =
  "read" | "skip" | "slow" | "late" | "throw" | "stall" | "hang";

export interface UnzipOptions extends ZipReaderOptions {
  /** Whether to open an entry: all are, by default. */
  open?: (path: string) => boolean;
  /** What to do with the entry at `index`: in place of `open`. */
  behave?: (index: number, path: string) => Behavior;
  /** Wait for each write to be taken before the next; or write them all. */
  oneAtATime?: boolean;
  /** Destroys the reader with the error "stopped" after this many ms. */
  destroyAfter?: number;
}

/** The handler's error for an entry it throws on. */
export function thrownFor(path: string): Error {
  return new Error(`the handler threw on ${path}`);
}

/** Reads an entry's bytes, pausing between chunks if `slow`. */
async function readAll(bytes: AsyncIterable<unknown>, slow: boolean) {
  const data: Buffer[] = [];
  for await (const chunk of bytes) {
    data.push(chunk as Buffer);
    if (slow) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
  return Buffer.concat(data);
}

function write(reader: ZipReader, chunk: Uint8Array): Promise<void> {
  return new Promise((resolve, reject) => {
    reader.write(Buffer.from(chunk), (error) => {
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    });
  });
}

/**
 * Writes the chunks to the reader and ends it: each once the last is taken,
 * as a stream's writable side does, or all at once, as many small writes
 * that wait come together.
 */
export async function feed(
  reader: ZipReader,
  chunks: readonly Uint8Array[],
  oneAtATime = true,
): Promise<void> {
  if (oneAtATime) {
    for (const chunk of chunks) {
      await write(reader, chunk);
    }
  } else {
    await Promise.all(chunks.map((chunk) => write(reader, chunk)));
  }
  reader.end();
}

/** Reads a zip, given in these chunks, with a ZipReader. */
export async function unzip(
  chunks: readonly Uint8Array[],
  {
    open = () => true,
    behave = (_, path) => (open(path) ? "read" : "skip"),
    oneAtATime = true,
    destroyAfter,
    ...options
  }: UnzipOptions = {},
): Promise<Unzipped[]> {
  const entries: Unzipped[] = [];
  let index = 0;
  const reader = new ZipReader(async (entry) => {
    const { path } = entry;
    const behavior = behave(index++, path);
    switch (behavior) {
      case "skip":
        entries.push({ path });
        return;
      case "throw":
        throw thrownFor(path);
      case "late":
        await Promise.resolve();
        entry.open();
        return;
      case "stall":
        entry.open();
        await new Promise(() => undefined);
        return;
      case "hang":
        await new Promise(() => undefined);
        return;
      case "read":
      case "slow": {
        const data = await readAll(entry.open(), behavior === "slow");
        entries.push({ path, data });
        return;
      }
    }
  }, options);

  let timer: NodeJS.Timeout | undefined;
  if (destroyAfter !== undefined) {
    timer = setTimeout(() => {
      reader.destroy(new Error("stopped"));
    }, destroyAfter);
  }
  const fed = feed(reader, chunks, oneAtATime);
  fed.catch(() => undefined);
  try {
    await reader.done;
  } finally {
    clearTimeout(timer);
  }
  return entries;
}
