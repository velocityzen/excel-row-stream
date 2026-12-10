import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { formatNumber } from "../lib/format.js";
import type { RowWithValues } from "../lib/types.js";
import { readRawWorkbook } from "./support/raw.js";
import { parseBytes, values, withDeadline } from "./support/xlsx.js";

/**
 * Workbooks from the tests of exceljs and Apache POI: saved by Excel,
 * LibreOffice, Google Sheets, WPS and Access, broken by fuzzers, or made to
 * attack a reader. tests/fixtures/corpus/README.md says where each comes
 * from and what it tests.
 */
function corpus(path: string): Uint8Array {
  return readFileSync(new URL(`./fixtures/corpus/${path}`, import.meta.url));
}

const DEADLINE = 10_000;

async function parse(path: string): Promise<RowWithValues[]> {
  return withDeadline(parseBytes(corpus(path)), DEADLINE);
}

describe("files that can't be read fail with an Error", () => {
  test.each([
    // password-protected: an encrypted workbook is an OLE2 file, not a zip
    ["poi/extenxls_pwd123.xlsx", "OLE2 compound file"],
    // two copies of a sheet: readers that pick different ones disagree
    [
      "poi/duplicate-filename.xlsx",
      "The zip holds the part xl/worksheets/sheet1.xml twice",
    ],
    // part names compare without case
    [
      "poi/duplicate-filename-case-insensitive.xlsx",
      "the second time as xl/worksheets/Sheet1.xml",
    ],
    // its rels name a shared strings part the zip doesn't hold: the text of
    // its cells is lost
    [
      "exceljs/missing-bits.xlsx",
      "Cell A1 is a shared string, but the workbook has no shared strings part",
    ],
    // an empty zip
    ["poi/invalid.xlsx", "isn't an xlsx file"],
    // broken by fuzzers: a Word document whose comments' descriptor gives
    // 680 bytes for their 685
    [
      "poi/clusterfuzz-testcase-minimized-POIFuzzer-5040805309710336.xlsx",
      "word/comments.xml is corrupt: no data descriptor for its 685 bytes follows them",
    ],
    [
      "poi/clusterfuzz-testcase-minimized-POIXSSFFuzzer-6448258963341312.xlsx",
      "xl/workbook.xml is corrupt: its CRC-32",
    ],
    [
      "poi/clusterfuzz-testcase-minimized-XLSX2CSVFuzzer-5025401116950528.xlsx",
      "unexpected end of file",
    ],
    [
      "poi/clusterfuzz-testcase-minimized-XLSX2CSVFuzzer-5636439151607808.xlsx",
      "The zip is cut short: it ends after 372 bytes",
    ],
    [
      "poi/clusterfuzz-testcase-minimized-XLSX2CSVFuzzer-6594557414080512.xlsx",
      "1.xml is corrupt: no data descriptor for its 83 bytes follows them",
    ],
  ])("%s", async (path, message) => {
    await expect(parse(path)).rejects.toThrow(message);
  });
});

const WORKBOOKS = [
  "exceljs/1904.xlsx",
  "exceljs/chart-sheet.xlsx",
  "exceljs/google-sheets.xlsx",
  "exceljs/invalid-xml.xlsx",
  "exceljs/libre-calc-as-excel-2007-365.xlsx",
  "exceljs/libre-calc-as-office-open-xml-spreadsheet.xlsx",
  "exceljs/shared_string_with_escape.xlsx",
  "exceljs/test-issue-1842.xlsx",
  "poi/52575_main.xlsx",
  "poi/60289.xlsx",
  "poi/64508.xlsx",
  "poi/Booleans.xlsx",
  "poi/MalformedSSTCount.xlsx",
  "poi/SimpleStrict.xlsx",
  "poi/XSSFSheet.copyRows.xlsx",
  "poi/bug70146.xlsx",
  "poi/clusterfuzz-testcase-minimized-POIXSSFFuzzer-5265527465181184.xlsx",
  "poi/invalid_cell_reference.xlsx",
  "poi/poc-xmlbomb.xlsx",
  "poi/stress020.xlsx",
  "poi/xlsx-corrupted.xlsx",
  "poi/DateFormatTests.xlsx",
  "poi/ElapsedFormatTests.xlsx",
  "poi/FormatChoiceTests.xlsx",
  "poi/FormatConditionTests.xlsx",
  "poi/GeneralFormatTests.xlsx",
  "poi/NumberFormatApproxTests.xlsx",
  "poi/NumberFormatTests.xlsx",
  "poi/TextFormatTests.xlsx",
];

describe("every workbook", () => {
  test.each(WORKBOOKS)(
    "%s gives the rows it always has, in any chunks",
    async (path) => {
      const bytes = corpus(path);
      const rows = await withDeadline(parseBytes(bytes), DEADLINE);
      expect(await parseBytes(bytes, {}, 997)).toStrictEqual(rows);
      expect(await parseBytes(bytes, {}, 7)).toStrictEqual(rows);

      const lines = rows.map((row) => JSON.stringify([row.index, row.values]));
      await expect(`${lines.join("\n")}\n`).toMatchFileSnapshot(
        `./__snapshots__/corpus/${path}.jsonl`,
      );
    },
  );
});

describe("what other writers do", () => {
  test("Google Sheets and LibreOffice, saving the same sheet", async () => {
    for (const path of [
      "exceljs/google-sheets.xlsx",
      "exceljs/libre-calc-as-excel-2007-365.xlsx",
      "exceljs/libre-calc-as-office-open-xml-spreadsheet.xlsx",
    ]) {
      expect(values(await parse(path)), path).toStrictEqual([
        ["BEGIN", "HIDDEN", "VISIBLE"],
        ["HIDDEN"],
        ["VISIBLE"],
      ]);
    }
  });

  test("a line break written as \\r\\n is \\n, as XML reads it", async () => {
    const rows = values(await parse("poi/XSSFSheet.copyRows.xlsx"));
    expect(rows[3]?.[0]).toBe("sheet.copyRows(1, 8, 1)\nDestination row ->");
    // Access wrote a carriage return as _x000D_, before a \r\n line break
    expect(values(await parse("poi/60289.xlsx"))[1]).toStrictEqual([
      1,
      "Rich Text\r\nTest",
    ]);
  });

  test("Strict Open XML, with its own namespaces and ISO 8601 dates", async () => {
    const rows = values(await parse("poi/SimpleStrict.xlsx"));
    expect(rows.slice(0, 4)).toStrictEqual([
      ["This is sheet 2"],
      ["Stuff"],
      [1, 2, 3, 4, 5, 6],
      ["1990-01-01"],
    ]);
  });

  test("dates in the 1904 date system", async () => {
    expect(values(await parse("exceljs/1904.xlsx"))).toContainEqual([
      null,
      "1/1/1904",
    ]);
  });

  test("dates with dots, thousands separators, and an empty shared string index", async () => {
    // written by a Slovenian accounting tool; ssf, the formatter before
    // numfmt, couldn't read DD.MM.YYYY or #,###,##0
    const rows = values(await parse("poi/64508.xlsx"));
    expect(rows[1]).toStrictEqual([
      "SI33738548",
      "04656-2020",
      "08.06.2020",
      "1",
      "",
      "0630996510285",
      "2.000",
    ]);
  });

  test("a formula's cached FALSE, 0 or empty text is its value", async () => {
    expect(values(await parse("poi/Booleans.xlsx"))).toStrictEqual([
      [true, null, "true from f"],
      [true, null, "true from copy"],
      [false, null, "false from f"],
      [false, null, "false from copy"],
    ]);
  });

  test("an escaped underscore makes an escape's look-alike text", async () => {
    expect(
      values(await parse("exceljs/shared_string_with_escape.xlsx")),
    ).toStrictEqual([["_x000D_"]]);
  });

  test("an inline string with its text in <v>", async () => {
    expect(values(await parse("poi/52575_main.xlsx"))).toStrictEqual([
      [10],
      ["POI rocks!"],
      [true],
    ]);
  });

  test("a cell reference without its row", async () => {
    expect(
      values(await parse("poi/invalid_cell_reference.xlsx")),
    ).toStrictEqual([["First inline cell", "Second inline cell"]]);
  });

  test("no DTD is read: entities aren't expanded, nor external ones fetched", async () => {
    const [bomb] = values(await parse("poi/poc-xmlbomb.xlsx"));
    expect(bomb?.[0]).toMatch(/^test123(&a5;)+$/);
    expect(values(await parse("poi/xlsx-corrupted.xlsx"))).toContainEqual([
      "test",
      "DOCTYPE",
      "XXE",
      "injection",
    ]);
  });

  test("a workbook whose only sheet is a chart, and an empty sheet", async () => {
    expect(
      await parse(
        "poi/clusterfuzz-testcase-minimized-POIXSSFFuzzer-5265527465181184.xlsx",
      ),
    ).toStrictEqual([]);
    expect(await parse("exceljs/test-issue-1842.xlsx")).toStrictEqual([]);
  });
});

// POI's tables of Excel's own formatting: each row has the text Excel's
// TEXT() gave, the format and the value
const FORMAT_TABLES = [
  "DateFormatTests",
  "ElapsedFormatTests",
  "FormatChoiceTests",
  "FormatConditionTests",
  "NumberFormatApproxTests",
  "NumberFormatTests",
];

describe("number formats against Excel's", () => {
  test.each(FORMAT_TABLES)("%s", async (name) => {
    const { date1904, cells } = readRawWorkbook(
      corpus(`poi/${name}.xlsx`),
      "Tests",
    );

    let compared = 0;
    const differences: string[] = [];
    // every row after the header: the tables have blank rows between groups
    const rows = new Set(
      [...cells.keys()].map((reference) => Number(/\d+$/.exec(reference)?.[0])),
    );
    for (const row of [...rows].filter((n) => n > 1).sort((a, b) => a - b)) {
      const expected = cells.get(`A${row}`)?.text;
      const code = cells.get(`B${row}`)?.text;
      const value = cells.get(`C${row}`);
      if (
        expected === undefined ||
        code === undefined ||
        value?.type !== "n" ||
        value.text === undefined ||
        // General keeps the number, by design
        code.toLowerCase() === "general"
      ) {
        continue;
      }

      compared++;
      const actual = formatNumber(
        value.text,
        164,
        new Map([[164, code]]),
        date1904,
      );
      if (actual !== expected) {
        differences.push(
          `${JSON.stringify(code)} ${value.text}: Excel ${JSON.stringify(expected)}, ours ${JSON.stringify(actual)}`,
        );
      }
    }

    // the differences, so that any change shows in review
    const summary = `${compared - differences.length} of ${compared} as Excel shows them`;
    await expect(
      [summary, ...differences].join("\n") + "\n",
    ).toMatchFileSnapshot(`./__snapshots__/corpus/formats/${name}.txt`);
    expect(compared).toBeGreaterThan(0);
  });
});
