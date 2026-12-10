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

// tokens written as they are
const LITERAL_TOKENS = new Set([
  "STRING",
  "ESCAPED",
  "CHAR",
  "SLASH",
  "COMMA",
  "POINT",
  "PAREN",
  "DIGIT",
  "CURRENCY",
]);

/** A code read into the pieces a compiled format writes. */
class Reader {
  readonly pieces: Piece[] = [];
  readonly chunks: Chunk[] = [];
  /** how many pieces show a part of the date or time */
  dates = 0;
  locale = "";
  clock = 24;

  add(kind: number, pad = false, text = ""): Piece {
    // literals next to each other are one
    const last = this.pieces.at(-1);
    if (kind === LITERAL && last?.kind === LITERAL) {
      last.text += text;
      return last;
    }
    const piece = { kind, pad, text };
    this.pieces.push(piece);
    return piece;
  }

  addDate(kind: number, pad: boolean, unit: number): Chunk {
    const chunk = {
      piece: this.add(kind, pad),
      unit,
      used: false,
      indeterminate: false,
    };
    this.chunks.push(chunk);
    this.dates++;
    return chunk;
  }

  /** Reads a token: false for one a compiled format can't write. */
  read({ type, value }: Token): boolean {
    if (LITERAL_TOKENS.has(type)) {
      this.add(LITERAL, false, value);
      return true;
    }

    switch (type) {
      case "DATETIME":
        return this.readDate(value.toLowerCase());
      case "AMPM":
        this.clock = 12;
        this.add(value === "A/P" ? SHORT_AM_PM : AM_PM);
        this.dates++;
        return true;
      case "LOCALE":
        if (this.locale !== "" || !isLocaleOnly(value)) {
          return false;
        }
        this.locale = `[$${value}]`;
        return true;
      case "SPACE":
      case "SKIP":
        this.add(LITERAL, false, " ");
        return true;
      case "MINUS":
      case "PLUS":
        this.add(type === "MINUS" ? NEGATIVE : POSITIVE);
        return true;
      case "FILL":
      case "COLOR":
        // nothing to write
        return true;
      default:
        return false;
    }
  }

  /** Reads a date token, lowercased: false for eras and Buddhist years. */
  readDate(name: string): boolean {
    const length = name.length;
    switch (name[0]) {
      case "y":
        this.addDate(length <= 2 ? SHORT_YEAR : YEAR, false, UNIT_OTHER);
        return true;
      case "d":
      case "a":
        if (name === "d" || name === "dd") {
          this.addDate(DAY_OF_MONTH, length === 2, UNIT_OTHER);
        } else {
          const kind = length === 3 ? SHORT_WEEKDAY : WEEKDAY;
          this.addDate(kind, false, UNIT_OTHER);
        }
        return true;
      case "h":
        this.addDate(HOUR, length > 1, UNIT_HOUR);
        return true;
      case "m":
        this.readMonthOrMinute(length);
        return true;
      case "s":
        this.readSecond(length);
        return true;
      default:
        return false;
    }
  }

  /** `m` to `mmmmm`: a month, or a minute after an hour or a second. */
  readMonthOrMinute(length: number): void {
    if (length >= 3) {
      const kind =
        length === 3
          ? SHORT_MONTH_NAME
          : length === 5
            ? MONTH_INITIAL
            : MONTH_NAME;
      this.addDate(kind, false, UNIT_OTHER);
      return;
    }

    const last = this.chunks.at(-1);
    if (
      last !== undefined &&
      !last.used &&
      (last.unit & (UNIT_HOUR | UNIT_SECOND)) !== 0
    ) {
      // m after an hour or a second is a minute
      last.used = true;
      this.addDate(MINUTE, length > 1, UNIT_MINUTE);
    } else {
      this.addDate(MONTH, length > 1, UNIT_OTHER).indeterminate = true;
    }
  }

  /** `s` or `ss`, which makes an `m` just before it a minute. */
  readSecond(length: number): void {
    const last = this.chunks.at(-1);
    const second = this.addDate(SECOND, length > 1, UNIT_SECOND);
    if (last !== undefined && (last.unit & UNIT_MINUTE) !== 0) {
      second.used = true;
    } else if (last?.indeterminate === true) {
      // m before a second is a minute
      last.indeterminate = false;
      last.unit = UNIT_MINUTE;
      last.piece.kind = MINUTE;
      second.used = true;
    }
  }
}

/**
 * The tokens of a code's one section, when a text section after it is all
 * it has besides: undefined for a code of more sections.
 */
function dateSection(tokens: Token[]): Token[] | undefined {
  const sectionEnd = tokens.findIndex((token) => token.type === "BREAK");
  if (sectionEnd === -1) {
    return tokens;
  }
  const rest = tokens.slice(sectionEnd + 1);
  return rest.length === 1 && rest[0]?.type === "TEXT"
    ? tokens.slice(0, sectionEnd)
    : undefined;
}

/** Whether a compiled format gives what numfmt gives on the check values. */
function matchesReference(
  compiled: DateFormat,
  code: string,
  reference: ReferenceFormat,
): boolean {
  try {
    return CHECKS.every((value) => compiled(value) === reference(code, value));
  } catch {
    return false;
  }
}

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
  const tokens = dateSection(tokenize(code));
  if (tokens === undefined) {
    return undefined;
  }

  const reader = new Reader();
  if (!tokens.every((token) => reader.read(token)) || reader.dates === 0) {
    return undefined;
  }

  let names: Names;
  try {
    names = readNames(reader.locale, reference);
  } catch {
    return undefined;
  }

  // the signs are the locale's words too
  const { pieces, clock } = reader;
  for (const piece of pieces) {
    if (piece.kind === NEGATIVE || piece.kind === POSITIVE) {
      piece.text = piece.kind === NEGATIVE ? names.negative : names.positive;
      piece.kind = LITERAL;
    }
  }

  // the hot path: a function call for each piece costs a twentieth
  // eslint-disable-next-line complexity -- one switch over the pieces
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
    // time is under a day, so the hour is under 24
    const hour = Math.floor(time / 3600);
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

  return matchesReference(compiled, code, reference) ? compiled : undefined;
}
