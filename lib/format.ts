import { format, getFormatDateInfo, getFormatFromId } from "numfmt";

import { LruCache } from "./cache.js";
import { compileDateFormat, type DateFormat } from "./dates.js";

// Excel's built-in number formats are ids 0 to 81. numfmt maps any other id
// onto one of them, but such an id without a code of its own is General
const LAST_BUILT_IN_FORMAT = 81;

// a date in the 1904 date system is this many days earlier in numfmt's 1900
// system
const DAYS_FROM_1900_TO_1904 = 1462;

const OPTIONS = {
  // spaces for `_x`, as Excel shows them
  nbsp: false,
  // only Excel's dates, from 1900 to 9999: a value outside them, which Excel
  // shows as ####, keeps its number
  dateSpanLarge: false,
  dateErrorThrows: true,
  // so does a value whose format numfmt can't read
  throws: true,
};

const ZERO = 48;
const LOWER_X = 120;
const LOWER_B = 98;
const LOWER_O = 111;

/**
 * Whether `Number()` would read the text as a `0x`, `0b` or `0o` integer,
 * the only forms it reads that aren't decimal but for `Infinity`.
 */
function isPrefixedInteger(text: string): boolean {
  let trimmed = text;
  const first = text.charCodeAt(0);
  if (first !== ZERO) {
    // printable ASCII but 0: a sign, a digit or a point, not a prefix
    if (first > 32 && first < 128) {
      return false;
    }
    trimmed = text.trim();
    if (trimmed.charCodeAt(0) !== ZERO) {
      return false;
    }
  }

  // lowercase, for X, B and O
  const letter = trimmed.charCodeAt(1) | 0x20;
  return letter === LOWER_X || letter === LOWER_B || letter === LOWER_O;
}

/**
 * The number a numeric cell's text holds, if it is a decimal number, with an
 * optional sign, point and exponent, and whitespace around it, that is
 * finite. Undefined for anything else: `0x10`, `Infinity` or `1e400`.
 * Empty text is 0, as it is to `Number()`.
 */
export function readDecimal(text: string): number | undefined {
  const value = Number(text);
  return Number.isFinite(value) && !isPrefixedInteger(text) ? value : undefined;
}

/**
 * The value of a numeric cell: a number, or a string when the cell's number
 * format is not General (dates, times, percentages, fixed decimals, text).
 * Text that isn't a decimal number is returned as it is.
 */
export function formatNumber(
  text: string,
  numberFormatId: number,
  formatCodes: Map<number, string>,
  date1904: boolean,
): unknown {
  if (text.trim() === "") {
    return null;
  }

  const value = readDecimal(text);
  if (value === undefined) {
    return text;
  }

  return formatValue(value, numberFormatId, formatCodes, date1904);
}

function isGeneral(code: string): boolean {
  return code.toLowerCase() === "general";
}

/** The code of a built-in format, or undefined for an id of none. */
function builtInCode(numberFormatId: number): string | undefined {
  return Number.isInteger(numberFormatId) &&
    numberFormatId >= 0 &&
    numberFormatId <= LAST_BUILT_IN_FORMAT
    ? getFormatFromId(numberFormatId)
    : undefined;
}

/** Whether a format shows a calendar date, which the date system moves. */
function showsDate(code: string): boolean {
  const { year, month, day } = getFormatDateInfo(code);
  return year || month || day;
}

/** A number in its format, or the number itself if it can't be formatted. */
function formatValue(
  value: number,
  numberFormatId: number,
  formatCodes: Map<number, string>,
  date1904: boolean,
): unknown {
  // a custom code first, then the built-in format with this id
  const attempts = [
    formatCodes.get(numberFormatId),
    builtInCode(numberFormatId),
  ];
  for (const code of attempts) {
    if (code === undefined) {
      continue;
    }
    if (isGeneral(code)) {
      return value;
    }

    try {
      return format(
        code,
        date1904 && showsDate(code) ? value + DAYS_FROM_1900_TO_1904 : value,
        OPTIONS,
      );
    } catch {
      // a code numfmt can't read, or a date out of range: the next
    }
  }

  return value;
}

/** The most values each number format keeps formatted. */
export const FORMAT_CACHE_LIMIT = 1_000;

/** The most number formats a sheet keeps caches for. */
export const FORMAT_CACHE_FORMATS = 64;

/** A General format's values are numbers, and aren't cached. */
const GENERAL = 0;

interface FormatState {
  /** a value in this format */
  format: (value: number) => unknown;
  /** formatted values by number, or null once they aren't cached */
  values: Map<number, unknown> | null;
  hits: number;
}

function formatWithNumfmt(code: string, value: number): string {
  return format(code, value, OPTIONS);
}

/** The most compiled date formats kept for all sheets together. */
export const DATE_FORMATS_LIMIT = 256;

// compiled date formats by code, for every sheet: null for a code that
// isn't one. Codes used last stay: streams parsing at once share it.
const dateFormats = new LruCache<string, DateFormat | null>(DATE_FORMATS_LIMIT);

/** @internal The compiled date format of a code, or null for a code of none. */
export function getDateFormat(code: string): DateFormat | null {
  let dateFormat = dateFormats.get(code);
  if (dateFormat === undefined) {
    dateFormat = compileDateFormat(code, formatWithNumfmt) ?? null;
    dateFormats.set(code, dateFormat);
  }
  return dateFormat;
}

/** @internal The codes the date format cache holds, oldest first, for tests. */
export function cachedDateFormatCodes(): string[] {
  return dateFormats.keys();
}

/**
 * `formatNumber` for one sheet, remembering what it formatted: dates and
 * amounts repeat down a column, and numfmt takes up to a microsecond to
 * format a value, many times a lookup. A format that only shows dates and
 * times is compiled, and formats a value in a fifth of that time or less.
 *
 * Values are kept by number, not by cell text, which can hold on to the
 * whole chunk of XML it was read from. A format whose cache fills with a hit
 * rate under a fifth, as with timestamps, stops being cached, and only the
 * first 64 formats a sheet uses are. General numbers are never cached:
 * parsing one costs less than looking it up.
 */
export function createNumberFormatter(
  formatCodes: Map<number, string>,
  date1904: boolean,
): (text: string, numberFormatId: number) => unknown {
  const states = new Map<number, FormatState | typeof GENERAL>();

  const createState = (
    numberFormatId: number,
  ): FormatState | typeof GENERAL => {
    const code = formatCodes.get(numberFormatId) ?? builtInCode(numberFormatId);
    if (code === undefined || isGeneral(code)) {
      return GENERAL;
    }

    const numfmt = (value: number) =>
      formatValue(value, numberFormatId, formatCodes, date1904);
    const dateFormat = getDateFormat(code);
    if (dateFormat === null) {
      return { format: numfmt, values: new Map(), hits: 0 };
    }
    // the same value numfmt formats, and numfmt for a value out of range
    const shift = date1904 && showsDate(code) ? DAYS_FROM_1900_TO_1904 : 0;
    return {
      format: (value) => dateFormat(value + shift) ?? numfmt(value),
      values: new Map(),
      hits: 0,
    };
  };

  return (text, numberFormatId) => {
    let state = states.get(numberFormatId);
    if (state === undefined) {
      if (states.size >= FORMAT_CACHE_FORMATS) {
        return formatNumber(text, numberFormatId, formatCodes, date1904);
      }
      state = createState(numberFormatId);
      states.set(numberFormatId, state);
    }

    // "" and whitespace are 0 to Number(): formatNumber makes them null; and
    // text that isn't a decimal number stays text
    const value = Number(text);
    if (
      !Number.isFinite(value) ||
      (value === 0 && text.trim() === "") ||
      isPrefixedInteger(text)
    ) {
      return formatNumber(text, numberFormatId, formatCodes, date1904);
    }
    if (state === GENERAL) {
      return value;
    }
    // a Map has one key for 0 and -0: -0 isn't cached
    const values = state.values;
    if (values === null || Object.is(value, -0)) {
      return state.format(value);
    }

    // a format never gives undefined
    const cached = values.get(value);
    if (cached !== undefined) {
      state.hits++;
      return cached;
    }

    const formatted = state.format(value);
    if (values.size >= FORMAT_CACHE_LIMIT) {
      if (state.hits * 4 < values.size) {
        state.values = null;
        return formatted;
      }
      values.clear();
      state.hits = 0;
    }
    values.set(value, formatted);
    return formatted;
  };
}
