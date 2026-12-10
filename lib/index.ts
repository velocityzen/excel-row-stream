import type { Duplex } from "node:stream";
import type { WorkbookStreamOptions } from "./types.js";
import { createExcelWorkbookStream } from "./workbook.js";

export type {
  RowAsObject,
  RowWithColumns,
  RowWithValues,
  WorkbookStreamOptions,
} from "./types.js";

/**
 * A stream that takes the bytes of an xlsx file and emits a `RowWithValues`
 * for each row of the sheets that `matchSheet` matches.
 */
export function createExcelParserStream(
  options: WorkbookStreamOptions,
): Duplex {
  return createExcelWorkbookStream(options);
}

export {
  createRowToRowAsObjectStream,
  createRowToRowWithColumnsStream,
  createThrowIfEmptyStream,
} from "./compose.js";

export type {
  CreateRowToRowWithColumnsStreamOptions,
  CreateThrowIfEmptyStreamOptions,
} from "./compose.js";

export { parseExcelRows } from "./file.js";
export type { ParseExcelRowsOptions } from "./file.js";
