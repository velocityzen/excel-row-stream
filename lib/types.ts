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
  /** Only sheets whose name matches are parsed. */
  matchSheet: RegExp;
  /** Show seconds in custom time formats. Defaults to `true`. */
  alwaysAddSecondsToCustomTimeFormat?: boolean;
  /** Skip rows whose cells are all empty. */
  dropEmptyRows?: boolean;
  /** Drop the empty cells at the end of each row. */
  dropEmptyCells?: boolean;
}

/** @internal */
export interface WorkBookInfo {
  /** sheet name by relationship id */
  sheetNames: Map<string, string>;
  date1904: boolean;
}

/** @internal */
export interface WorkBookRels {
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
export interface WorkBookStyles {
  /** custom number format codes by number format id */
  formatCodes: Map<number, string>;
  /** number format id of each cell format, by cell style index */
  cellXfs: number[];
}

/** @internal */
export type WorkBookSharedStrings = string[];
