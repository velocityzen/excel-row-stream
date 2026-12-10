import { Readable } from "node:stream";
import { describe, expect, test } from "vitest";
import {
  createNumberFormatter,
  FORMAT_CACHE_FORMATS,
  FORMAT_CACHE_LIMIT,
  formatNumber,
} from "../lib/format.js";
import {
  addSecondsToTimeFormats,
  dropEmptyValues,
  isEmptyRow,
  toError,
} from "../lib/helpers.js";
import {
  decodeXString,
  isTrue,
  parseWorkBookInfo,
  parseWorkBookRels,
  resolvePartPath,
} from "../lib/parts.js";
import {
  getColumnNumber,
  getRowNumber,
  MAX_COLUMNS,
} from "../lib/reference.js";

function columnName(column: number): string {
  let name = "";
  for (let n = column; n > 0; n = Math.floor((n - 1) / 26)) {
    name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  }
  return name;
}

describe("getColumnNumber", () => {
  test("every column from A to XFD", () => {
    for (let column = 1; column <= MAX_COLUMNS; column++) {
      expect(getColumnNumber(`${columnName(column)}${column}`)).toBe(column);
    }
  });

  test.each([
    ["A1", 1],
    ["z9", 26],
    ["AA1", 27],
    ["xfd1048576", 16_384],
    ["B", 2],
  ])("%s is column %i", (reference, column) => {
    expect(getColumnNumber(reference)).toBe(column);
  });

  test.each(["", "1", "XFE1", "AAAA1", "A1B", "$A1", "A-1", "Ä1"])(
    "%j is invalid",
    (reference) => {
      expect(() => getColumnNumber(reference)).toThrow(RangeError);
    },
  );
});

describe("getRowNumber", () => {
  test.each([
    ["1", 1],
    ["1048576", 1_048_576],
    ["007", 7],
  ])("%s", (reference, row) => {
    expect(getRowNumber(reference)).toBe(row);
  });

  test.each(["", "0", "1048577", "-1", "1.0", "a", "12345678"])(
    "%j is invalid",
    (reference) => {
      expect(() => getRowNumber(reference)).toThrow(RangeError);
    },
  );
});

describe("helpers", () => {
  test("dropEmptyValues keeps everything up to the last value", () => {
    expect(
      dropEmptyValues({ index: 1, values: [null, 1, null, undefined] }),
    ).toStrictEqual({ index: 1, values: [null, 1] });
    expect(dropEmptyValues({ index: 2, values: [null] })).toStrictEqual({
      index: 2,
      values: [],
    });
    const values = [1, 2];
    expect(dropEmptyValues({ index: 3, values }).values).toBe(values);
  });

  test("isEmptyRow", () => {
    expect(isEmptyRow({ index: 1, values: [] })).toBe(true);
    expect(isEmptyRow({ index: 1, values: [null, undefined] })).toBe(true);
    expect(isEmptyRow({ index: 1, values: [null, 0] })).toBe(false);
    expect(isEmptyRow({ index: 1, values: [""] })).toBe(false);
  });

  test("addSecondsToTimeFormats", () => {
    const styles = addSecondsToTimeFormats({
      formatCodes: new Map([
        [164, "h:mm AM/PM"],
        [165, "mm/dd/yyyy hh:mm"],
        [166, "[h]:mm"],
        [167, "0.00"],
      ]),
      cellXfs: [],
    });

    expect([...styles.formatCodes.values()]).toStrictEqual([
      "hh:mm:ss AM/PM",
      "mm/dd/yyyy hh:mm:ss",
      "[h]:mm",
      "0.00",
    ]);
  });

  test("toError", () => {
    const error = new Error("x");
    expect(toError(error)).toBe(error);
    expect(toError("text").message).toBe("text");
    const hostile = {
      toString() {
        throw new Error("no");
      },
    };
    expect(toError(hostile).cause).toBe(hostile);
  });
});

describe("parts", () => {
  test.each([
    ["worksheets/sheet1.xml", "xl/worksheets/sheet1.xml"],
    ["/xl/worksheets/sheet1.xml", "xl/worksheets/sheet1.xml"],
    ["./worksheets/../worksheets/Sheet1.xml", "xl/worksheets/sheet1.xml"],
    ["worksheets\\sheet1.xml", "xl/worksheets/sheet1.xml"],
    ["worksheets/my%20sheet.xml", "xl/worksheets/my sheet.xml"],
    ["worksheets/100%.xml", "xl/worksheets/100%.xml"],
  ])("resolvePartPath(%j)", (target, path) => {
    expect(resolvePartPath(target)).toBe(path);
  });

  test("isTrue", () => {
    expect([
      isTrue("1"),
      isTrue("true"),
      isTrue("0"),
      isTrue(undefined),
    ]).toStrictEqual([true, true, false, false]);
  });

  test("decodeXString", () => {
    expect(decodeXString("a_x000D__x000A_b")).toBe("a\r\nb");
    expect(decodeXString("_x005F_x0041_")).toBe("_x0041_");
    expect(decodeXString("_xZZZZ_ plain")).toBe("_xZZZZ_ plain");
  });

  test("a sheet's relationship, under r: or another prefix", async () => {
    const info = await parseWorkBookInfo(
      Readable.from([
        `<x:workbook><x:workbookPr date1904="true"/><x:sheets>` +
          `<x:sheet name="A" rel:id="rId1"/>` +
          `<x:sheet name="B" x:id="rIdX" r:id="rId2"/>` +
          `<x:sheet name="C" id="rId3"/><x:sheet rel:id="rId4"/>` +
          `</x:sheets></x:workbook>`,
      ]),
    );
    expect(info).toStrictEqual({
      sheetNames: new Map([
        ["rId1", "A"],
        ["rId2", "B"],
      ]),
      date1904: true,
    });
  });

  test("a relationship without an Id or a Target is skipped", async () => {
    const rels = await parseWorkBookRels(
      Readable.from([
        `<Relationships>` +
          `<Relationship Type="x/worksheet" Target="worksheets/a.xml"/>` +
          `<Relationship Id="rId2" Type="x/worksheet"/>` +
          `<Relationship Id="rId3" Type="x/worksheet" Target="worksheets/b.xml"/>` +
          `</Relationships>`,
      ]),
    );
    expect(rels).toStrictEqual({
      parts: new Map([["xl/worksheets/b.xml", "rId3"]]),
      worksheets: new Set(["xl/worksheets/b.xml"]),
    });
  });
});

describe("formatNumber", () => {
  const none = new Map<number, string>();

  test("General numbers stay numbers", () => {
    expect(formatNumber("1.5", 0, none, false)).toBe(1.5);
    expect(formatNumber("-0", 0, none, false)).toBe(-0);
    expect(formatNumber("1E-3", 0, none, false)).toBe(0.001);
  });

  test("built-in and custom formats", () => {
    expect(formatNumber("20064", 14, none, false)).toBe("12/6/1954");
    expect(formatNumber("0.5", 9, none, false)).toBe("50%");
    expect(
      formatNumber("20064", 164, new Map([[164, "yyyy-mm-dd"]]), false),
    ).toBe("1954-12-06");
    expect(formatNumber("20064", 14, none, true)).toBe("12/7/1958");
  });

  test("a custom General keeps the number, under any id and case", () => {
    expect(formatNumber("2", 0, new Map([[0, "General"]]), false)).toBe(2);
    // found by the workbook property: ssf, the formatter before numfmt,
    // formatted an id it didn't know as General text, so this was "0.5"
    expect(formatNumber("0.5", 164, new Map([[164, "General"]]), false)).toBe(
      0.5,
    );
    expect(formatNumber("0.5", 164, new Map([[164, "general"]]), false)).toBe(
      0.5,
    );
  });

  test("text that isn't a number, and empty text", () => {
    expect(formatNumber("abc", 14, none, false)).toBe("abc");
    expect(formatNumber("  ", 0, none, false)).toBeNull();
  });

  // codes from real workbooks that ssf, the formatter before numfmt, got
  // wrong or couldn't read
  test.each([
    // LibreOffice writes the dots of a date unescaped
    ["dd.mm.yyyy", "43990", "08.06.2020"],
    ["DD.MM.YYYY", "43990", "08.06.2020"],
    ["d.m.yy h.mm", "43990.75", "8.6.20 18.00"],
    // any comma between digits groups thousands
    ["#,###,##0", "1234567", "1,234,567"],
    ["###,###,##0.000", "2", "2.000"],
    ["#,##0.###", "43132.5", "43,132.5"],
    ["0,000,000", "1", "0,000,001"],
    // zeros pad, and currency signs needn't be quoted
    ["000.00", "12.3", "012.30"],
    ["£#,##0.00", "-1234.5", "-£1,234.50"],
    ['¥#.00" after"', "12.3", "¥12.30 after"],
    // a condition that doesn't hold leaves the number to the next section
    ['[<10]#" Wow"', "1.5", "2 Wow"],
    ['[<10]#" Wow"', "10", "10"],
    // 15 significant digits, as Excel shows them
    ["0.000000000000000", "45678.987654", "45678.987654000000000"],
  ])("%j formats %s as %j", (code, text, expected) => {
    expect(formatNumber(text, 164, new Map([[164, code]]), false)).toBe(
      expected,
    );
  });

  test("built-in formats are Excel's, as it shows them today", () => {
    expect(formatNumber("43990.75", 22, none, false)).toBe("6/8/2020 18:00");
    expect(formatNumber("-1234", 38, none, false)).toBe("(1,234)");
    expect(formatNumber("0.75", 47, none, false)).toBe("00:00.0");
  });

  test("an id of no format, built-in or custom, is General", () => {
    // ids 23 to 26 are General; numfmt maps ids past 81 onto built-in ones
    expect(formatNumber("0.5", 23, none, false)).toBe(0.5);
    expect(formatNumber("0.5", 164, none, false)).toBe(0.5);
    expect(formatNumber("0.5", 200, none, false)).toBe(0.5);
  });

  test("the 1904 date system moves dates, not durations or times", () => {
    const codes = new Map([
      [164, "yyyy-mm-dd"],
      [165, "[h]:mm"],
      [166, "h:mm"],
    ]);
    expect(formatNumber("0", 164, codes, true)).toBe("1904-01-01");
    expect(formatNumber("1.5", 165, codes, true)).toBe("36:00");
    expect(formatNumber("1.5", 166, codes, true)).toBe("12:00");
  });

  test("a date Excel can't show, or a code numfmt can't read, keeps the number", () => {
    const codes = new Map([
      [164, "yyyy-mm-dd"],
      [165, "[[["],
    ]);
    expect(formatNumber("-1", 164, codes, false)).toBe(-1);
    expect(formatNumber("3000000", 164, codes, false)).toBe(3000000);
    expect(formatNumber("1.5", 165, codes, false)).toBe(1.5);
    // a code that fails falls back to the built-in format of its id
    expect(formatNumber("0.5", 9, new Map([[9, "[[["]]), false)).toBe("50%");
  });
});

describe("createNumberFormatter", () => {
  const codes = new Map([
    [164, "yyyy-mm-dd"],
    [165, "General"],
  ]);

  test("gives what formatNumber gives, the first time and again", () => {
    const format = createNumberFormatter(codes, false);
    for (const [text, id] of [
      ["20064", 14],
      ["20064", 164],
      ["20064", 14],
      ["0.5", 165],
      ["0.5", 0],
      ["  ", 14],
      ["  ", 14],
      ["abc", 164],
      // one number in two spellings
      ["2.0064e4", 14],
      // -0 isn't cached, so it can't answer for 0, or 0 for it
      ["-0", 2],
      ["0", 2],
      ["-0", 2],
    ] as const) {
      expect(format(text, id)).toBe(formatNumber(text, id, codes, false));
    }
  });

  test("formats past the first 64 aren't cached, and still format", () => {
    const many = new Map(
      Array.from(
        { length: FORMAT_CACHE_FORMATS + 10 },
        (_, i) => [164 + i, `0.${"0".repeat(i % 6)}`] as const,
      ),
    );
    const format = createNumberFormatter(many, false);
    for (const _ of [1, 2]) {
      for (const id of many.keys()) {
        expect(format("1.23456", id)).toBe(
          formatNumber("1.23456", id, many, false),
        );
      }
    }
  });

  test("a full cache with few hits stops caching", () => {
    const format = createNumberFormatter(codes, true);
    for (let day = 0; day <= FORMAT_CACHE_LIMIT + 1; day++) {
      expect(format(String(day), 164)).toBe(
        formatNumber(String(day), 164, codes, true),
      );
    }
    expect(format("0", 164)).toBe("1904-01-01");
  });

  test("a full cache with many hits starts again", () => {
    const format = createNumberFormatter(codes, false);
    for (let day = 0; day <= FORMAT_CACHE_LIMIT + 1; day++) {
      // every value twice: half the lookups hit
      for (const _ of [1, 2]) {
        expect(format(String(day), 14)).toBe(
          formatNumber(String(day), 14, codes, false),
        );
      }
    }
    expect(format("20064", 14)).toBe("12/6/1954");
  });
});
