import type { TestCase } from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { format, getFormatDateInfo, getFormatFromId } from "numfmt";
import {
  createExcelParserStream,
  type RowWithValues,
  type WorkbookStreamOptions,
} from "../../lib/index.js";
import { MAX_COLUMNS, MAX_ROWS } from "../../lib/reference.js";
import {
  createExcelWorkbookStream,
  type WorkbookStreamInternals,
} from "../../lib/workbook.js";
import {
  buildParts,
  chunksOf,
  escapeXml,
  fitChunkSizes,
  PART_ENCODINGS,
  styles as stylesXml,
  withDeadline,
  withProgressDeadline,
  type PartEncoding,
  type ZipOptions,
} from "../support/xlsx.js";

/**
 * A workbook model for the property tests: what a workbook holds, how it is
 * written, and the rows the parser should emit for it. The writer writes what
 * Excel and other tools write, and the expected values come from the model,
 * not from the parser's code.
 */

// ---------------------------------------------------------------- text

/** Characters XML 1.0 can't hold, and CR, which Excel also escapes. */
const XML_CANT_HOLD = Array.from({ length: 0x20 }, (_, code) =>
  String.fromCharCode(code),
)
  .filter((char) => char !== "\t" && char !== "\n")
  .concat(["\uFFFE", "\uFFFF"])
  .join("");

function needsEscape(code: number): boolean {
  return (
    (code < 0x20 && code !== 0x09 && code !== 0x0a) ||
    code === 0xfffe ||
    code === 0xffff
  );
}

const LOOK_ALIKE = /^_x[0-9A-Fa-f]{4}$/;

/**
 * Whether the underscore at `i` would start an escape once written: it is
 * before `xHHHH` and an underscore, or a character whose own escape starts
 * with one.
 */
function startsEscape(text: string, i: number): boolean {
  if (!LOOK_ALIKE.test(text.slice(i, i + 6))) {
    return false;
  }
  const next = text.charCodeAt(i + 6);
  return next === 0x5f || needsEscape(next);
}

/**
 * Writes text as Excel does: `_xHHHH_` for a character XML can't hold, and
 * `_x005F_` for an underscore that would otherwise start such an escape.
 */
export function encodeX(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (needsEscape(code)) {
      out += `_x${code.toString(16).toUpperCase().padStart(4, "0")}_`;
    } else if (code === 0x5f && startsEscape(text, i)) {
      out += "_x005F_";
    } else {
      out += text.charAt(i);
    }
  }
  return out;
}

/** How a workbook's writer writes text. */
interface TextStyle {
  /** everything outside printable ASCII as character references */
  charRefs: boolean;
  /** line breaks as `\r\n`, as LibreOffice can */
  crlf: boolean;
}

/**
 * Text as element content: escaped, and in the writer's style. Without `x`,
 * only XML's escapes: the parser reads number, error and date values as
 * they are.
 */
function xmlText(text: string, style: TextStyle, x = true): string {
  const escaped = escapeXml(x ? encodeX(text) : text);
  const written = style.charRefs
    ? escaped.replace(
        /[^\x20-\x7e]/gu,
        (char) => `&#x${(char.codePointAt(0) ?? 0).toString(16)};`,
      )
    : escaped;
  return style.crlf ? written.replaceAll("\n", "\r\n") : written;
}

/** Pieces of `_xHHHH_` escapes and their look-alikes, which can nest. */
const ESCAPE_PIECES = [
  "_",
  "x",
  "\u001f",
  "\r",
  "_x",
  "0041",
  "005F",
  "000D",
  "D800",
  "_x0041_",
  "_x005F_",
  "_x000D_",
  "_X0041_",
  "_x004",
];

/**
 * Cell text: anything a UTF-8 part can hold, which is anything but a lone
 * surrogate, short or long; text made of what the writer has to escape:
 * XML's specials, control characters, `_xHHHH_` look-alikes and astral
 * characters; and pieces of escapes.
 */
export const texts = gs.oneOf(
  gs.text({ maxSize: 12, excludeCategories: ["Cs"] }),
  gs.text({ maxSize: 200, excludeCategories: ["Cs"] }),
  gs.text({
    maxSize: 40,
    alphabet: "_x0D5Ff&<>\"' \t\n\r\u0001\u001f￾￿é\u{1f600}",
  }),
  gs
    .arrays(gs.sampledFrom(ESCAPE_PIECES), { maxSize: 12 })
    .map((pieces) => pieces.join("")),
);

/**
 * Text written with XML's escapes only, as number, error and date values
 * are: anything XML can hold.
 */
const rawTexts = gs.oneOf(
  gs.text({
    maxSize: 40,
    excludeCategories: ["Cs"],
    excludeCharacters: XML_CANT_HOLD,
  }),
  gs.text({ maxSize: 12, alphabet: "&<>\"' \t\n0123456789.eE+-_x" }),
);

// ---------------------------------------------------------------- strings

/** A shared or inline string: one run, or rich runs, and a phonetic guide. */
export interface StringItem {
  runs: string[];
  rich: boolean;
  /** a phonetic guide, which isn't part of the text */
  phonetic: string | null;
}

export const stringItems: gs.PrintableGenerator<StringItem> = gs.record({
  runs: gs.arrays(texts, { minSize: 1, maxSize: 3 }),
  rich: gs.booleans(),
  phonetic: gs.optional(texts),
});

function itemText(item: StringItem): string {
  return item.runs.join("");
}

/** The content of an `<si>` or `<is>`. */
function itemXml(item: StringItem, style: TextStyle): string {
  const t = (text: string) =>
    `<t xml:space="preserve">${xmlText(text, style)}</t>`;

  const body = item.rich
    ? item.runs.map((run) => `<r><rPr><b/></rPr>${t(run)}</r>`).join("")
    : t(itemText(item));

  return item.phonetic === null
    ? body
    : `${body}<rPh sb="0" eb="1">${t(item.phonetic)}</rPh><phoneticPr fontId="1"/>`;
}

// ---------------------------------------------------------------- styles

/** Excel's built-in number format ids. 0, General, is drawn separately. */
const BUILT_IN_FORMATS = [
  1, 2, 3, 4, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 37, 38, 39,
  40, 45, 46, 47, 48, 49,
];

/** The last built-in id: ids 23 to 36 and 50 to 81 depend on the locale. */
const LAST_BUILT_IN_FORMAT = 81;

/**
 * Custom format codes, and what they become with seconds added: every time
 * of hours and minutes, `h:mm` with or without seconds, in any case and in
 * any section, becomes `hh:mm:ss`; text in quotes or after a backslash, and
 * elapsed times, stay as they are.
 */
const CUSTOM_FORMATS = [
  { code: "0.000", seconds: "0.000" },
  { code: "HH:MM", seconds: "hh:mm:ss" },
  { code: "H:MM AM/PM", seconds: "hh:mm:ss AM/PM" },
  { code: "[$-409]H:MM;@", seconds: "[$-409]hh:mm:ss;@" },
  { code: "MM/DD/YY HH:MM", seconds: "MM/DD/YY hh:mm:ss" },
  { code: "h:mm;h:mm", seconds: "hh:mm:ss;hh:mm:ss" },
  { code: 'h:mm" to "h:mm', seconds: 'hh:mm:ss" to "hh:mm:ss' },
  { code: '"h:mm "h:mm', seconds: '"h:mm "hh:mm:ss' },
  { code: "h\\:mm", seconds: "h\\:mm" },
  { code: "yyyy-mm-dd", seconds: "yyyy-mm-dd" },
  { code: "h:mm", seconds: "hh:mm:ss" },
  { code: "hh:mm", seconds: "hh:mm:ss" },
  { code: "h:mm:ss", seconds: "hh:mm:ss" },
  { code: "h:mm:ss.000", seconds: "hh:mm:ss.000" },
  { code: "h:mm AM/PM", seconds: "hh:mm:ss AM/PM" },
  { code: "[$-409]h:mm AM/PM", seconds: "[$-409]hh:mm:ss AM/PM" },
  { code: "mm/dd/yyyy hh:mm", seconds: "mm/dd/yyyy hh:mm:ss" },
  { code: 'yyyy-mm-dd"T"h:mm', seconds: 'yyyy-mm-dd"T"hh:mm:ss' },
  { code: "h:mm;@", seconds: "hh:mm:ss;@" },
  { code: "[h]:mm:ss", seconds: "[h]:mm:ss" },
  { code: "[h]:mm", seconds: "[h]:mm" },
  { code: "mm:ss", seconds: "mm:ss" },
  { code: "[mm]:ss.0", seconds: "[mm]:ss.0" },
  { code: "dddd, mmmm d, yyyy", seconds: "dddd, mmmm d, yyyy" },
  { code: "mmm-yy", seconds: "mmm-yy" },
  { code: '#,##0.00 "USD"', seconds: '#,##0.00 "USD"' },
  { code: "#,##0;[Red]-#,##0", seconds: "#,##0;[Red]-#,##0" },
  { code: '0.00;-0.00;"zero";@', seconds: '0.00;-0.00;"zero";@' },
  { code: "0.00E+00", seconds: "0.00E+00" },
  { code: "# ?/?", seconds: "# ?/?" },
  { code: "0%", seconds: "0%" },
  { code: '"Total: "0', seconds: '"Total: "0' },
  { code: "@", seconds: "@" },
  { code: "General", seconds: "General" },
  { code: "general", seconds: "general" },
  { code: "GENERAL", seconds: "GENERAL" },
];

type CustomFormat = (typeof CUSTOM_FORMATS)[number];

export interface StylesModel {
  present: boolean;
  /** custom number formats, by id: from 164, or a built-in id's own */
  custom: { id: number; format: CustomFormat }[];
  /** the number format id of each cell format */
  cellXfs: number[];
}

const stylesModels: gs.PrintableGenerator<StylesModel> = gs.composite((tc) => {
  const custom = tc.draw(
    gs.arrays(
      gs.record({
        id: gs.oneOf(
          gs.integers({ minValue: 164, maxValue: 200 }),
          gs.integers({ minValue: 0, maxValue: 163 }),
        ),
        format: gs.sampledFrom(CUSTOM_FORMATS),
      }),
      { maxSize: 8, uniqueBy: (format) => format.id },
    ),
  );
  const formatIds = gs.oneOf(
    gs.just(0),
    gs.sampledFrom(BUILT_IN_FORMATS),
    // any id: built-in ones, General ones and ids of no format at all
    gs.integers({ minValue: 0, maxValue: 400 }),
    gs.integers({ minValue: 0, maxValue: 2 ** 31 - 1 }),
    ...(custom.length > 0 ? [gs.sampledFrom(custom.map(({ id }) => id))] : []),
  );

  return {
    // without styles, the rels name none: a sheet needn't wait for them
    present: tc.draw(gs.weightedBooleans(0.75)),
    custom,
    cellXfs: tc.draw(gs.arrays(formatIds, { minSize: 1, maxSize: 12 })),
  };
});

function isGeneral(code: string): boolean {
  return code.toLowerCase() === "general";
}

/** The number format of a cell style: a code, an id, or null for General. */
function formatOf(
  styles: StylesModel,
  style: number,
  addSeconds: boolean,
): { code?: string; id: number } | null {
  if (!styles.present) {
    return null;
  }

  const id = styles.cellXfs[style] ?? 0;
  const custom = styles.custom.find((format) => format.id === id);
  if (custom !== undefined) {
    const code = addSeconds ? custom.format.seconds : custom.format.code;
    return isGeneral(code) ? null : { code, id };
  }

  return id === 0 ? null : { id };
}

/**
 * A number in its format: by its code, or failing that by the built-in
 * format with its id, or failing both as it is. General keeps the number. A
 * date in the 1904 system is 1462 days after the same serial in the 1900
 * system, which numfmt counts in; a date Excel can't show keeps the number.
 */
function formatted(
  value: number,
  numberFormat: { code?: string; id: number },
  date1904: boolean,
): unknown {
  const builtIn =
    numberFormat.id <= LAST_BUILT_IN_FORMAT
      ? getFormatFromId(numberFormat.id)
      : undefined;
  for (const code of [numberFormat.code, builtIn]) {
    if (code === undefined) {
      continue;
    }
    if (isGeneral(code)) {
      return value;
    }
    const { year, month, day } = getFormatDateInfo(code);
    try {
      return format(
        code,
        date1904 && (year || month || day) ? value + 1462 : value,
        {
          nbsp: false,
          dateSpanLarge: false,
          dateErrorThrows: true,
        },
      );
    } catch {
      // the next
    }
  }
  return value;
}

// ---------------------------------------------------------------- cells

const ERRORS = [
  "#NULL!",
  "#DIV/0!",
  "#VALUE!",
  "#REF!",
  "#NAME?",
  "#NUM!",
  "#N/A",
  "#GETTING_DATA",
];

/** How a boolean is written, and what it is. */
const BOOLEANS = [
  { text: "1", value: true },
  { text: "0", value: false },
  { text: "true", value: true },
  { text: "false", value: false },
  { text: "TRUE", value: true },
  { text: "FALSE", value: false },
  { text: "True", value: true },
  { text: "False", value: false },
];

/** `t` of a number: none, `n`, or a type the parser doesn't know. */
const NUMBER_TYPES = [null, "n", "", "N", "D", "S", "x", "number"];

/** `t` of an empty cell: any type. */
const EMPTY_TYPES = [null, "n", "s", "b", "str", "e", "d", "inlineStr", "x"];

/** Attributes of a row or a cell that the parser has no use for. */
const ROW_EXTRAS = [
  'spans="1:5"',
  'ht="20.25"',
  'customHeight="1"',
  'hidden="1"',
  'x14ac:dyDescent="0.25"',
];
const CELL_EXTRAS = ['cm="1"', 'vm="1"', 'ph="1"'];

/**
 * Text `Number()` reads as a number that isn't a decimal one, or that isn't
 * finite: the parser keeps it as text.
 */
const nonDecimals = gs.oneOf(
  gs.sampledFrom(["Infinity", "-Infinity", "+Infinity", "1e400", "-1e309"]),
  gs
    .tuples(
      gs.sampledFrom(["", " ", "\t", "\n"]),
      gs.sampledFrom(["0x", "0X", "0b", "0B", "0o", "0O"]),
      gs.text({ minSize: 1, maxSize: 8, alphabet: "0123456789abcdefABCDEF" }),
    )
    .map(([space, prefix, digits]) => `${space}${prefix}${digits}${space}`),
);

/**
 * A decimal number as `Number()` reads it: digits, an optional sign, point
 * and exponent, and whitespace around it.
 */
const DECIMAL = /^\s*[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?\s*$/;

export type Cell =
  | {
      type: "number";
      text: string;
      t: string | null;
      style: number;
      formula: boolean;
    }
  | { type: "shared"; index: number; formula: boolean }
  | { type: "inline"; item: StringItem; inV: boolean }
  | { type: "str"; text: string; formula: boolean }
  | { type: "bool"; text: string; value: boolean; formula: boolean }
  | { type: "error"; text: string; formula: boolean }
  | { type: "date"; text: string }
  | { type: "empty"; style: number; t: string | null; open: boolean };

/** Any finite number, and many in the range of dates, 1900 to 9999. */
const numbers = gs.oneOf(
  gs.floats({ allowNan: false, allowInfinity: false }),
  gs.integers({ minValue: -100_000, maxValue: 3_000_000 }),
  gs.floats({ minValue: 0, maxValue: 2_958_466 }),
);

/**
 * How a number is written: as JavaScript, Excel or another tool would; or
 * text that isn't a number, which the parser keeps as it is.
 */
function numberText(tc: TestCase): string {
  const style = tc.draw(
    gs.sampledFrom([
      "plain",
      "exponential",
      "Exponential",
      "precision",
      "plus",
      "text",
      "nondecimal",
    ] as const),
  );
  if (style === "text") {
    return tc.draw(rawTexts);
  }
  if (style === "nondecimal") {
    return tc.draw(nonDecimals);
  }

  const value = tc.draw(numbers);
  switch (style) {
    case "plain":
      return Object.is(value, -0) ? "-0" : String(value);
    case "exponential":
      return value.toExponential();
    case "Exponential":
      return value.toExponential().toUpperCase();
    case "precision":
      return value.toPrecision(17);
    case "plus":
      return value < 0 ? String(value) : `+${value}`;
  }
}

/** ISO 8601 dates and times, any year to 9999, and with time zones. */
const isoDates = gs.composite((tc) => {
  const int = (minValue: number, maxValue: number, size = 2) =>
    String(tc.draw(gs.integers({ minValue, maxValue }))).padStart(size, "0");
  const date = `${int(0, 9999, 4)}-${int(1, 12)}-${int(1, 31)}`;
  if (!tc.draw(gs.booleans())) {
    return date;
  }

  const fraction = tc.draw(gs.booleans()) ? `.${int(0, 999, 3)}` : "";
  const zone = tc.draw(
    gs.sampledFrom(["", "Z", `+${int(0, 14)}:${int(0, 59)}`, "-05:00"]),
  );
  return `${date}T${int(0, 23)}:${int(0, 59)}:${int(0, 59)}${fraction}${zone}`;
});

function drawCell(
  tc: TestCase,
  styles: StylesModel,
  strings: number,
  shared: boolean,
): Cell {
  const all = [
    "number",
    "number",
    "shared",
    "inline",
    "str",
    "bool",
    "error",
    "date",
    "empty",
  ] as const;
  const types = shared ? all : all.filter((type) => type !== "shared");
  // styles past the end of cellXfs are General
  const style = () =>
    tc.draw(
      gs.oneOf(
        gs.integers({ minValue: 0, maxValue: styles.cellXfs.length + 1 }),
        gs.integers({ minValue: 0, maxValue: 2 ** 40 }),
      ),
    );

  switch (tc.draw(gs.sampledFrom(types))) {
    case "number":
      return {
        type: "number",
        text: numberText(tc),
        t: tc.draw(gs.sampledFrom(NUMBER_TYPES)),
        style: style(),
        formula: tc.draw(gs.booleans()),
      };
    case "shared":
      // an index past the strings is an empty string
      return {
        type: "shared",
        index: tc.draw(
          strings > 0 && tc.draw(gs.weightedBooleans(0.9))
            ? gs.integers({ minValue: 0, maxValue: strings - 1 })
            : gs.integers({ minValue: strings, maxValue: strings + 1000 }),
        ),
        formula: tc.draw(gs.booleans()),
      };
    case "inline":
      return {
        type: "inline",
        item: tc.draw(stringItems),
        inV: tc.draw(gs.weightedBooleans(0.2)),
      };
    case "str":
      return {
        type: "str",
        text: tc.draw(texts),
        formula: tc.draw(gs.weightedBooleans(0.8)),
      };
    case "bool":
      return {
        type: "bool",
        ...tc.draw(gs.sampledFrom(BOOLEANS)),
        formula: tc.draw(gs.booleans()),
      };
    case "error":
      return {
        type: "error",
        text: tc.draw(gs.oneOf(gs.sampledFrom(ERRORS), rawTexts)),
        formula: tc.draw(gs.booleans()),
      };
    case "date":
      return { type: "date", text: tc.draw(gs.oneOf(isoDates, rawTexts)) };
    case "empty":
      return {
        type: "empty",
        style: style(),
        t: tc.draw(gs.sampledFrom(EMPTY_TYPES)),
        open: tc.draw(gs.booleans()),
      };
  }
}

// ---------------------------------------------------------------- sheets

export interface CellAt {
  column: number;
  /** how the cell's reference is written; none only right after the last */
  ref: "upper" | "lower" | "none";
  /** attributes the parser has no use for */
  extras: string[];
  cell: Cell;
}

export interface RowModel {
  number: number;
  /** whether `r` is written; it can be left out right after the last row */
  r: boolean;
  extras: string[];
  cells: CellAt[];
}

export interface SheetModel {
  name: string;
  /** the sheet's `state`: hidden sheets are parsed as any other */
  state: "visible" | "hidden" | "veryHidden" | null;
  rows: RowModel[];
  /** where the sheet is in the zip, and how the workbook's rels point at it */
  location: "standard" | "custom" | "absolute" | "dotted";
}

/**
 * The number after `last`: usually close, sometimes far, and now and then
 * the last there is (`max`), as long as `last` isn't already there.
 */
function nextNumber(
  tc: TestCase,
  last: number,
  max: number,
  jump: number,
): number {
  if (last < max && tc.draw(gs.weightedBooleans(jump))) {
    return max;
  }

  return (
    last +
    tc.draw(
      gs.oneOf(
        gs.just(1),
        gs.integers({ minValue: 1, maxValue: 5 }),
        gs.integers({ minValue: 1, maxValue: 300 }),
      ),
    )
  );
}

function drawRow(
  tc: TestCase,
  last: number,
  draw: () => Cell,
): RowModel | undefined {
  const number = nextNumber(tc, last, MAX_ROWS, 0.005);
  if (number > MAX_ROWS) {
    return undefined;
  }

  const cells: CellAt[] = [];
  const count = tc.draw(gs.integers({ minValue: 0, maxValue: 12 }));
  let column = -1;
  for (let i = 0; i < count; i++) {
    const next = nextNumber(tc, column + 1, MAX_COLUMNS, 0.005) - 1;
    if (next >= MAX_COLUMNS) {
      break;
    }

    const refs = ["upper", "lower", "none"] as const;
    cells.push({
      column: next,
      ref: tc.draw(
        gs.sampledFrom(next === column + 1 ? refs : refs.slice(0, 2)),
      ),
      extras: tc.draw(gs.subsequences(CELL_EXTRAS)),
      cell: draw(),
    });
    column = next;
  }

  return {
    number,
    r: number === last + 1 ? tc.draw(gs.booleans()) : true,
    extras: tc.draw(gs.subsequences(ROW_EXTRAS)),
    cells,
  };
}

const sheetNames = gs.text({
  minSize: 1,
  maxSize: 31,
  excludeCategories: ["Cs", "Cc", "Cn"],
  excludeCharacters: "\\/?*[]:",
});

// ---------------------------------------------------------------- workbook

export interface WorkbookModel {
  sheets: SheetModel[];
  strings: StringItem[];
  /** whether the shared strings part is written when no cell uses it */
  sharedStringsPart: boolean;
  /**
   * whether the shared strings part is left out of the zip, though the rels
   * name it: a sheet with a shared string cell then fails
   */
  dropSharedStrings: boolean;
  styles: StylesModel;
  date1904: boolean;
  /** how text is written */
  text: TextStyle;
  /** a namespace prefix on the sheets' and shared strings' tags */
  prefix: boolean;
}

export interface ParseModel {
  options: WorkbookStreamOptions;
  /** the sheets `matchSheet` picks, by index */
  selected: number[];
  /** the sizes of the chunks the bytes come in, in turn: 0 is an empty chunk */
  chunkSizes: number[];
  /** a consumer that yields to the event loop for each row, so backpressure builds */
  slow: boolean;
  /** how many bytes of spooled sheets the parser keeps in memory: 0 spools to disk */
  spoolMemory: number | undefined;
  /** bytes after the end of the zip, which the parser ignores */
  trailing: Uint8Array;
  zip: {
    order: string[];
    stored: string[];
    descriptors: boolean;
    encoding: PartEncoding;
  };
}

export interface Drawn {
  workbook: WorkbookModel;
  parse: ParseModel;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
}

export function drawWorkbook(
  tc: TestCase,
  { maxSheets = 4, maxRows = 12 } = {},
): WorkbookModel {
  const strings = tc.draw(gs.arrays(stringItems, { maxSize: 10 }), "strings");
  const styles = tc.draw(stylesModels, "styles");
  // without shared string cells, the zip may have no shared strings part
  const shared = tc.draw(gs.weightedBooleans(0.75), "shared string cells");

  const names = tc.draw(
    gs.arrays(sheetNames, {
      minSize: 1,
      maxSize: maxSheets,
      uniqueBy: (name) => name.toLowerCase(),
    }),
    "sheet names",
  );

  const sheets = names.map((name, i): SheetModel => {
    const rows: RowModel[] = [];
    const count = tc.draw(
      gs.integers({ minValue: 0, maxValue: maxRows }),
      `rows of sheet ${i}`,
    );
    let last = 0;
    for (let r = 0; r < count; r++) {
      const row = drawRow(tc, last, () =>
        drawCell(tc, styles, strings.length, shared),
      );
      if (row === undefined) {
        break;
      }
      rows.push(row);
      last = row.number;
    }

    return {
      name,
      state: tc.draw(
        gs.sampledFrom([null, "visible", "hidden", "veryHidden"] as const),
      ),
      rows,
      location: tc.draw(
        gs.sampledFrom(["standard", "custom", "absolute", "dotted"] as const),
      ),
    };
  });

  return {
    sheets,
    strings,
    sharedStringsPart: tc.draw(gs.booleans()),
    dropSharedStrings: tc.draw(gs.weightedBooleans(0.05)),
    styles,
    date1904: tc.draw(gs.booleans()),
    text: {
      charRefs: tc.draw(gs.weightedBooleans(0.2)),
      crlf: tc.draw(gs.weightedBooleans(0.2)),
    },
    prefix: tc.draw(gs.weightedBooleans(0.2)),
  };
}

// ---------------------------------------------------------------- writing

function columnName(column: number): string {
  let name = "";
  for (let n = column + 1; n > 0; n = Math.floor((n - 1) / 26)) {
    name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  }
  return name;
}

function cellXml(at: CellAt, row: number, model: WorkbookModel): string {
  const reference = `${columnName(at.column)}${row}`;
  const r =
    at.ref === "none"
      ? ""
      : ` r="${at.ref === "lower" ? reference.toLowerCase() : reference}"`;
  const extras = at.extras.map((extra) => ` ${extra}`).join("");
  const f = (formula: boolean) => (formula ? "<f>SUM(A1:A2)</f>" : "");
  const v = (text: string, x = true) =>
    `<v>${xmlText(text, model.text, x)}</v>`;
  const s = (style: number) => (style === 0 ? "" : ` s="${style}"`);
  const t = (type: string | null) =>
    type === null ? "" : ` t="${escapeXml(type)}"`;

  const { cell } = at;
  switch (cell.type) {
    case "number":
      return `<c${r}${s(cell.style)}${t(cell.t)}${extras}>${f(cell.formula)}${v(cell.text, false)}</c>`;
    case "shared":
      return `<c${r} t="s"${extras}>${f(cell.formula)}<v>${cell.index}</v></c>`;
    case "inline":
      return cell.inV
        ? `<c${r} t="inlineStr"${extras}>${v(itemText(cell.item))}</c>`
        : `<c${r} t="inlineStr"${extras}><is>${itemXml(cell.item, model.text)}</is></c>`;
    case "str":
      return `<c${r} t="str"${extras}>${f(cell.formula)}${v(cell.text)}</c>`;
    case "bool":
      return `<c${r} t="b"${extras}>${f(cell.formula)}<v>${cell.text}</v></c>`;
    case "error":
      return `<c${r} t="e"${extras}>${f(cell.formula)}${v(cell.text, false)}</c>`;
    case "date":
      return `<c${r} t="d"${extras}>${v(cell.text, false)}</c>`;
    case "empty": {
      const open = `<c${r}${s(cell.style)}${t(cell.t)}${extras}`;
      return cell.open ? `${open}></c>` : `${open}/>`;
    }
  }
}

function sheetXml(sheet: SheetModel, model: WorkbookModel): string {
  return sheet.rows
    .map((row) => {
      const r = row.r ? ` r="${row.number}"` : "";
      const extras = row.extras.map((extra) => ` ${extra}`).join("");
      const cells = row.cells
        .map((at) => cellXml(at, row.number, model))
        .join("");
      return cells === ""
        ? `<row${r}${extras}/>`
        : `<row${r}${extras}>${cells}</row>`;
    })
    .join("");
}

function usesSharedStrings(model: WorkbookModel): boolean {
  return model.sheets.some((sheet) =>
    sheet.rows.some((row) =>
      row.cells.some(({ cell }) => cell.type === "shared"),
    ),
  );
}

/** The parts of the workbook's xlsx, by zip path. */
export function workbookParts(model: WorkbookModel): Map<string, string> {
  const parts = buildParts({
    sheets: model.sheets.map((sheet, i) => {
      const file =
        sheet.location === "custom" ? `data_${i + 1}` : `sheet${i + 1}`;
      return {
        name: sheet.name,
        state: sheet.state ?? undefined,
        data: sheetXml(sheet, model),
        path: `xl/worksheets/${file}.xml`,
        target:
          sheet.location === "absolute"
            ? `/xl/worksheets/${file}.xml`
            : sheet.location === "dotted"
              ? `./worksheets/../worksheets/${file}.xml`
              : `worksheets/${file}.xml`,
      };
    }),
    sharedStrings:
      usesSharedStrings(model) || model.sharedStringsPart
        ? model.strings
            .map((item) => `<si>${itemXml(item, model.text)}</si>`)
            .join("")
        : undefined,
    styles: model.styles.present
      ? stylesXml({
          numFmts: Object.fromEntries(
            model.styles.custom.map(({ id, format }) => [id, format.code]),
          ),
          cellXfs: model.styles.cellXfs,
        })
      : null,
    date1904: model.date1904,
    prefix: model.prefix ? "x:" : undefined,
  });

  if (model.dropSharedStrings) {
    parts.delete(SHARED_STRINGS);
  }
  return parts;
}

const SHARED_STRINGS = "xl/sharedStrings.xml";

/**
 * Chunk sizes: one size, or sizes taken in turn, with empty chunks among
 * them; one byte at a time; and one chunk for the lot.
 */
export const chunkSizes: gs.PrintableGenerator<number[]> = gs.oneOf(
  gs
    .oneOf(
      gs.integers({ minValue: 1, maxValue: 64 }),
      gs.integers({ minValue: 65, maxValue: 4096 }),
      gs.just(65_536),
    )
    .map((size) => [size]),
  gs
    .tuples(
      gs.arrays(gs.integers({ minValue: 0, maxValue: 512 }), { maxSize: 6 }),
      gs.integers({ minValue: 1, maxValue: 512 }),
    )
    .map(([sizes, size]) => [...sizes, size]),
  gs.just([0, 1]),
  gs.just([1]),
);

/** How to zip and parse a workbook: the part order, options and chunk size. */
export function drawParse(
  tc: TestCase,
  model: WorkbookModel,
  paths: string[],
): ParseModel {
  const selected = tc.draw(
    gs.subsequences(model.sheets.map((_, i) => i)),
    "selected sheets",
  );
  const names = selected.map((i) => escapeRegExp(model.sheets[i]?.name ?? ""));
  const flags = tc.draw(gs.sampledFrom(["", "g", "y", "gy", "u"]), "flags");
  const matchSheet = new RegExp(
    names.length === 0 ? "^(?!)" : `^(?:${names.join("|")})$`,
    flags,
  );

  return {
    options: {
      matchSheet,
      dropEmptyRows: tc.draw(gs.booleans(), "dropEmptyRows"),
      dropEmptyCells: tc.draw(gs.booleans(), "dropEmptyCells"),
      alwaysAddSecondsToCustomTimeFormat:
        tc.draw(
          gs.optional(gs.booleans()),
          "alwaysAddSecondsToCustomTimeFormat",
        ) ?? undefined,
    },
    selected,
    chunkSizes: tc.draw(chunkSizes, "chunk sizes"),
    slow: tc.draw(gs.booleans(), "slow consumer"),
    spoolMemory: tc.draw(
      gs.oneOf(
        gs.just(undefined),
        gs.just(0),
        gs.integers({ minValue: 1, maxValue: 4096 }),
      ),
      "spool memory",
    ),
    trailing: tc.draw(
      gs.oneOf(gs.just(new Uint8Array()), gs.binary({ maxSize: 300 })),
      "bytes after the zip",
    ),
    zip: {
      order: drawOrder(tc, paths),
      stored: tc.draw(gs.subsequences(paths), "stored parts"),
      descriptors: tc.draw(gs.booleans(), "data descriptors"),
      encoding: tc.draw(
        gs.oneOf(gs.just("utf8" as const), gs.sampledFrom(PART_ENCODINGS)),
        "part encoding",
      ),
    },
  };
}

const METADATA = ["xl/workbook.xml", "xl/_rels/workbook.xml.rels"];

/**
 * The order of the zip's parts: any order, or the workbook and its rels
 * first, as Excel writes them, so the parser knows the sheets' names.
 */
function drawOrder(tc: TestCase, paths: string[]): string[] {
  if (!tc.draw(gs.booleans(), "workbook and rels first")) {
    return tc.draw(gs.permutations(paths), "zip order");
  }
  const rest = paths.filter((path) => !METADATA.includes(path));
  return [...METADATA, ...tc.draw(gs.permutations(rest), "zip order")];
}

export function zipOptions(parse: ParseModel): ZipOptions {
  return {
    order: () => parse.zip.order,
    level: (path) => (parse.zip.stored.includes(path) ? 0 : 6),
    descriptors: parse.zip.descriptors,
    encoding: () => parse.zip.encoding,
  };
}

/**
 * The zip paths of the sheets the parser spools, by the zip order: a sheet
 * that comes before the workbook or its rels, which name it; and a sheet to
 * parse that comes before the styles or the shared strings, when the rels
 * name them, as they do when the zip holds them.
 */
export function expectedSpooled(
  model: WorkbookModel,
  parts: Map<string, string>,
  parse: ParseModel,
): string[] {
  // the rels name a part the zip was written with, though it was then dropped
  const named = {
    styles: model.styles.present,
    strings: usesSharedStrings(model) || model.sharedStringsPart,
  };

  const seen = new Set<string>();
  const spooled: string[] = [];
  const sheetPaths = [...parts.keys()].filter((path) =>
    path.startsWith("xl/worksheets/"),
  );
  for (const path of parse.zip.order) {
    const index = sheetPaths.indexOf(path);
    if (index !== -1) {
      const namesKnown =
        seen.has("xl/workbook.xml") && seen.has("xl/_rels/workbook.xml.rels");
      const ready =
        (seen.has("xl/styles.xml") || !named.styles) &&
        (seen.has(SHARED_STRINGS) || !named.strings);
      if (!namesKnown || (parse.selected.includes(index) && !ready)) {
        spooled.push(path.toLowerCase());
      }
    }
    seen.add(path);
  }
  return spooled;
}

/**
 * The message the parser should fail with, if any: a sheet it parses has a
 * shared string cell, and the zip has no shared strings.
 */
export function expectedError(
  model: WorkbookModel,
  parse: ParseModel,
): string | undefined {
  if (!model.dropSharedStrings) {
    return undefined;
  }
  const shared = parse.selected.some((i) =>
    model.sheets[i]?.rows.some((row) =>
      row.cells.some(({ cell }) => cell.type === "shared"),
    ),
  );
  return shared
    ? "is a shared string, but the workbook has no shared strings part"
    : undefined;
}

// ---------------------------------------------------------------- oracle

function cellValue(
  cell: Cell,
  model: WorkbookModel,
  addSeconds: boolean,
): unknown {
  switch (cell.type) {
    case "number": {
      // no number is null; text that isn't a finite decimal number is
      // kept as it is
      if (cell.text.trim() === "") {
        return null;
      }
      const value = DECIMAL.test(cell.text) ? Number(cell.text) : NaN;
      if (!Number.isFinite(value)) {
        return cell.text;
      }
      const format = formatOf(model.styles, cell.style, addSeconds);
      return format === null ? value : formatted(value, format, model.date1904);
    }
    case "shared": {
      const item = model.strings[cell.index];
      return item === undefined ? "" : itemText(item);
    }
    case "inline":
      return itemText(cell.item);
    case "str":
    case "error":
    case "date":
      return cell.text;
    case "bool":
      return cell.value;
    case "empty":
      return null;
  }
}

/** The rows the parser should emit for one sheet. */
export function expectedRows(
  sheet: SheetModel,
  model: WorkbookModel,
  options: WorkbookStreamOptions,
): RowWithValues[] {
  const addSeconds = options.alwaysAddSecondsToCustomTimeFormat ?? true;
  return sheet.rows.flatMap((row) => {
    const last = row.cells.at(-1);
    const values: unknown[] = Array.from(
      { length: last === undefined ? 0 : last.column + 1 },
      () => null,
    );
    for (const { column, cell } of row.cells) {
      values[column] = cellValue(cell, model, addSeconds);
    }

    if (options.dropEmptyRows && values.every((value) => value === null)) {
      return [];
    }

    let end = values.length;
    while (options.dropEmptyCells && end > 0 && values[end - 1] === null) {
      end--;
    }

    return [{ index: row.number, values: values.slice(0, end) }];
  });
}

// ---------------------------------------------------------------- parsing

export interface Outcome {
  rows: RowWithValues[];
  error?: unknown;
}

export interface ParseSettings {
  chunkSizes?: readonly number[];
  slow?: boolean;
  deadline?: number;
  /** settings for the parser that only tests use */
  internals?: WorkbookStreamInternals;
}

/** Yields the chunks, calling `progress` as each one is taken. */
function* reporting(
  chunks: readonly Buffer[],
  progress: () => void,
): Generator<Buffer> {
  for (const chunk of chunks) {
    progress();
    yield chunk;
  }
}

/**
 * Parses the bytes in chunks, scaled up for a large input by
 * `fitChunkSizes`, and waits until the parser has closed, so its temporary
 * files are gone. Rejects if the parser goes `deadline` ms without
 * taking a chunk or giving a row, or takes longer than that to close: a
 * parse that is slow but keeps going isn't a hang.
 */
export async function parse(
  bytes: Uint8Array,
  options: WorkbookStreamOptions,
  {
    chunkSizes = [65_536],
    slow = false,
    deadline = 10_000,
    internals,
  }: ParseSettings = {},
): Promise<Outcome> {
  const rows: RowWithValues[] = [];
  const parser =
    internals === undefined
      ? createExcelParserStream(options)
      : createExcelWorkbookStream(options, internals);
  // not events.once, which rejects when the parser emits an error
  const closed = new Promise((resolve) => parser.once("close", resolve));

  let error: unknown;
  try {
    await withProgressDeadline(
      (progress) =>
        pipeline(
          Readable.from(
            reporting(
              chunksOf(bytes, fitChunkSizes(chunkSizes, bytes.length)),
              progress,
            ),
          ),
          parser,
          new Writable({
            objectMode: true,
            write(row: RowWithValues, _encoding, callback) {
              progress();
              rows.push(row);
              if (slow) {
                setImmediate(callback);
              } else {
                callback();
              }
            },
          }),
        ),
      deadline,
    );
  } catch (thrown) {
    error = thrown;
  }

  if (error instanceof Error && error.message.startsWith("did not settle")) {
    parser.destroy();
    throw error;
  }

  await withDeadline(closed, deadline);
  return error === undefined ? { rows } : { rows, error };
}
