import { Transform } from "node:stream";
import type { RowWithColumns, RowWithValues } from "./types.js";

export interface CreateRowToRowWithColumnsStreamOptions {
  sanitizeColumnName?: (columnName: string) => string;
}

/**
 * Takes the first row it receives as the header and turns every following
 * row into `{ index, columns }`, keyed by the header's column names. Values
 * past the end of the header are dropped; with duplicate names the last
 * column wins.
 */
export function createRowToRowWithColumnsStream({
  sanitizeColumnName,
}: CreateRowToRowWithColumnsStreamOptions = {}): Transform {
  let columnNames: string[] | undefined;

  return new Transform({
    objectMode: true,
    transform({ index, values }: RowWithValues, _encoding, callback) {
      if (columnNames === undefined) {
        columnNames = values.map((value) =>
          sanitizeColumnName
            ? sanitizeColumnName(String(value))
            : String(value),
        );

        callback();
        return;
      }

      const columns: Record<string, unknown> = {};
      for (const [column, value] of values.entries()) {
        const name = columnNames[column];
        if (name === undefined) {
          break;
        }

        // defineProperty, so names such as __proto__ become own properties
        Object.defineProperty(columns, name, {
          value,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }

      callback(null, { index, columns });
    },
  });
}

/** Strips the `index` from each row and emits its `values` or `columns`. */
export function createRowToRowAsObjectStream(): Transform {
  return new Transform({
    objectMode: true,
    transform(row: RowWithValues | RowWithColumns, _encoding, callback) {
      callback(null, "values" in row ? row.values : row.columns);
    },
  });
}

export interface CreateThrowIfEmptyStreamOptions {
  message: string;
}

/** Passes rows through, and fails with `message` if there were none. */
export function createThrowIfEmptyStream({
  message,
}: CreateThrowIfEmptyStreamOptions): Transform {
  let hasData = false;

  return new Transform({
    objectMode: true,

    transform(row, _encoding, callback) {
      hasData = true;
      callback(null, row);
    },

    flush(callback) {
      callback(hasData ? null : new Error(message));
    },
  });
}
