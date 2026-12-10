/** Excel's limits: columns A to XFD, rows 1 to 1,048,576. */
export const MAX_COLUMNS = 16_384;
export const MAX_ROWS = 1_048_576;

const A = 65;
const Z = 90;
const a = 97;
const z = 122;
const ZERO = 48;
const NINE = 57;

function invalid(kind: string, reference: string): RangeError {
  return new RangeError(`Invalid ${kind} reference "${reference}"`);
}

/**
 * The 1-based column number of an A1-style cell reference: `"A1"` is 1,
 * `"AB7"` is 28, `"xfd1"` is 16,384. Throws a `RangeError` for references
 * with no column, past column XFD, or with anything but digits after the
 * letters.
 */
export function getColumnNumber(reference: string): number {
  let column = 0;
  let i = 0;

  for (; i < reference.length; i++) {
    const code = reference.charCodeAt(i);
    let digit: number;
    if (code >= A && code <= Z) {
      digit = code - A + 1;
    } else if (code >= a && code <= z) {
      digit = code - a + 1;
    } else {
      break;
    }

    column = column * 26 + digit;
    if (column > MAX_COLUMNS) {
      throw invalid("cell", reference);
    }
  }

  if (column === 0) {
    throw invalid("cell", reference);
  }

  for (; i < reference.length; i++) {
    const code = reference.charCodeAt(i);
    if (code < ZERO || code > NINE) {
      throw invalid("cell", reference);
    }
  }

  return column;
}

/** The A1-style name of a 1-based column and row: `cellName(28, 7)` is `"AB7"`. */
export function cellName(column: number, row: number): string {
  let name = "";
  for (let n = column; n > 0; n = Math.floor((n - 1) / 26)) {
    name = String.fromCharCode(A + ((n - 1) % 26)) + name;
  }
  return `${name}${row}`;
}

/** The 1-based row number of a `<row r>` attribute. */
export function getRowNumber(reference: string): number {
  if (reference.length === 0 || reference.length > 7) {
    throw invalid("row", reference);
  }

  let row = 0;
  for (let i = 0; i < reference.length; i++) {
    const code = reference.charCodeAt(i);
    if (code < ZERO || code > NINE) {
      throw invalid("row", reference);
    }
    row = row * 10 + code - ZERO;
  }

  if (row < 1 || row > MAX_ROWS) {
    throw invalid("row", reference);
  }

  return row;
}
