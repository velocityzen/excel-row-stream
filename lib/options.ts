import { types } from "node:util";
import type { WorkbookStreamOptions } from "./types.js";

function describe(value: unknown): string {
  if (value === null || value === undefined) {
    return String(value);
  }
  if (typeof value === "string") {
    const shown = value.length > 40 ? `${value.slice(0, 40)}…` : value;
    return `the string ${JSON.stringify(shown)}`;
  }
  if (typeof value === "number") {
    return `the number ${value}`;
  }
  if (Array.isArray(value)) {
    return "an array";
  }
  return typeof value === "object" ? "an object" : `a ${typeof value}`;
}

function invalid(name: string, must: string, value: unknown): TypeError {
  return new TypeError(`${name} must be ${must}, not ${describe(value)}`);
}

function checkBoolean(options: Record<string, unknown>, name: string): void {
  const value = options[name];
  if (value !== undefined && typeof value !== "boolean") {
    throw invalid(name, "a boolean", value);
  }
}

/**
 * Checks the options of the parser before any byte is read, so a mistake,
 * such as a string for `matchSheet`, fails at once and says what's wrong.
 */
export function checkOptions(
  options: unknown,
): asserts options is WorkbookStreamOptions {
  if (typeof options !== "object" || options === null) {
    throw invalid("The options", "an object", options);
  }

  const record = options as Record<string, unknown>;
  if (!types.isRegExp(record.matchSheet)) {
    throw invalid("matchSheet", "a RegExp", record.matchSheet);
  }

  checkBoolean(record, "alwaysAddSecondsToCustomTimeFormat");
  checkBoolean(record, "dropEmptyRows");
  checkBoolean(record, "dropEmptyCells");

  const max = record.maxUncompressedBytes;
  if (
    max !== undefined &&
    !(
      typeof max === "number" &&
      (Number.isSafeInteger(max) || max === Infinity) &&
      max >= 0
    )
  ) {
    throw invalid(
      "maxUncompressedBytes",
      "a whole number of bytes, 0 or more, or Infinity",
      max,
    );
  }
}

/** Checks the options of `parseExcelRows`: the parser's, `file` and `onRow`. */
export function checkFileOptions(options: unknown): void {
  checkOptions(options);
  const { file, onRow } = options as unknown as Record<string, unknown>;
  if (
    typeof file !== "string" &&
    !(file instanceof URL) &&
    !Buffer.isBuffer(file)
  ) {
    throw invalid("file", "a path", file);
  }
  if (typeof onRow !== "function") {
    throw invalid("onRow", "a function", onRow);
  }
}
