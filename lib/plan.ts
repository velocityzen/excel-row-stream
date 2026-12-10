import type { WorkbookInfo, WorkbookRels } from "./types.js";

/**
 * What to do with each part of the zip as it arrives, from what is known so
 * far. The parts come in whatever order the writer chose, and a sheet can
 * only be parsed once its name, the styles and the shared strings are known,
 * or known not to exist. These functions are pure: the stream does the I/O.
 */

// zip paths, lowercased: parts compare without case
export const WORKBOOK = "xl/workbook.xml";
export const WORKBOOK_RELS = "xl/_rels/workbook.xml.rels";
const STYLES = "xl/styles.xml";
const SHARED_STRINGS = "xl/sharedstrings.xml";
const WORKSHEET = /^xl\/worksheets\/[^/]+\.xml$/;

export type PartKind =
  "workbook" | "rels" | "styles" | "sharedStrings" | "worksheet" | "other";

/** What a part is, by its lowercased zip path and the rels read so far. */
export function partKind(path: string, rels?: WorkbookRels): PartKind {
  if (path === WORKBOOK) {
    return "workbook";
  }
  if (path === WORKBOOK_RELS) {
    return "rels";
  }
  if (path === STYLES || path === rels?.styles) {
    return "styles";
  }
  if (path === SHARED_STRINGS || path === rels?.sharedStrings) {
    return "sharedStrings";
  }
  if (WORKSHEET.test(path) || rels?.worksheets.has(path)) {
    return "worksheet";
  }
  return "other";
}

/** What the stream knows when a sheet arrives. */
export interface Known {
  info?: WorkbookInfo;
  rels?: WorkbookRels;
  /** whether the styles part has been parsed */
  styles: boolean;
  /** whether the shared strings part has been parsed */
  sharedStrings: boolean;
}

/** The sheet's name, once the workbook and its rels are both read. */
export function sheetName(path: string, known: Known): string | undefined {
  const { info, rels } = known;
  if (info === undefined || rels === undefined) {
    return undefined;
  }

  const id = rels.parts.get(path);
  return id === undefined ? undefined : info.sheetNames.get(id);
}

/** `xl/worksheets/sheet1.xml` → `sheet1`, for sheets the workbook doesn't name. */
export function fileName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1).replace(/\.xml$/, "");
}

/**
 * Whether a part a sheet needs is ready: parsed, or known not to exist
 * because the rels list the workbook's parts and it isn't among them. Rels
 * without relationship types say nothing either way.
 */
export function isReady(
  part: "styles" | "sharedStrings",
  known: Known,
): boolean {
  const { rels } = known;
  return (
    known[part] ||
    (rels !== undefined && rels.worksheets.size > 0 && rels[part] === undefined)
  );
}

/**
 * What to do with a sheet as it arrives:
 *
 * - `skip` a sheet whose name is known and doesn't match;
 * - `parse` a matching sheet whose styles and shared strings are ready;
 * - `spool` any other sheet, to parse at the end of the zip, when its name
 *   and the parts it needs are known.
 */
export function sheetAction(
  path: string,
  matches: (name: string) => boolean,
  known: Known,
): "skip" | "parse" | "spool" {
  const name = sheetName(path, known);
  if (name === undefined) {
    return "spool";
  }
  if (!matches(name)) {
    return "skip";
  }
  return isReady("styles", known) && isReady("sharedStrings", known)
    ? "parse"
    : "spool";
}

/**
 * The name a spooled sheet is matched by at the end of the zip: the
 * workbook's name for it, or its file's.
 */
export function spooledSheetName(path: string, known: Known): string {
  return sheetName(path, known) ?? fileName(path);
}
