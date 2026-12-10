import { Duplex, type Readable } from "node:stream";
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
import { ZipReader, type ZipEntry } from "./zip.js";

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
  // the first bytes of the file, until there are enough to tell what it is
  let start: Buffer | undefined = Buffer.alloc(0);
  // the zip paths of the parts read so far, lowercased
  const partPaths = new Map<string, string>();

  function fail(error: unknown): void {
    if (!stream.destroyed) {
      stream.destroy(toError(error));
    }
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

  // An entry is opened before its handler's first await, or not at all: the
  // reader reads past the entries not opened, counting their bytes against
  // maxUncompressedBytes all the same.
  async function handleSheet(entry: ZipEntry, path: string): Promise<void> {
    switch (sheetAction(path, matches, known)) {
      case "skip":
        return;

      case "parse":
        await parseSheet(entry.open());
        return;

      case "spool": {
        // the sheet's name, the styles or the shared strings come later in
        // the zip: keep the sheet until the end
        internals.onSpool?.(path);
        const data = spool.write(entry.open(), signal);
        spooled.push({ path, data });
        await data;
        return;
      }
    }
  }

  // the reader hands over entries one at a time, in zip order, each once the
  // last one's handler is done: two sheets never push rows at once
  async function handleEntry(entry: ZipEntry): Promise<void> {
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
        known.info = await parseWorkbookInfo(entry.open(), signal);
        return;

      case "rels":
        known.rels = await parseWorkbookRels(entry.open(), signal);
        return;

      case "styles": {
        const parsed = await parseWorkbookStyles(entry.open(), signal);
        styles = alwaysAddSecondsToCustomTimeFormat
          ? addSecondsToTimeFormats(parsed)
          : parsed;
        known.styles = true;
        return;
      }

      case "sharedStrings":
        sharedStrings = await parseWorkbookSharedStrings(entry.open(), signal);
        known.sharedStrings = true;
        return;

      case "worksheet":
        sawWorksheet = true;
        await handleSheet(entry, path);
        return;

      case "other":
        return;
    }
  }

  async function finish(): Promise<void> {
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

  const reader = new ZipReader(handleEntry, { maxUncompressedBytes });
  // the reader is done at the zip's end of central directory record, though
  // bytes may follow it: the reader takes them and ignores them
  reader.done.then(finish).catch(fail);

  /** Gives the reader the file's bytes, once its first four show a zip. */
  function take(chunk: Buffer, callback: (error?: Error | null) => void) {
    let data = chunk;
    if (start !== undefined) {
      // the first bytes are held until there are four, so the file is told
      // by the same bytes however it is cut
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

    // acknowledged once the reader takes the bytes, so a slow sheet holds
    // the source back
    reader.write(data, callback);
  }

  const stream = new Duplex({
    readableObjectMode: true,

    read() {
      gate.open();
    },

    write(chunk: Buffer, _encoding, callback) {
      take(chunk, callback);
    },

    writev(chunks, callback) {
      // the writes that waited for the reader, as one
      take(Buffer.concat(chunks.map(({ chunk }) => chunk as Buffer)), callback);
    },

    final(callback) {
      if (start !== undefined) {
        // a file of fewer than four bytes
        const error =
          start.length === 0
            ? new Error("The file is empty, so it isn't an xlsx file")
            : checkSignature(start);
        if (error !== undefined) {
          callback(error);
          return;
        }
        reader.write(start, () => undefined);
        start = undefined;
      }

      // a zip cut short fails the reader, saying where
      reader.end();
      callback();
    },

    destroy(error, callback) {
      abort.abort();
      reader.destroy(error ?? new Error("The stream was destroyed"));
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
