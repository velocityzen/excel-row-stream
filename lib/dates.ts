import { tokenize, type Token } from "numfmt";

/**
 * Date and time formats compiled into functions, for the codes that only
 * show dates and times. numfmt takes half a microsecond or more to format a
 * date, which was most of the time a sheet of timestamps took to parse; a
 * compiled format takes about a tenth of a microsecond.
 *
 * A compiled format gives what numfmt gives: it reads the code with numfmt's
 * tokenizer, follows numfmt's rules for each token, and does numfmt's
 * arithmetic. It formats values from 0 up to 9999-12-31; it leaves any other
 * value, and any code with numbers, elapsed time, fractions of a second,
 * conditions or another calendar, to numfmt.
 */
export type DateFormat = (value: number) => string | undefined;

/** Formats a value with numfmt, as the parser does. */
export type ReferenceFormat = (code: string, value: number) => string;

/** 9999-12-31: a value on that day or later may round past Excel's last date. */
export const LAST_DATE = 2_958_465;

const DAY = 86_400;

// what a piece of a compiled format writes
const LITERAL = 0;
const YEAR = 1;
const SHORT_YEAR = 2;
const MONTH = 3;
const MONTH_INITIAL = 4;
const SHORT_MONTH_NAME = 5;
const MONTH_NAME = 6;
const DAY_OF_MONTH = 7;
const SHORT_WEEKDAY = 8;
const WEEKDAY = 9;
const HOUR = 10;
const MINUTE = 11;
const SECOND = 12;
const AM_PM = 13;
const SHORT_AM_PM = 14;
const NEGATIVE = 15;
const POSITIVE = 16;

// the unit of a date token, as numfmt tracks them to tell months from minutes
const UNIT_OTHER = 0;
const UNIT_HOUR = 1;
const UNIT_MINUTE = 2;
const UNIT_SECOND = 4;

/** What a compiled format writes, in order. */
interface Piece {
  kind: number;
  /** a number written with two digits */
  pad: boolean;
  /** a literal's text */
  text: string;
}

interface Chunk {
  piece: Piece;
  unit: number;
  /** a minute or a second already paired with it */
  used: boolean;
  /** an `m` or `mm` read as a month, which a later second makes a minute */
  indeterminate: boolean;
}

/** The words a locale gives dates, as numfmt writes them. */
interface Names {
  shortMonths: string[];
  months: string[];
  shortWeekdays: string[];
  weekdays: string[];
  ampm: [string, string];
  negative: string;
  positive: string;
}

/** Excel's serial number of a date after 1900-02-28. */
function serial(year: number, month: number, day: number): number {
  return (Date.UTC(year, month - 1, day) - Date.UTC(1899, 11, 30)) / 864e5;
}

/** Each word by asking numfmt for it, in the locale `prefix` sets. */
function readNames(prefix: string, reference: ReferenceFormat): Names {
  const months = Array.from({ length: 12 }, (_, i) => serial(2001, i + 1, 15));
  // numfmt's weekday of day n is (6 + n) % 7, from Sunday
  const days = Array.from({ length: 7 }, (_, i) => 8 + i);
  return {
    shortMonths: months.map((value) => reference(`${prefix}mmm`, value)),
    months: months.map((value) => reference(`${prefix}mmmm`, value)),
    shortWeekdays: days.map((value) => reference(`${prefix}ddd`, value)),
    weekdays: days.map((value) => reference(`${prefix}dddd`, value)),
    ampm: [
      reference(`${prefix}AM/PM`, 0.25),
      reference(`${prefix}AM/PM`, 0.75),
    ],
    // after the year 1900
    negative: reference(`${prefix}yyyy-`, 1).slice(4),
    positive: reference(`${prefix}yyyy+`, 1).slice(4),
  };
}

/**
 * Whether a locale instruction only picks the words: a Windows locale id,
 * with no currency, number system, calendar but the Gregorian, or the
 * system's date or time format.
 */
function isLocaleOnly(instruction: string): boolean {
  const lcid = /^-([0-9a-f]{3,8})$/i.exec(instruction)?.[1];
  if (lcid === undefined) {
    return false;
  }
  const code = Number.parseInt(lcid, 16);
  const numberSystem = Math.floor(code / 2 ** 24) & 0xff;
  const calendar = (code >>> 16) & 0xff;
  const locale = code & 0xffff;
  return (
    numberSystem === 0 &&
    calendar <= 1 &&
    locale !== 0xf800 &&
    locale !== 0xf400
  );
}

/** Excel's year, month and day of a serial date, numfmt's way. */
function toYMD(date: number): [number, number, number] {
  // Excel's calendar starts on 1900-01-00 and has a 1900-02-29
  if (date === 0) {
    return [1900, 1, 0];
  }
  if (date === 60) {
    return [1900, 2, 29];
  }
  if (date < 60) {
    return [1900, date < 32 ? 1 : 2, ((date - 1) % 31) + 1];
  }
  let l = date + 68569 + 2415019;
  const n = Math.floor((4 * l) / 146097);
  l = l - Math.floor((146097 * n + 3) / 4);
  const i = Math.floor((4000 * (l + 1)) / 1461001);
  l = l - Math.floor((1461 * i) / 4) + 31;
  const j = Math.floor((80 * l) / 2447);
  const day = l - Math.floor((2447 * j) / 80);
  l = Math.floor(j / 11);
  const month = j + 2 - 12 * l;
  const year = 100 * (n - 49) + i + l;
  return [year | 0, month | 0, day | 0];
}

function digits(n: number, pad: boolean): string {
  return pad && n < 10 ? `0${n}` : String(n);
}

// values the compiled format is checked against numfmt on: midnight, the
// day Excel counts in 1900 and the days around it, times that round up to
// the next second or day, and the last day
const CHECKS = [
  0, 0.25, 0.75, 1, 59, 60, 61, 0.9999999, 45000.999995, 45000.5000058,
  2_958_464.99999,
];

/**
 * A function that formats dates and times like numfmt, or undefined for a
 * code with anything else. `reference` is numfmt with the parser's options:
 * the words come from it, and a compiled format that gives anything else
 * on a few values is not used.
 */
export function compileDateFormat(
  code: string,
  reference: ReferenceFormat,
): DateFormat | undefined {
  let tokens: Token[] = tokenize(code);

  // one section, and a text section after it at most
  const sectionEnd = tokens.findIndex((token) => token.type === "BREAK");
  if (sectionEnd !== -1) {
    const rest = tokens.slice(sectionEnd + 1);
    if (rest.length !== 1 || rest[0]?.type !== "TEXT") {
      return undefined;
    }
    tokens = tokens.slice(0, sectionEnd);
  }

  const pieces: Piece[] = [];
  const chunks: Chunk[] = [];
  let locale = "";
  let clock = 24;
  let dates = 0;

  const add = (kind: number, pad = false, text = ""): Piece => {
    // literals next to each other are one
    const last = pieces.at(-1);
    if (kind === LITERAL && last?.kind === LITERAL) {
      last.text += text;
      return last;
    }
    const piece = { kind, pad, text };
    pieces.push(piece);
    return piece;
  };
  const addDate = (piece: number, pad: boolean, unit: number): Chunk => {
    const chunk = {
      piece: add(piece, pad),
      unit,
      used: false,
      indeterminate: false,
    };
    chunks.push(chunk);
    dates++;
    return chunk;
  };

  for (const { type, value } of tokens) {
    switch (type) {
      case "DATETIME": {
        const name = value.toLowerCase();
        const length = name.length;
        const last = chunks.at(-1);
        switch (name[0]) {
          case "y":
            addDate(length <= 2 ? SHORT_YEAR : YEAR, false, UNIT_OTHER);
            break;
          case "d":
          case "a":
            if (name === "d" || name === "dd") {
              addDate(DAY_OF_MONTH, length === 2, UNIT_OTHER);
            } else {
              addDate(
                length === 3 ? SHORT_WEEKDAY : WEEKDAY,
                false,
                UNIT_OTHER,
              );
            }
            break;
          case "h":
            addDate(HOUR, length > 1, UNIT_HOUR);
            break;
          case "m":
            if (length === 3) {
              addDate(SHORT_MONTH_NAME, false, UNIT_OTHER);
            } else if (length === 5) {
              addDate(MONTH_INITIAL, false, UNIT_OTHER);
            } else if (length > 3) {
              addDate(MONTH_NAME, false, UNIT_OTHER);
            } else if (
              last !== undefined &&
              !last.used &&
              (last.unit & (UNIT_HOUR | UNIT_SECOND)) !== 0
            ) {
              // m after an hour or a second is a minute
              last.used = true;
              addDate(MINUTE, length > 1, UNIT_MINUTE);
            } else {
              addDate(MONTH, length > 1, UNIT_OTHER).indeterminate = true;
            }
            break;
          case "s": {
            const second = addDate(SECOND, length > 1, UNIT_SECOND);
            if (last !== undefined && (last.unit & UNIT_MINUTE) !== 0) {
              second.used = true;
            } else if (last?.indeterminate === true) {
              // m before a second is a minute
              last.indeterminate = false;
              last.unit = UNIT_MINUTE;
              last.piece.kind = MINUTE;
              second.used = true;
            }
            break;
          }
          default:
            // eras and Buddhist years
            return undefined;
        }
        break;
      }
      case "AMPM":
        clock = 12;
        add(value === "A/P" ? SHORT_AM_PM : AM_PM);
        dates++;
        break;
      case "LOCALE":
        if (locale !== "" || !isLocaleOnly(value)) {
          return undefined;
        }
        locale = `[$${value}]`;
        break;
      case "STRING":
      case "ESCAPED":
      case "CHAR":
      case "SLASH":
      case "COMMA":
      case "POINT":
      case "PAREN":
      case "DIGIT":
      case "CURRENCY":
        add(LITERAL, false, value);
        break;
      case "SPACE":
      case "SKIP":
        add(LITERAL, false, " ");
        break;
      case "MINUS":
        add(NEGATIVE);
        break;
      case "PLUS":
        add(POSITIVE);
        break;
      case "FILL":
      case "COLOR":
        // nothing to write
        break;
      default:
        return undefined;
    }
  }
  if (dates === 0) {
    return undefined;
  }

  let names: Names;
  try {
    names = readNames(locale, reference);
  } catch {
    return undefined;
  }
  for (const piece of pieces) {
    if (piece.kind === NEGATIVE || piece.kind === POSITIVE) {
      piece.text = piece.kind === NEGATIVE ? names.negative : names.positive;
      piece.kind = LITERAL;
    }
  }

  const compiled = (value: number): string | undefined => {
    if (!(value >= 0 && value < LAST_DATE)) {
      return undefined;
    }

    // to the nearest second, as numfmt rounds when no fraction is shown
    let date = Math.trunc(value);
    const t = DAY * (value - date);
    let time = Math.floor(t);
    if (t - time >= 0.5) {
      time += 1;
    }
    if (time === DAY) {
      time = 0;
      date += 1;
    }

    const [year, month, day] = toYMD(date);
    const hour = Math.floor(time / 60 / 60) % 60;
    const minute = Math.floor(time / 60) % 60;
    const second = time % 60;

    let text = "";
    for (const { kind, pad, text: literal } of pieces) {
      switch (kind) {
        case LITERAL:
          text += literal;
          break;
        case YEAR:
          text += String(year).padStart(4, "0");
          break;
        case SHORT_YEAR:
          text += digits(year % 100, true);
          break;
        case MONTH:
          text += digits(month, pad);
          break;
        case MONTH_INITIAL:
          text += (names.months[month - 1] ?? "").charAt(0);
          break;
        case SHORT_MONTH_NAME:
          text += names.shortMonths[month - 1] ?? "";
          break;
        case MONTH_NAME:
          text += names.months[month - 1] ?? "";
          break;
        case DAY_OF_MONTH:
          text += digits(day, pad);
          break;
        case SHORT_WEEKDAY:
          text += names.shortWeekdays[(6 + date) % 7] ?? "";
          break;
        case WEEKDAY:
          text += names.weekdays[(6 + date) % 7] ?? "";
          break;
        case HOUR:
          text += digits(hour % clock || (clock < 24 ? clock : 0), pad);
          break;
        case MINUTE:
          text += digits(minute, pad);
          break;
        case SECOND:
          text += digits(second, pad);
          break;
        case AM_PM:
          text += names.ampm[hour < 12 ? 0 : 1];
          break;
        case SHORT_AM_PM:
          text += hour < 12 ? "A" : "P";
          break;
      }
    }
    return text;
  };

  try {
    for (const value of CHECKS) {
      if (compiled(value) !== reference(code, value)) {
        return undefined;
      }
    }
  } catch {
    return undefined;
  }
  return compiled;
}
