export interface RowWithValues {
  /** The row's number in the sheet, starting from 1. */
  index: number;
  values: unknown[];
}

export interface RowWithColumns {
  /** The row's number in the sheet, starting from 1. */
  index: number;
  columns: Record<string, unknown>;
}

export type RowAsObject = Record<string, unknown>;

export interface WorkbookStreamOptions {
  /**
   * Only sheets whose name matches are parsed. Every sheet's name is tested,
   * hidden sheets' included.
   */
  matchSheet: RegExp;
  /** Show seconds in custom time formats. Defaults to `true`. */
  alwaysAddSecondsToCustomTimeFormat?: boolean;
  /** Skip rows whose cells are all empty. */
  dropEmptyRows?: boolean;
  /** Drop the empty cells at the end of each row. */
  dropEmptyCells?: boolean;
  /**
   * The most bytes the parser inflates from the zip, all its parts
   * together: past it, the stream fails with a `RangeError`. This bounds the
   * memory, disk and time a file can take. Defaults to `Infinity`; set it
   * when the file comes from someone you don't trust.
   */
  maxUncompressedBytes?: number;
}

/** @internal */
export interface WorkbookInfo {
  /** sheet name by relationship id */
  sheetNames: Map<string, string>;
  date1904: boolean;
}

/** @internal */
export interface WorkbookRels {
  /** relationship id by normalized zip path */
  parts: Map<string, string>;
  /** normalized zip paths of the worksheet parts */
  worksheets: Set<string>;
  /** normalized zip path of the styles part, if the workbook has one */
  styles?: string;
  /** normalized zip path of the shared strings part, if the workbook has one */
  sharedStrings?: string;
}

/** @internal */
export interface WorkbookStyles {
  /** custom number format codes by number format id */
  formatCodes: Map<number, string>;
  /** number format id of each cell format, by cell style index */
  cellXfs: number[];
}

/** @internal */
export type WorkbookSharedStrings = string[];
