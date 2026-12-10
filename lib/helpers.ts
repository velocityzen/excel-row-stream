import { tokenize, type Token } from "numfmt";
import type { RowWithValues, WorkbookStyles } from "./types.js";

const HOURS = /^h+$/i;
const MINUTES = /^m{1,2}$/i;
const SECONDS = /^s+$/i;

function isDatePart(token: Token | undefined, part: RegExp): boolean {
  return token?.type === "DATETIME" && part.test(token.value);
}

function isColon(token: Token | undefined): boolean {
  return token?.type === "CHAR" && token.value === ":";
}

/**
 * A format code with every time of hours and minutes, `h:mm` or `h:mm:ss`
 * in any case and in any section, written `hh:mm:ss`. The code is read
 * with numfmt's tokenizer, so text in quotes or after a backslash, and
 * elapsed times such as `[h]:mm`, are left as they are.
 */
export function addSecondsToTimeFormat(code: string): string {
  const tokens = tokenize(code);
  let out = "";
  let changed = false;
  for (let i = 0; i < tokens.length;) {
    if (
      isDatePart(tokens[i], HOURS) &&
      isColon(tokens[i + 1]) &&
      isDatePart(tokens[i + 2], MINUTES)
    ) {
      const seconds =
        isColon(tokens[i + 3]) && isDatePart(tokens[i + 4], SECONDS);
      out += "hh:mm:ss";
      i += seconds ? 5 : 3;
      changed = true;
    } else {
      out += tokens[i]?.raw ?? "";
      i++;
    }
  }
  return changed ? out : code;
}

/** Styles whose custom number formats show seconds, with `hh:mm:ss`. */
export function addSecondsToTimeFormats(
  styles: WorkbookStyles,
): WorkbookStyles {
  const formatCodes = new Map<number, string>();
  for (const [id, code] of styles.formatCodes) {
    formatCodes.set(id, addSecondsToTimeFormat(code));
  }
  return { ...styles, formatCodes };
}

function isEmpty(value: unknown): boolean {
  return value === null || value === undefined;
}

export function isEmptyRow(row: RowWithValues): boolean {
  return row.values.every(isEmpty);
}

/** Drops the empty cells at the end of the row. */
export function dropEmptyValues({
  index,
  values,
}: RowWithValues): RowWithValues {
  let end = values.length;
  while (end > 0 && isEmpty(values[end - 1])) {
    end--;
  }

  return {
    index,
    values: end === values.length ? values : values.slice(0, end),
  };
}

export function toError(error: unknown): Error {
  if (error instanceof Error) {
    return error;
  }

  try {
    return new Error(String(error));
  } catch {
    return new Error("Non-error thrown", { cause: error });
  }
}
