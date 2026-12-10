import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { format } from "numfmt";
import { describe, expect, test } from "vitest";
import { createRowToRowWithColumnsStream } from "../../lib/compose.js";
import { compileDateFormat, LAST_DATE } from "../../lib/dates.js";
import {
  createNumberFormatter,
  FORMAT_CACHE_FORMATS,
  FORMAT_CACHE_LIMIT,
  formatNumber,
} from "../../lib/format.js";
import { dropEmptyValues } from "../../lib/helpers.js";
import { decodeXString, resolvePartPath } from "../../lib/parts.js";
import { getColumnNumber, MAX_COLUMNS } from "../../lib/reference.js";
import type { RowWithColumns, RowWithValues } from "../../lib/types.js";

import { encodeX, texts } from "./workbook.js";

function columnName(column: number): string {
  let name = "";
  for (let n = column; n > 0; n = Math.floor((n - 1) / 26)) {
    name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  }
  return name;
}

describe("_xHHHH_ escapes", () => {
  test("decoding undoes Excel's encoding, for any text", () => {
    hegel.test((tc) => {
      const text = tc.draw(gs.oneOf(texts, gs.text()), "text");
      expect(decodeXString(encodeX(text))).toBe(text);
    });
  });
});

/** A date or time format code, and whether it holds only what compiles. */
interface DateCode {
  code: string;
  compiles: boolean;
}

/**
 * Date and time codes in any case, with any literals, locale and text
 * section, that compileDateFormat must take; and a quarter of the time, one
 * more piece that it may leave to numfmt.
 */
const dateCodes = (() => {
  const dateToken = gs
    .tuples(
      gs.sampledFrom(["y", "m", "d", "h", "s", "a"]),
      gs.integers({ minValue: 1, maxValue: 6 }),
      gs.sampledFrom(["lower", "upper", "mixed"]),
    )
    .map(([letter, length, letterCase]) => {
      const token = letter.repeat(letter === "a" ? length + 2 : length);
      if (letterCase === "lower") {
        return token;
      }
      return letterCase === "upper"
        ? token.toUpperCase()
        : token.charAt(0).toUpperCase() + token.slice(1);
    });
  const piece = gs.oneOf(
    dateToken.map((text) => ({ text, date: true })),
    // runs of hours, minutes and seconds, where m may be a minute
    gs
      .tuples(
        gs.arrays(gs.sampledFrom(["h", "hh", "m", "mm", "M", "s", "SS"]), {
          minSize: 2,
          maxSize: 4,
        }),
        gs.sampledFrom([":", " ", ""]),
      )
      .map(([tokens, separator]) => ({
        text: tokens.join(separator),
        date: true,
      })),
    gs
      .sampledFrom(["AM/PM", "am/pm", "A/P"])
      .map((text) => ({ text, date: true })),
    gs
      .sampledFrom([
        " ",
        "-",
        "+",
        "/",
        ":",
        ",",
        ".",
        "\\T",
        "\\ ",
        '"at"',
        '"时"',
        "_)",
        "*-",
        "(",
        ")",
        "$",
        "[Red]",
        "a/p",
      ])
      .map((text) => ({ text, date: false })),
  );
  const locale = gs.sampledFrom([
    "",
    "",
    "",
    "[$-409]",
    "[$-407]",
    "[$-40C]",
    "[$-411]",
    "[$-419]",
    "[$-010409]",
  ]);
  const textSection = gs.sampledFrom(["", "", ";@"]);
  // where a piece numfmt reads but compileDateFormat may not goes
  const other = gs.oneOf(
    gs
      .sampledFrom([
        "0",
        "1",
        ".0",
        ".00",
        "[h]",
        "[mm]",
        "[ss]",
        "e",
        "bb",
        "ggg",
        "B1",
        "[=1]",
        "#",
        "@",
        "General",
        "%",
        "E+",
      ])
      .map((text) => ({ text, at: "body" })),
    gs
      .sampledFrom([
        "[$-F800]",
        "[$-F400]",
        "[$$-409]",
        "[$-60409]",
        "[$-2000409]",
        "[$-en-US]",
      ])
      .map((text) => ({ text, at: "locale" })),
    gs
      .sampledFrom([";@;@", ";0", ';"x"@', ";yyyy", ";[Red]@", ";"])
      .map((text) => ({ text, at: "sections" })),
  );
  return gs
    .tuples(
      locale,
      gs.arrays(piece, { minSize: 1, maxSize: 8 }),
      textSection,
      gs.optional(gs.tuples(other, gs.integers({ minValue: 0, maxValue: 8 }))),
      gs.integers({ minValue: 0, maxValue: 3 }),
    )
    .map(([prefix, pieces, suffix, extra, chance]): DateCode => {
      const texts = pieces.map((piece) => piece.text);
      const added = chance === 0 && extra !== null ? extra : null;
      if (added !== null) {
        const [{ text, at }, position] = added;
        if (at === "body") {
          texts.splice(position, 0, text);
        } else if (at === "locale") {
          prefix = text;
        } else {
          suffix = text;
        }
      }
      const body = texts.join("");
      return {
        code: prefix + body + suffix,
        compiles:
          added === null &&
          pieces.some((piece) => piece.date) &&
          // a comma after a point scales the number
          !body.includes(".,"),
      };
    });
})();

/**
 * Serial dates: whole days and seconds, a hair either side, half seconds
 * that numfmt rounds up, and any.
 */
const serials = gs.oneOf(
  gs
    .tuples(
      gs.integers({ minValue: 0, maxValue: LAST_DATE }),
      gs.integers({ minValue: 0, maxValue: 86_399 }),
    )
    .map(([day, second]) => day + (2 * second + 1) / 172_800),
  gs.sampledFrom([0, -0, 1e-320, 1, 59, 60, 61, LAST_DATE - 1e-9, LAST_DATE]),
  gs
    .tuples(
      gs.integers({ minValue: 0, maxValue: LAST_DATE + 1 }),
      gs.integers({ minValue: 0, maxValue: 86_400 }),
      gs.sampledFrom([
        0, 1e-7, -1e-7, 1e-11, -1e-11, 4e-6, -4e-6, 5.7e-6, 5.8e-6, -5.8e-6,
      ]),
    )
    .map(([day, second, hair]) => day + second / 86_400 + hair),
  gs.floats({ minValue: -10, maxValue: LAST_DATE + 10 }),
  gs.floats(),
);

const NUMFMT_OPTIONS = {
  nbsp: false,
  dateSpanLarge: false,
  dateErrorThrows: true,
  throws: true,
};

function numfmt(code: string, value: number): string {
  return format(code, value, NUMFMT_OPTIONS);
}

describe("compileDateFormat", () => {
  test("formats a date as numfmt does, for any code it compiles", () => {
    hegel.test((tc) => {
      const { code, compiles } = tc.draw(dateCodes, "code");
      const values = tc.draw(
        gs.arrays(serials, { minSize: 1, maxSize: 20 }),
        "values",
      );

      const compiled = compileDateFormat(code, numfmt);
      if (compiles) {
        expect(compiled, code).toBeDefined();
      }
      if (compiled === undefined) {
        return;
      }
      for (const value of values) {
        const text = compiled(value);
        if (value >= 0 && value < LAST_DATE) {
          expect(text, String(value)).toBe(numfmt(code, value));
        } else {
          expect(text, String(value)).toBeUndefined();
        }
      }
    });
  });
});

describe("createNumberFormatter", () => {
  /** Format codes: common ones, General in any case, and any text at all. */
  const formatCodes = gs.oneOf(
    dateCodes.map(({ code }) => code),
    gs.sampledFrom([
      "yyyy-mm-dd",
      "General",
      "general",
      "GENERAL",
      "0.000",
      "h:mm AM/PM",
      "hh:mm:ss",
      "[h]:mm:ss",
      "@",
      "0%",
      "# ?/?",
      "0.00E+00",
      '"x"0',
      "",
    ]),
    gs.text({ maxSize: 12 }),
  );

  /** Cell text: a pool that repeats in several spellings, and anything. */
  const cellTexts = gs.oneOf(
    gs.sampledFrom([
      "0",
      "-0",
      "0.0",
      "-0.0",
      "1",
      "1.0",
      "1e0",
      "45000.5",
      "4.50005e4",
      "",
      " ",
      "abc",
      "Infinity",
      "1e999",
      "-1",
      "2958466",
    ]),
    gs.floats().map(String),
    gs.integers({ minValue: -1000, maxValue: 3_000_000 }).map(String),
    gs.text({ maxSize: 12 }),
  );

  test("gives what formatNumber gives, call after call", () => {
    hegel.test((tc) => {
      const date1904 = tc.draw(gs.booleans(), "date1904");
      const codes = new Map(
        tc.draw(
          gs.arrays(
            gs.tuples(gs.integers({ minValue: 0, maxValue: 300 }), formatCodes),
            { maxSize: 8 },
          ),
          "codes",
        ),
      );
      const ids = gs.oneOf(
        gs.sampledFrom([0, 14, 22, 164, ...codes.keys()]),
        gs.integers({ minValue: 0, maxValue: 400 }),
        gs.integers(),
      );
      const calls = tc.draw(
        gs.arrays(gs.tuples(cellTexts, ids), { maxSize: 100 }),
        "calls",
      );
      // formats used before the calls, so some of theirs may go uncached
      const before = tc.draw(
        gs.integers({ minValue: 0, maxValue: FORMAT_CACHE_FORMATS + 8 }),
        "formats used before",
      );
      // values for one format, each `repeats` times: enough to fill its
      // cache, with many hits or with none
      const run = tc.draw(
        gs.optional(
          gs.record({
            id: ids,
            values: gs.integers({
              minValue: 0,
              maxValue: FORMAT_CACHE_LIMIT * 2 + 10,
            }),
            repeats: gs.integers({ minValue: 1, maxValue: 6 }),
          }),
        ),
        "run",
      );

      const format = createNumberFormatter(codes, date1904);
      const check = (text: string, id: number) => {
        expect(format(text, id)).toStrictEqual(
          formatNumber(text, id, codes, date1904),
        );
      };

      for (let i = 0; i < before; i++) {
        check("1", 1000 + i);
      }
      for (const [text, id] of calls) {
        check(text, id);
      }
      if (run !== null) {
        for (let i = 0; i < run.values * run.repeats; i++) {
          check(String(Math.floor(i / run.repeats) + 0.25), run.id);
        }
        // and the calls again, with that cache full, cleared or dropped
        for (const [text, id] of calls) {
          check(text, id);
        }
      }
    });
  });
});

describe("cell references", () => {
  test("a reference parses to its column, or fails with a RangeError", () => {
    hegel.test((tc) => {
      const reference = tc.draw(
        gs.oneOf(
          gs.text({ maxSize: 20, alphabet: "AZaz09$:xX- " }),
          gs.composite((tc) => {
            const name = columnName(
              tc.draw(
                gs.oneOf(
                  gs.integers({ minValue: 1, maxValue: MAX_COLUMNS + 30 }),
                  gs.integers({ minValue: 1, maxValue: 2 ** 40 }),
                ),
              ),
            );
            const row = tc.draw(
              gs.oneOf(
                gs.integers({ minValue: 0, maxValue: 2e6 }).map(String),
                gs.text({ maxSize: 30, alphabet: "0123456789" }),
              ),
            );
            return (tc.draw(gs.booleans()) ? name.toLowerCase() : name) + row;
          }),
          gs.text({ maxSize: 20 }),
        ),
        "reference",
      );

      let column: number;
      try {
        column = getColumnNumber(reference);
      } catch (error) {
        expect(error).toBeInstanceOf(RangeError);
        return;
      }

      expect(Number.isInteger(column)).toBe(true);
      expect(column).toBeGreaterThanOrEqual(1);
      expect(column).toBeLessThanOrEqual(MAX_COLUMNS);
      const name = columnName(column);
      expect(reference.slice(0, name.length).toUpperCase()).toBe(name);
      expect(reference.slice(name.length)).toMatch(/^[0-9]*$/);
    });
  });
});

describe("dropEmptyValues", () => {
  test("drops exactly the empty values at the end", () => {
    hegel.test((tc) => {
      const values = tc.draw(
        gs.arrays(
          gs.oneOf<unknown>(
            gs.just(null),
            gs.just(undefined),
            gs.just(""),
            gs.integers(),
            gs.floats(),
            gs.booleans(),
            gs.text({ maxSize: 4 }),
            gs.just([]),
            gs.just({}),
          ),
          { maxSize: 40 },
        ),
        "values",
      );

      const { index, values: kept } = dropEmptyValues({ index: 7, values });

      expect(index).toBe(7);
      expect(kept).toStrictEqual(values.slice(0, kept.length));
      expect(kept.at(-1) ?? "end").not.toBeNull();
      expect(values.slice(kept.length).every((value) => value == null)).toBe(
        true,
      );
      if (kept.length === values.length) {
        expect(kept).toBe(values);
      }
    });
  });
});

describe("createRowToRowWithColumnsStream", () => {
  test("keys each value by its column's name, for any names", async () => {
    await hegel.testAsync(async (tc) => {
      const header = tc.draw(
        gs.arrays(
          gs.oneOf<unknown>(
            gs.sampledFrom([
              "__proto__",
              "constructor",
              "toString",
              "hasOwnProperty",
              "0",
              "1",
              "",
              "a",
              "A",
            ]),
            texts,
            gs.integers(),
            gs.floats(),
            gs.booleans(),
            gs.just(null),
            gs.just(undefined),
          ),
          { minSize: 1, maxSize: 20 },
        ),
        "header",
      );
      const sanitize = tc.draw(gs.booleans(), "sanitizeColumnName");
      const rows = tc.draw(
        gs.arrays(
          gs.arrays(
            gs.oneOf<unknown>(
              gs.integers(),
              gs.floats(),
              gs.booleans(),
              texts,
              gs.just(null),
            ),
            { maxSize: 24 },
          ),
          { maxSize: 6 },
        ),
        "rows",
      );

      const sanitizeColumnName = (name: string) => name.toLowerCase();
      const out: RowWithColumns[] = [];
      await pipeline(
        Readable.from(
          [header, ...rows].map((values, i): RowWithValues => ({
            index: i + 1,
            values,
          })),
        ),
        createRowToRowWithColumnsStream(sanitize ? { sanitizeColumnName } : {}),
        new Writable({
          objectMode: true,
          write(row: RowWithColumns, _encoding, callback) {
            out.push(row);
            callback();
          },
        }),
      );

      const names = header.map((value) =>
        sanitize ? sanitizeColumnName(String(value)) : String(value),
      );
      expect(out.map((row) => row.index)).toStrictEqual(
        rows.map((_, i) => i + 2),
      );

      for (const [i, values] of rows.entries()) {
        const expected = new Map<string, unknown>();
        for (
          let column = 0;
          column < Math.min(values.length, names.length);
          column++
        ) {
          expected.set(names[column] ?? "", values[column]);
        }

        const { columns } = out[i] ?? { columns: {} };
        expect(Object.getPrototypeOf(columns)).toBe(Object.prototype);
        expect(Object.keys(columns).sort()).toStrictEqual(
          [...expected.keys()].sort(),
        );
        for (const [name, value] of expected) {
          expect(Object.getOwnPropertyDescriptor(columns, name)?.value).toBe(
            value,
          );
        }
      }
    });
  });
});

describe("resolvePartPath", () => {
  test("every spelling of a target resolves to the same zip path", () => {
    hegel.test((tc) => {
      // any segment but `.` and `..`, without separators, `%`, which a
      // target has to encode, or lone surrogates, which it can't
      const segments = tc.draw(
        gs.arrays(
          gs
            .oneOf(
              gs.text({ minSize: 1, maxSize: 6, alphabet: "abcXYZ09_- é" }),
              gs.text({
                minSize: 1,
                maxSize: 12,
                excludeCategories: ["Cs"],
                excludeCharacters: "/\\%",
              }),
            )
            .map((segment) =>
              segment === "." || segment === ".." ? `${segment}x` : segment,
            ),
          { minSize: 1, maxSize: 5 },
        ),
        "segments",
      );
      const relative = `${segments.join("/")}.xml`;
      const path = `xl/${relative}`.toLowerCase();

      const spellings = [
        relative,
        `/xl/${relative}`,
        `./${relative}`,
        `../xl/${relative}`,
        `${segments[0] ?? ""}/../${relative}`,
        relative.replaceAll("/", "\\"),
        `${segments.map(encodeURIComponent).join("/")}.xml`,
        // upper case, where it lowers back to the same: not for ß
        ...(relative.toUpperCase().toLowerCase() === relative.toLowerCase()
          ? [relative.toUpperCase()]
          : []),
      ];

      for (const spelling of spellings) {
        expect(resolvePartPath(spelling), spelling).toBe(path);
      }
    });
  });
});
