import { createNumberFormatter } from "./format.js";
import { createStringItemCollector, decodeXString } from "./parts.js";
import {
  cellName,
  getColumnNumber,
  getRowNumber,
  MAX_COLUMNS,
  MAX_ROWS,
} from "./reference.js";
import type {
  RowWithValues,
  WorkbookSharedStrings,
  WorkbookStyles,
} from "./types.js";
import type { XmlHandler } from "./xml.js";

export interface SheetContext {
  styles: WorkbookStyles;
  /** undefined when the workbook has no shared strings part */
  sharedStrings: WorkbookSharedStrings | undefined;
  date1904: boolean;
}

function toStyleIndex(value: string | undefined): number {
  if (value === undefined) {
    return 0;
  }

  const index = Number(value);
  return Number.isInteger(index) && index >= 0 ? index : 0;
}

function setCell(values: unknown[], index: number, value: unknown): void {
  for (let i = values.length; i < index; i++) {
    values.push(null);
  }
  values[index] = value;
}

/**
 * Turns a worksheet's XML events into rows. Cells are placed by their `r`
 * reference, or after the previous cell when it is missing; gaps are `null`.
 * Rows are numbered by their `r` attribute, or after the previous row.
 */
export function createSheetHandler(
  { styles, sharedStrings, date1904 }: SheetContext,
  onRow: (row: RowWithValues) => void,
): XmlHandler {
  const inlineString = createStringItemCollector();
  const formatNumber = createNumberFormatter(styles.formatCodes, date1904);

  let rowNumber = 0;
  let values: unknown[] = [];
  // a close without its open, in a broken file, is ignored
  let inRow = false;
  let inCell = false;

  let column = 0;
  let type: string | undefined;
  let style = 0;
  let value: string | undefined;
  let inValue = false;
  let inline: string | undefined;
  let inInline = false;

  /**
   * A shared string by its index. An index past the end of the table is an
   * empty string, as Excel shows it; with no table at all, the text is lost,
   * so the sheet fails rather than give empty strings.
   */
  function sharedString(index: string): string {
    if (sharedStrings === undefined) {
      throw new Error(
        `Cell ${cellName(column, rowNumber)} is a shared string, but the workbook has no shared strings part`,
      );
    }
    return sharedStrings[Number.parseInt(index, 10)] ?? "";
  }

  function cellValue(): unknown {
    if (value === undefined && type !== "inlineStr") {
      return null;
    }

    switch (type) {
      case "s":
        return sharedString(value ?? "");

      case "inlineStr":
        return inline ?? (value === undefined ? null : decodeXString(value));

      case "str":
        return decodeXString(value ?? "");

      case "b":
        return value === "1" || value?.toLowerCase() === "true";

      case "e": // error, such as #DIV/0!
      case "d": // ISO 8601 date
        return value ?? null;

      default:
        return formatNumber(value ?? "", styles.cellXfs[style] ?? 0);
    }
  }

  return {
    onopentag(name, attributes) {
      if (inInline) {
        return inlineString.open(name);
      }

      switch (name) {
        case "row": {
          const r = attributes.get("r");
          rowNumber = r === undefined ? rowNumber + 1 : getRowNumber(r);
          if (rowNumber > MAX_ROWS) {
            throw new RangeError(`A row follows row ${MAX_ROWS}, the last`);
          }
          values = [];
          column = 0;
          inRow = true;
          break;
        }

        case "c": {
          const r = attributes.get("r");
          column = r === undefined ? column + 1 : getColumnNumber(r);
          if (column > MAX_COLUMNS) {
            throw new RangeError(
              `Row ${rowNumber} has more than ${MAX_COLUMNS} cells`,
            );
          }
          type = attributes.get("t");
          style = toStyleIndex(attributes.get("s"));
          value = undefined;
          inline = undefined;
          inCell = true;
          break;
        }

        case "v":
          inValue = true;
          value = "";
          return true;

        case "is":
          inInline = true;
          inlineString.start();
          break;
      }
      return false;
    },

    ontext(text) {
      if (inValue) {
        value = (value ?? "") + text;
      } else if (inInline) {
        inlineString.text(text);
      }
    },

    onclosetag(name) {
      if (inInline) {
        if (name === "is") {
          inInline = false;
          inline = inlineString.end();
        } else {
          inlineString.close(name);
        }
        return;
      }

      switch (name) {
        case "v":
          inValue = false;
          break;

        case "c":
          if (inCell) {
            inCell = false;
            setCell(values, column - 1, cellValue());
          }
          break;

        case "row":
          if (inRow) {
            inRow = false;
            onRow({ index: rowNumber, values });
            values = [];
          }
          break;
      }
    },
  };
}
