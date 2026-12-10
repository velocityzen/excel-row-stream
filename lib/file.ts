import { createReadStream } from "node:fs";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { toError } from "./helpers.js";
import type { RowWithValues, WorkbookStreamOptions } from "./types.js";
import { createExcelWorkbookStream } from "./workbook.js";

export interface ParseExcelRowsOptions extends WorkbookStreamOptions {
  /** Path of the xlsx file. */
  file: string;
  /** Called for each row; a throw stops parsing and rejects the promise. */
  onRow: (row: RowWithValues) => void;
}

/** Parses an xlsx file and calls `onRow` for each row of the matched sheets. */
export async function parseExcelRows({
  file,
  onRow,
  ...options
}: ParseExcelRowsOptions): Promise<void> {
  await pipeline(
    createReadStream(file),
    createExcelWorkbookStream(options),
    new Writable({
      objectMode: true,
      write(row: RowWithValues, _encoding, callback) {
        try {
          onRow(row);
        } catch (error) {
          callback(toError(error));
          return;
        }
        callback();
      },
    }),
  );
}
