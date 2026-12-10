import { Duplex, pipeline, Transform, type Readable } from "node:stream";
import { finished } from "node:stream/promises";
import { crc32 } from "node:zlib";
import unzipper, { type Entry } from "unzipper";
import {
  addSecondsToTimeFormats,
  dropEmptyValues,
  isEmptyRow,
  toError,
} from "./helpers.js";
import { checkOptions } from "./options.js";
import {
  emptyWorkbookStyles,
  parseWorkbookInfo,
  parseWorkbookRels,
  parseWorkbookSharedStrings,
  parseWorkbookStyles,
} from "./parts.js";
import { partKind, sheetAction, spooledSheetName, type Known } from "./plan.js";
import { Spool, type Spooled } from "./spool.js";
import type {
  RowWithValues,
  WorkbookSharedStrings,
  WorkbookStyles,
  WorkbookStreamOptions,
} from "./types.js";
import { createSheetHandler } from "./worksheet.js";
import { Gate, parseXml } from "./xml.js";

const SIGNATURE_LENGTH = 4;

// how a zip starts: a local file header, or, empty, the end of the central
// directory; and a spanned zip's marker
const ZIP_SIGNATURES = [
  Buffer.from([0x50, 0x4b, 0x03, 0x04]),
  Buffer.from([0x50, 0x4b, 0x05, 0x06]),
  Buffer.from([0x50, 0x4b, 0x07, 0x08]),
];

// how an OLE2 compound file starts, as a password-protected workbook and an
// .xls file do, rather than a zip
const OLE2_SIGNATURE = Buffer.from([0xd0, 0xcf, 0x11, 0xe0]);

/**
 * An error for a file whose first bytes show it isn't a zip, or undefined
 * if they start one, or may: `start` holds four bytes, or all the file's.
 */
function checkSignature(start: Buffer): Error | undefined {
  if (start.equals(OLE2_SIGNATURE)) {
    return new Error(
      "The file is an OLE2 compound file, not a zip: a password-protected workbook or an .xls file, which can't be read",
    );
  }

  const startsLike = (signature: Buffer) =>
    signature.subarray(0, start.length).equals(start);
  if (ZIP_SIGNATURES.some(startsLike) || startsLike(OLE2_SIGNATURE)) {
    return undefined;
  }

  const bytes = [...start].map((byte) => byte.toString(16).padStart(2, "0"));
  return new Error(
    `The file isn't a zip, so it isn't an xlsx file: it starts with the bytes ${bytes.join(" ")}`,
  );
}

/** The bytes all the zip's entries may inflate to, and have so far. */
interface InflateBudget {
  readonly limit: number;
  used: number;
}

/**
 * An entry's data. Its bytes count towards the budget, past which it fails
 * with a RangeError, and it fails at its end if its CRC-32 doesn't match the
 * one in its header, so a corrupt entry that still inflates fails rather
 * than giving wrong rows. Entries with a data descriptor keep their CRC-32
 * after the data, which unzipper doesn't pass on: those go unchecked, as do
 * parts that are only drained, whose bytes nothing reads.
 */
function inflate(
  entry: Entry,
  budget: InflateBudget,
  verify: boolean,
): Readable {
  const { flags, crc32: expected } = entry.vars;
  const checkCrc = verify && (flags & 0x08) === 0;
  let crc = 0;

  const check = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      budget.used += chunk.length;
      if (budget.used > budget.limit) {
        callback(
          new RangeError(
            `The zip inflates to more than ${budget.limit} bytes, the maxUncompressedBytes limit, in ${entry.path}`,
          ),
        );
        return;
      }
      if (checkCrc) {
        crc = crc32(chunk, crc);
      }
      callback(null, chunk);
    },
    flush(callback) {
      callback(
        !checkCrc || crc === expected
          ? null
          : new Error(
              `${entry.path} is corrupt: its CRC-32 is ${crc.toString(16)}, not ${expected.toString(16)}`,
            ),
      );
    },
  });

  // errors reach the consumer through check, and its destroy reaches entry
  return pipeline(entry, check, () => undefined);
}

/** A copy without `g` and `y`, so `test` keeps no state between sheets. */
function statelessRegExp(regex: RegExp): RegExp {
  return regex.global || regex.sticky
    ? new RegExp(regex.source, regex.flags.replace(/[gy]/g, ""))
    : regex;
}

interface SpooledSheet {
  path: string;
  data: Promise<Spooled>;
}

/** @internal Settings for tests, which the package doesn't export. */
export interface WorkbookStreamInternals {
  /** How many bytes of spooled sheets are held in memory. */
  spoolMemory?: number;
  /** Called with the zip path of each sheet the stream spools. */
  onSpool?: (path: string) => void;
}

export function createExcelWorkbookStream(
  options: WorkbookStreamOptions,
  internals: WorkbookStreamInternals = {},
): Duplex {
  checkOptions(options);
  const {
    matchSheet,
    dropEmptyRows = false,
    dropEmptyCells = false,
    alwaysAddSecondsToCustomTimeFormat = true,
    maxUncompressedBytes = Infinity,
  } = options;

  const sheetPattern = statelessRegExp(matchSheet);
  const matches = (name: string) => sheetPattern.test(name);
  const abort = new AbortController();
  const { signal } = abort;
  const gate = new Gate();
  const spool = new Spool(internals.spoolMemory);
  const spooled: SpooledSheet[] = [];

  // what the parts read so far say
  const known: Known = { styles: false, sharedStrings: false };
  let styles: WorkbookStyles | undefined;
  let sharedStrings: WorkbookSharedStrings | undefined;
  let sawWorksheet = false;
  const budget = { limit: maxUncompressedBytes, used: 0 };

  // Entries are handled one at a time in zip order. unzipper can emit the
  // next entry while the last few kilobytes of the previous one are still
  // unread, and two sheets must not push rows at the same time.
  let queue = Promise.resolve();
  let zipEnded = false;
  let pendingWrite: ((error?: Error | null) => void) | undefined;
  // the first bytes of the file, until there are enough to tell what it is
  let start: Buffer | undefined = Buffer.alloc(0);
  // the zip paths of the parts read so far, lowercased
  const partPaths = new Map<string, string>();

  function fail(error: unknown): void {
    if (!stream.destroyed) {
      stream.destroy(toError(error));
    }
  }

  const inflated = (entry: Entry, verify = true) =>
    inflate(entry, budget, verify);

  /** Reads an entry to its end without keeping it: its bytes still count. */
  async function drain(entry: Entry): Promise<void> {
    const data = inflated(entry, false);
    data.resume();
    await finished(data);
  }

  function emit(row: RowWithValues): void {
    if (dropEmptyRows && isEmptyRow(row)) {
      return;
    }

    if (!stream.push(dropEmptyCells ? dropEmptyValues(row) : row)) {
      gate.close();
    }
  }

  async function parseSheet(source: Readable): Promise<void> {
    const handler = createSheetHandler(
      {
        styles: styles ?? emptyWorkbookStyles(),
        sharedStrings,
        date1904: known.info?.date1904 ?? false,
      },
      emit,
    );

    await parseXml(source, handler, { gate, signal });
  }

  async function handleSheet(entry: Entry, path: string): Promise<void> {
    switch (sheetAction(path, matches, known)) {
      case "skip":
        await drain(entry);
        return;

      case "parse":
        await parseSheet(inflated(entry));
        return;

      case "spool": {
        // the sheet's name, the styles or the shared strings come later in
        // the zip: keep the sheet until the end
        internals.onSpool?.(path);
        const data = spool.write(inflated(entry), signal);
        spooled.push({ path, data });
        await data;
        return;
      }
    }
  }

  async function handleEntry(entry: Entry): Promise<void> {
    const path = entry.path.replaceAll("\\", "/").toLowerCase();

    // Part names compare without case, and a package holds each part once:
    // readers disagree on which of two copies counts
    const earlier = partPaths.get(path);
    if (earlier !== undefined && !path.endsWith("/")) {
      throw new Error(
        `The zip holds the part ${earlier} twice, the second time as ${entry.path}`,
      );
    }
    partPaths.set(path, entry.path);

    switch (partKind(path, known.rels)) {
      case "workbook":
        known.info = await parseWorkbookInfo(inflated(entry), signal);
        return;

      case "rels":
        known.rels = await parseWorkbookRels(inflated(entry), signal);
        return;

      case "styles": {
        const parsed = await parseWorkbookStyles(inflated(entry), signal);
        styles = alwaysAddSecondsToCustomTimeFormat
          ? addSecondsToTimeFormats(parsed)
          : parsed;
        known.styles = true;
        return;
      }

      case "sharedStrings":
        sharedStrings = await parseWorkbookSharedStrings(
          inflated(entry),
          signal,
        );
        known.sharedStrings = true;
        return;

      case "worksheet":
        sawWorksheet = true;
        await handleSheet(entry, path);
        return;

      case "other":
        await drain(entry);
        return;
    }
  }

  async function finish(): Promise<void> {
    await queue;

    // an empty zip, or another kind of document, such as a .docx
    if (known.info === undefined && !sawWorksheet) {
      throw new Error(
        "The zip has no workbook and no worksheets: it isn't an xlsx file",
      );
    }

    for (const sheet of spooled) {
      const data = await sheet.data;
      if (matches(spooledSheetName(sheet.path, known))) {
        await parseSheet(spool.read(data));
      }
      await spool.remove(data);
    }

    await spool.dispose();
    stream.push(null);
  }

  function onZipEnd(): void {
    if (zipEnded) {
      return;
    }

    zipEnded = true;
    // unzipper never acknowledges a write that holds bytes past the end of
    // the zip, so let the source carry on
    const resume = pendingWrite;
    pendingWrite = undefined;
    resume?.();

    finish().catch(fail);
  }

  const unzip = unzipper.Parse();
  unzip.on("error", fail);
  unzip.on("entry", (entry: Entry) => {
    queue = queue.then(() => handleEntry(entry));
    queue.catch(fail);
  });
  // unzipper ends its readable side when it has read the end of central
  // directory record, the only signal it gives when bytes follow the zip
  unzip.on("end", onZipEnd);
  unzip.resume();

  const stream = new Duplex({
    readableObjectMode: true,

    read() {
      gate.open();
    },

    write(chunk: Buffer, _encoding, callback) {
      // unzipper acknowledges a write only once it has taken bytes from it,
      // so it would never acknowledge an empty one
      if (chunk.length === 0) {
        callback();
        return;
      }

      let data = chunk;
      if (start !== undefined) {
        // the first bytes are held until there are four, so the file is
        // told by the same bytes however it is cut
        start = Buffer.concat([start, chunk]);
        if (start.length < SIGNATURE_LENGTH) {
          callback();
          return;
        }
        const error = checkSignature(start.subarray(0, SIGNATURE_LENGTH));
        if (error !== undefined) {
          callback(error);
          return;
        }
        data = start;
        start = undefined;
      }

      if (zipEnded) {
        // bytes after the end of the zip
        callback();
        return;
      }

      pendingWrite = callback;
      unzip.write(data, (error) => {
        if (pendingWrite === callback) {
          pendingWrite = undefined;
          callback(error);
        }
      });
    },

    final(callback) {
      // a file of fewer than four bytes
      if (start !== undefined && start.length > 0) {
        const error = checkSignature(start);
        if (error !== undefined) {
          callback(error);
          return;
        }
        unzip.write(start);
      }
      start = undefined;

      // a zip cut short makes unzipper fail with FILE_ENDED
      if (!zipEnded && !unzip.writableEnded) {
        unzip.end();
      }
      callback();
    },

    destroy(error, callback) {
      abort.abort();
      unzip.destroy();
      spool.dispose().then(
        () => {
          callback(error);
        },
        () => {
          callback(error);
        },
      );
    },
  });

  return stream;
}
