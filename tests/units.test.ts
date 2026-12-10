import { Readable } from "node:stream";
import { describe, expect, test } from "vitest";
import { LruCache } from "../lib/cache.js";
import {
  cachedDateFormatCodes,
  createNumberFormatter,
  DATE_FORMATS_LIMIT,
  FORMAT_CACHE_FORMATS,
  FORMAT_CACHE_LIMIT,
  formatNumber,
  getDateFormat,
  readDecimal,
} from "../lib/format.js";
import {
  addSecondsToTimeFormat,
  addSecondsToTimeFormats,
  dropEmptyValues,
  isEmptyRow,
  toError,
} from "../lib/helpers.js";
import {
  fileName,
  isReady,
  partKind,
  sheetAction,
  spooledSheetName,
  type Known,
} from "../lib/plan.js";
import {
  decodeXString,
  isTrue,
  parseWorkbookInfo,
  parseWorkbookRels,
  resolvePartPath,
} from "../lib/parts.js";
import {
  cellName,
  getColumnNumber,
  getRowNumber,
  MAX_COLUMNS,
} from "../lib/reference.js";
import { Spool } from "../lib/spool.js";
import type { WorkbookRels } from "../lib/types.js";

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
    const formatCodes = new Map([
      [164, "h:mm AM/PM"],
      [165, "mm/dd/yyyy hh:mm"],
      [166, "[h]:mm"],
      [167, "0.00"],
    ]);
    const given = { formatCodes, cellXfs: [] };
    const styles = addSecondsToTimeFormats(given);

    expect([...styles.formatCodes.values()]).toStrictEqual([
      "hh:mm:ss AM/PM",
      "mm/dd/yyyy hh:mm:ss",
      "[h]:mm",
      "0.00",
    ]);
    // the styles given are left as they were
    expect(given.formatCodes).toBe(formatCodes);
    expect(formatCodes.get(164)).toBe("h:mm AM/PM");
  });

  test.each([
    // any case: Excel writes HH:MM too
    ["HH:MM", "hh:mm:ss"],
    ["H:MM AM/PM", "hh:mm:ss AM/PM"],
    ["[$-409]H:MM;@", "[$-409]hh:mm:ss;@"],
    ["MM/DD/YY HH:MM", "MM/DD/YY hh:mm:ss"],
    // every section, and every time in one
    ["h:mm;h:mm", "hh:mm:ss;hh:mm:ss"],
    ['h:mm" to "h:mm', 'hh:mm:ss" to "hh:mm:ss'],
    // with seconds already
    ["h:mm:ss", "hh:mm:ss"],
    ["h:mm:ss.000", "hh:mm:ss.000"],
    ["hhh:mm:sss", "hh:mm:ss"],
    // text in quotes or escaped, elapsed times and minutes alone stay
    ['"h:mm "h:mm', '"h:mm "hh:mm:ss'],
    ["h\\:mm", "h\\:mm"],
    ["[h]:mm", "[h]:mm"],
    ["mm:ss", "mm:ss"],
    ["h:mmmm", "h:mmmm"],
    ["0.00", "0.00"],
    ["", ""],
  ])("addSecondsToTimeFormat(%j) is %j", (code, seconds) => {
    expect(addSecondsToTimeFormat(code)).toBe(seconds);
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

describe("readDecimal", () => {
  test.each([
    ["1", 1],
    ["-1.5", -1.5],
    ["+.5", 0.5],
    ["1.", 1],
    ["1e3", 1000],
    ["1E-3", 0.001],
    [" 42 ", 42],
    ["\t-0\n", -0],
    ["", 0],
    ["0x10", undefined],
    ["0X1f", undefined],
    [" 0b101 ", undefined],
    ["0o17", undefined],
    ["Infinity", undefined],
    ["-Infinity", undefined],
    ["1e400", undefined],
    ["1_000", undefined],
    ["abc", undefined],
    ["05", 5],
  ])("readDecimal(%j) is %j", (text, value) => {
    expect(readDecimal(text)).toBe(value);
  });

  test("formatNumber keeps text that isn't a decimal number", () => {
    for (const text of ["0x10", "0b1", "0o7", "Infinity", "1e999"]) {
      expect(formatNumber(text, 0, new Map(), false)).toBe(text);
      expect(createNumberFormatter(new Map(), false)(text, 0)).toBe(text);
      expect(createNumberFormatter(new Map(), false)(text, 14)).toBe(text);
    }
  });
});

describe("cellName", () => {
  test.each([
    [1, 1, "A1"],
    [26, 2, "Z2"],
    [27, 3, "AA3"],
    [28, 7, "AB7"],
    [702, 1, "ZZ1"],
    [703, 1, "AAA1"],
    [16_384, 1_048_576, "XFD1048576"],
  ])("column %i, row %i is %s", (column, row, name) => {
    expect(cellName(column, row)).toBe(name);
  });
});

describe("LruCache", () => {
  test("drops the key used longest ago", () => {
    const cache = new LruCache<string, number>(2);
    cache.set("a", 1);
    cache.set("b", 2);
    expect(cache.get("a")).toBe(1);
    cache.set("c", 3);

    expect(cache.keys()).toStrictEqual(["a", "c"]);
    expect(cache.get("b")).toBeUndefined();
    expect(cache.size).toBe(2);
  });

  test("setting a key again makes it the newest", () => {
    const cache = new LruCache<string, number>(2);
    cache.set("a", 1);
    cache.set("b", 2);
    cache.set("a", 3);
    cache.set("c", 4);

    expect(cache.keys()).toStrictEqual(["a", "c"]);
    expect(cache.get("a")).toBe(3);
  });

  test("holds undefined and null values", () => {
    const cache = new LruCache<string, null | undefined>(2);
    cache.set("a", null);
    expect(cache.get("a")).toBeNull();
    expect(cache.keys()).toStrictEqual(["a"]);
  });

  test.each([0, -1, 1.5, NaN])("a limit of %d is a RangeError", (limit) => {
    expect(() => new LruCache(limit)).toThrow(RangeError);
  });

  test("the date format cache keeps the codes used last", () => {
    getDateFormat("yyyy-mm-dd");
    for (let i = 0; i < DATE_FORMATS_LIMIT; i++) {
      getDateFormat(`yyyy-mm-dd "${i}"`);
      // a code used again and again stays, as the codes of a busy sheet do
      getDateFormat("yyyy-mm-dd");
    }

    const codes = cachedDateFormatCodes();
    expect(codes).toHaveLength(DATE_FORMATS_LIMIT);
    expect(codes.at(-1)).toBe("yyyy-mm-dd");
    expect(codes).not.toContain('yyyy-mm-dd "0"');
    expect(getDateFormat("0.00")).toBeNull();
  });
});

describe("plan", () => {
  function rels(parts: Partial<WorkbookRels> = {}): WorkbookRels {
    return {
      parts: new Map([["xl/worksheets/sheet1.xml", "rId1"]]),
      worksheets: new Set(["xl/worksheets/sheet1.xml"]),
      ...parts,
    };
  }
  const info = {
    sheetNames: new Map([["rId1", "Data"]]),
    date1904: false,
  };
  const sheet = "xl/worksheets/sheet1.xml";
  const all = () => true;

  test("partKind", () => {
    expect(partKind("xl/workbook.xml")).toBe("workbook");
    expect(partKind("xl/_rels/workbook.xml.rels")).toBe("rels");
    expect(partKind("xl/styles.xml")).toBe("styles");
    expect(partKind("xl/sharedstrings.xml")).toBe("sharedStrings");
    expect(partKind("xl/worksheets/sheet1.xml")).toBe("worksheet");
    expect(partKind("xl/worksheets/_rels/sheet1.xml.rels")).toBe("other");
    expect(partKind("docprops/app.xml")).toBe("other");

    // parts the rels point at, wherever they are
    const custom = rels({
      styles: "xl/s.xml",
      sharedStrings: "xl/strings.xml",
      worksheets: new Set(["xl/data/one.xml"]),
    });
    expect(partKind("xl/s.xml", custom)).toBe("styles");
    expect(partKind("xl/strings.xml", custom)).toBe("sharedStrings");
    expect(partKind("xl/data/one.xml", custom)).toBe("worksheet");
  });

  test("isReady: parsed, or known not to exist", () => {
    const none: Known = { styles: false, sharedStrings: false };
    expect(isReady("styles", none)).toBe(false);
    expect(isReady("styles", { ...none, styles: true })).toBe(true);
    // the rels list the parts, and no styles
    expect(isReady("styles", { ...none, rels: rels() })).toBe(true);
    // the rels name styles, which haven't come yet
    expect(
      isReady("styles", { ...none, rels: rels({ styles: "xl/styles.xml" }) }),
    ).toBe(false);
    // rels without relationship types say nothing
    expect(
      isReady("sharedStrings", {
        ...none,
        rels: rels({ worksheets: new Set() }),
      }),
    ).toBe(false);
  });

  test("sheetAction", () => {
    const ready: Known = {
      info,
      rels: rels(),
      styles: true,
      sharedStrings: true,
    };
    expect(sheetAction(sheet, all, ready)).toBe("parse");
    expect(sheetAction(sheet, () => false, ready)).toBe("skip");
    // the name isn't known yet
    expect(sheetAction(sheet, all, { ...ready, info: undefined })).toBe(
      "spool",
    );
    expect(sheetAction(sheet, () => false, { ...ready, rels: undefined })).toBe(
      "spool",
    );
    // the shared strings come later
    expect(
      sheetAction(sheet, all, {
        ...ready,
        rels: rels({ sharedStrings: "xl/sharedstrings.xml" }),
        sharedStrings: false,
      }),
    ).toBe("spool");
  });

  test("spooledSheetName: the workbook's name, or the file's", () => {
    const known: Known = { styles: false, sharedStrings: false };
    expect(spooledSheetName(sheet, { ...known, info, rels: rels() })).toBe(
      "Data",
    );
    expect(spooledSheetName(sheet, known)).toBe("sheet1");
    expect(fileName("xl/worksheets/data.xml")).toBe("data");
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
    const info = await parseWorkbookInfo(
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
    const rels = await parseWorkbookRels(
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

describe("Spool", () => {
  test("a sheet that passes the budget goes to a file whole", async () => {
    const spool = new Spool(5);
    const pieces = ["abc", "def", "gh"].map((text) => Buffer.from(text));
    const spooled = await spool.write(Readable.from(pieces));

    expect(spooled.kind).toBe("file");
    expect(spool.held).toBe(0);
    const back = (await spool.read(spooled).toArray()) as Buffer[];
    expect(Buffer.concat(back).toString()).toBe("abcdefgh");
    await spool.dispose();
  });

  test("takes no new files once disposed", async () => {
    const spool = new Spool(0);
    await spool.dispose();
    await expect(
      spool.write(Readable.from([Buffer.from("x")])),
    ).rejects.toThrow("The spool was disposed: it takes no new files");
  });
});
