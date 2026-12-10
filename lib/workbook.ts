import { Duplex, pipeline, Transform, type Readable } from "node:stream";
import { crc32 } from "node:zlib";
import unzipper, { type Entry } from "unzipper";
import {
  addSecondsToTimeFormats,
  dropEmptyValues,
  isEmptyRow,
  toError,
} from "./helpers.js";
import {
  emptyWorkBookStyles,
  parseWorkBookInfo,
  parseWorkBookRels,
  parseWorkBookSharedStrings,
  parseWorkBookStyles,
} from "./parts.js";
import { Spool } from "./spool.js";
import type {
  RowWithValues,
  WorkBookInfo,
  WorkBookRels,
  WorkBookSharedStrings,
  WorkBookStyles,
  WorkbookStreamOptions,
} from "./types.js";
import { createSheetHandler } from "./worksheet.js";
import { Gate, parseXml } from "./xml.js";

// zip paths, lowercased: parts compare without case
const WORKBOOK = "xl/workbook.xml";
const WORKBOOK_RELS = "xl/_rels/workbook.xml.rels";
const STYLES = "xl/styles.xml";
const SHARED_STRINGS = "xl/sharedstrings.xml";
const WORKSHEET = /^xl\/worksheets\/[^/]+\.xml$/;

// how an OLE2 compound file starts, as a password-protected workbook and an
// .xls file do, rather than a zip
const OLE2_SIGNATURE = Buffer.from([0xd0, 0xcf, 0x11, 0xe0]);

/** A copy without `g` and `y`, so `test` keeps no state between sheets. */
function statelessRegExp(regex: RegExp): RegExp {
  return regex.global || regex.sticky
    ? new RegExp(regex.source, regex.flags.replace(/[gy]/g, ""))
    : regex;
}

/** `xl/worksheets/sheet1.xml` → `sheet1`, for sheets the workbook doesn't name. */
function fileName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1).replace(/\.xml$/, "");
}

/**
 * The entry's data, failing at its end if its CRC-32 doesn't match the one
 * in its header, so a corrupt entry that still inflates fails rather than
 * giving wrong rows. Entries with a data descriptor keep their CRC-32 after
 * the data, which unzipper doesn't pass on: those go unchecked.
 */
function verified(entry: Entry): Readable {
  const { flags, crc32: expected } = entry.vars;
  if (flags & 0x08) {
    return entry;
  }

  let crc = 0;
  const check = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      crc = crc32(chunk, crc);
      callback(null, chunk);
    },
    flush(callback) {
      callback(
        crc === expected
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

interface SpooledSheet {
  path: string;
  file: Promise<string>;
}

export function createExcelWorkbookStream({
  matchSheet,
  dropEmptyRows = false,
  dropEmptyCells = false,
  alwaysAddSecondsToCustomTimeFormat = true,
}: WorkbookStreamOptions): Duplex {
  const sheetPattern = statelessRegExp(matchSheet);
  const abort = new AbortController();
  const { signal } = abort;
  const gate = new Gate();
  const spool = new Spool();
  const spooled: SpooledSheet[] = [];

  let info: WorkBookInfo | undefined;
  let rels: WorkBookRels | undefined;
  let styles: WorkBookStyles | undefined;
  let sharedStrings: WorkBookSharedStrings | undefined;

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
  let sawWorksheet = false;

  function fail(error: unknown): void {
    if (!stream.destroyed) {
      stream.destroy(toError(error));
    }
  }

  function sheetName(path: string): string | undefined {
    if (info === undefined || rels === undefined) {
      return undefined;
    }

    const id = rels.parts.get(path);
    return id === undefined ? undefined : info.sheetNames.get(id);
  }

  // A part is ready when it has been parsed, or when the rels say there's
  // none. Rels without relationship types say nothing either way.
  function isReady(part: unknown, target: "styles" | "sharedStrings"): boolean {
    return (
      part !== undefined ||
      (rels !== undefined && rels.worksheets.size > 0 && !rels[target])
    );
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
        styles: styles ?? emptyWorkBookStyles(),
        sharedStrings: sharedStrings ?? [],
        date1904: info?.date1904 ?? false,
      },
      emit,
    );

    await parseXml(source, handler, { gate, signal });
  }

  async function drain(entry: Entry): Promise<void> {
    await entry.autodrain().promise();
  }

  async function handleSheet(entry: Entry, path: string): Promise<void> {
    const name = sheetName(path);
    if (name !== undefined && !sheetPattern.test(name)) {
      await drain(entry);
      return;
    }

    if (
      name !== undefined &&
      isReady(styles, "styles") &&
      isReady(sharedStrings, "sharedStrings")
    ) {
      await parseSheet(verified(entry));
      return;
    }

    // the sheet's name, the styles or the shared strings come later in the
    // zip: keep the sheet on disk until the end
    const file = spool.write(verified(entry), signal);
    spooled.push({ path, file });
    await file;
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

    if (path === WORKBOOK) {
      info = await parseWorkBookInfo(verified(entry), signal);
    } else if (path === WORKBOOK_RELS) {
      rels = await parseWorkBookRels(verified(entry), signal);
    } else if (path === STYLES || path === rels?.styles) {
      const parsed = await parseWorkBookStyles(verified(entry), signal);
      styles = alwaysAddSecondsToCustomTimeFormat
        ? addSecondsToTimeFormats(parsed)
        : parsed;
    } else if (path === SHARED_STRINGS || path === rels?.sharedStrings) {
      sharedStrings = await parseWorkBookSharedStrings(verified(entry), signal);
    } else if (WORKSHEET.test(path) || rels?.worksheets.has(path)) {
      sawWorksheet = true;
      await handleSheet(entry, path);
    } else {
      await drain(entry);
    }
  }

  async function finish(): Promise<void> {
    await queue;

    // an empty zip, or another kind of document, such as a .docx
    if (info === undefined && !sawWorksheet) {
      throw new Error(
        "The zip has no workbook and no worksheets: it isn't an xlsx file",
      );
    }

    for (const sheet of spooled) {
      const file = await sheet.file;
      const name = sheetName(sheet.path) ?? fileName(sheet.path);
      if (sheetPattern.test(name)) {
        await parseSheet(spool.read(file));
      }
      await spool.remove(file);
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
      if (start !== undefined) {
        start = Buffer.concat([
          start,
          chunk.subarray(0, OLE2_SIGNATURE.length),
        ]);
        if (start.length >= OLE2_SIGNATURE.length) {
          const ole2 = start
            .subarray(0, OLE2_SIGNATURE.length)
            .equals(OLE2_SIGNATURE);
          start = undefined;
          if (ole2) {
            callback(
              new Error(
                "The file is an OLE2 compound file, not a zip: a password-protected workbook or an .xls file, which can't be read",
              ),
            );
            return;
          }
        }
      }

      if (zipEnded) {
        // bytes after the end of the zip
        callback();
        return;
      }

      pendingWrite = callback;
      unzip.write(chunk, (error) => {
        if (pendingWrite === callback) {
          pendingWrite = undefined;
          callback(error);
        }
      });
    },

    final(callback) {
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
