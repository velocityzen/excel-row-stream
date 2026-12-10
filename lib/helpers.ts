import type { RowWithValues, WorkBookStyles } from "./types.js";

const TIME_WITHOUT_SECONDS = /h{1,2}:m{1,2}(:s{1,2})?/;

/** Rewrites `h:mm` in custom number formats to `hh:mm:ss`. */
export function addSecondsToTimeFormats(
  styles: WorkBookStyles,
): WorkBookStyles {
  for (const [id, code] of styles.formatCodes) {
    styles.formatCodes.set(id, code.replace(TIME_WITHOUT_SECONDS, "hh:mm:ss"));
  }

  return styles;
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
