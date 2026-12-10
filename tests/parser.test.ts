import { describe, expect, test } from "vitest";
import {
  createExcelParserStream,
  parseExcelRows,
  type RowWithValues,
} from "../lib/index.js";
import type { ParseExcelRowsOptions } from "../lib/file.js";
import {
  buildParts,
  fixture,
  parseBytes,
  row,
  zipParts,
} from "./support/xlsx.js";

async function parseFixture(
  name: string,
  options: Partial<ParseExcelRowsOptions> = {},
): Promise<RowWithValues[]> {
  const rows: RowWithValues[] = [];
  await parseExcelRows({
    file: fixture(name),
    matchSheet: /.*/,
    onRow: (row) => rows.push(row),
    ...options,
  });
  return rows;
}

describe("fixtures", () => {
  test("date1904", async () => {
    expect(await parseFixture("date1904.xlsx")).toStrictEqual([
      { index: 1, values: ["string", "Data di nascita", "cap"] },
      { index: 2, values: ["string", "27/09/1986", 20064] },
    ]);
  });

  test("parses large files", async () => {
    const rows = await parseFixture("big.xlsx");
    expect(rows).toHaveLength(80_000);
    expect(rows[0]).toStrictEqual({
      index: 1,
      values: ["Default Email", "First Name", "Last Name"],
    });
    expect(rows.at(-1)).toStrictEqual({
      index: 80_000,
      values: ["email.79999@test.com", "Mario79999", "Rossi79999"],
    });
  });

  test("supports predefined formats", async () => {
    const rows = await parseFixture("predefined_formats.xlsx");
    expect(rows).toHaveLength(7);
    expect(rows[1]).toStrictEqual({
      index: 2,
      values: [
        "jhon",
        "doe",
        "maschio",
        "9/27/1986",
        1111111111,
        "test@gmail.com",
        "milano",
        20064,
        "gorgonzola",
        "italia",
      ],
    });
  });

  test("supports custom formats", async () => {
    // LibreOffice writes General as custom format 164: C2 is a General number
    expect(await parseFixture("import.xlsx")).toStrictEqual([
      { index: 1, values: ["string", "Data di nascita", "cap"] },
      { index: 2, values: ["string", "27/09/1986", 20064] },
    ]);
  });

  test("rejects a file that isn't a zip", async () => {
    await expect(parseFixture("notanxlsx")).rejects.toThrow(
      "The file isn't a zip, so it isn't an xlsx file: it starts with the bytes 69 20 61 6d",
    );
  });

  test("parses a file with no number format ids", async () => {
    const rows = await parseFixture("nonumfmt.xlsx", { dropEmptyRows: true });
    expect(rows).toHaveLength(2);
    expect(rows[1]).toStrictEqual({
      index: 2,
      values: [
        "lambrate",
        "Italy",
        "hello@example.com",
        "rossi",
        "mario",
        "MI",
        "M",
        "20131",
      ],
    });
  });

  test("supports rich text", async () => {
    expect(await parseFixture("richtext.xlsx")).toStrictEqual([
      { index: 1, values: [null, "B cell", "C cell"] },
    ]);
  });

  test("parses a sheet with uppercase in its name and a mixed first node", async () => {
    const rows = await parseFixture("uppercase_sheet_name.xlsx");
    expect(rows).toHaveLength(24);
    expect(rows[0]).toStrictEqual({
      index: 1,
      values: [
        "Category ID",
        "Parent category ID",
        "Name DE",
        "Name FR",
        "Name IT",
        "Name EN",
        "GS1 ID",
      ],
    });
    expect(rows.at(-1)).toStrictEqual({
      index: 24,
      values: ["2700", null, "Käse", "Käse"],
    });
  });

  test("parses 0 as 0", async () => {
    expect(await parseFixture("issue_44_empty_0.xlsx")).toStrictEqual([
      { index: 1, values: ["zero", "one"] },
      { index: 2, values: [0, 1] },
    ]);
  });

  test("fills empty cells with null", async () => {
    const rows = await parseFixture("empty_cell_order.xlsx");
    expect(rows[2]).toStrictEqual({
      index: 3,
      values: [null, null, null, null, "95"],
    });
  });

  test("adds seconds to custom time formats", async () => {
    const rows = await parseFixture("add_seconds.xlsx");
    expect(rows[0]?.values).toStrictEqual([
      "03/28/2022 12:00:00 AM",
      "03/26/2023 11:59:59 PM",
    ]);
  });

  test("keeps custom time formats as they are when asked", async () => {
    const rows = await parseFixture("add_seconds.xlsx", {
      alwaysAddSecondsToCustomTimeFormat: false,
    });
    expect(rows[0]?.values).toStrictEqual([
      "03/28/2022 12:00 AM",
      "03/26/2023 11:59 PM",
    ]);
  });

  test("drops empty rows and trailing empty cells", async () => {
    const rows = await parseFixture("add_seconds.xlsx", {
      dropEmptyRows: true,
      dropEmptyCells: true,
    });
    expect(rows).toHaveLength(1);
  });

  test("parses both sheets of a workbook, including the one that comes before the shared strings", async () => {
    // 2.0.0 emitted 48 of these 96 rows: the sheet spooled to disk was lost
    expect(await parseFixture("file_with_2_sheets.xlsx")).toHaveLength(96);

    for (const matchSheet of [/^Foglio1$/, /^Sheet1$/]) {
      expect(
        await parseFixture("file_with_2_sheets.xlsx", {
          matchSheet,
          dropEmptyRows: true,
        }),
      ).toStrictEqual([
        { index: 1, values: ["string", "Data di nascita", "cap"] },
        { index: 2, values: ["string", "9/27/1986", 20064] },
      ]);
    }
  });

  test("rejects with the error onRow throws", async () => {
    await expect(
      parseFixture("predefined_formats.xlsx", {
        onRow: (row) => {
          if (row.index === 3) {
            throw new Error("bad row");
          }
        },
      }),
    ).rejects.toThrow("bad row");
  });
});

describe("options", () => {
  const fine = { matchSheet: /.*/ };

  test.each([
    ["no options", undefined, "The options must be an object, not undefined"],
    ["null", null, "The options must be an object, not null"],
    [
      "a string for matchSheet",
      { matchSheet: "Sheet1" },
      'matchSheet must be a RegExp, not the string "Sheet1"',
    ],
    ["no matchSheet", {}, "matchSheet must be a RegExp, not undefined"],
    [
      "an array for matchSheet",
      { matchSheet: [/a/] },
      "matchSheet must be a RegExp, not an array",
    ],
    [
      "a string for a flag",
      { ...fine, dropEmptyRows: "yes" },
      'dropEmptyRows must be a boolean, not the string "yes"',
    ],
    [
      "a number for a flag",
      { ...fine, alwaysAddSecondsToCustomTimeFormat: 1 },
      "alwaysAddSecondsToCustomTimeFormat must be a boolean, not the number 1",
    ],
    [
      "an object for a flag",
      { ...fine, dropEmptyCells: {} },
      "dropEmptyCells must be a boolean, not an object",
    ],
    [
      "a negative limit",
      { ...fine, maxUncompressedBytes: -1 },
      "maxUncompressedBytes must be a whole number of bytes, 0 or more, or Infinity, not the number -1",
    ],
    [
      "a fractional limit",
      { ...fine, maxUncompressedBytes: 1.5 },
      "maxUncompressedBytes must be a whole number of bytes, 0 or more, or Infinity, not the number 1.5",
    ],
    [
      "NaN for a limit",
      { ...fine, maxUncompressedBytes: NaN },
      "maxUncompressedBytes must be a whole number of bytes, 0 or more, or Infinity, not the number NaN",
    ],
    [
      "a string for a limit",
      { ...fine, maxUncompressedBytes: "1mb" },
      'maxUncompressedBytes must be a whole number of bytes, 0 or more, or Infinity, not the string "1mb"',
    ],
  ])("%s is a TypeError at once", (_case, options, message) => {
    expect(() => createExcelParserStream(options as never)).toThrow(
      new TypeError(message),
    );
  });

  test("a long string is cut short in the message", () => {
    expect(() =>
      createExcelParserStream({ matchSheet: "x".repeat(100) } as never),
    ).toThrow(
      `matchSheet must be a RegExp, not the string "${"x".repeat(40)}…"`,
    );
  });

  test.each([0, 1, 2 ** 40, Infinity])("a limit of %d is fine", (limit) => {
    createExcelParserStream({ ...fine, maxUncompressedBytes: limit }).destroy();
  });

  test("parseExcelRows checks them before it opens the file", async () => {
    await expect(
      parseExcelRows({
        file: "/nonexistent/missing.xlsx",
        matchSheet: "Sheet1",
        onRow: () => undefined,
      } as never),
    ).rejects.toThrow(
      new TypeError('matchSheet must be a RegExp, not the string "Sheet1"'),
    );
  });

  test.each([
    [
      "file",
      { file: 1, onRow: () => undefined },
      "file must be a path, not the number 1",
    ],
    ["onRow", { file: "x.xlsx" }, "onRow must be a function, not undefined"],
  ])("and its own %s", async (_name, options, message) => {
    await expect(
      parseExcelRows({ ...fine, ...options } as never),
    ).rejects.toThrow(new TypeError(message));
  });
});

describe("input that isn't a zip", () => {
  test.each([
    ["text", Buffer.from("hello, world"), "starts with the bytes 68 65 6c 6c"],
    ["one byte", Buffer.from([0x41]), "starts with the bytes 41"],
    ["a PDF", Buffer.from("%PDF-1.7"), "starts with the bytes 25 50 44 46"],
  ])("%s fails with an Error that says so", async (_case, bytes, end) => {
    for (const size of [1, 3, 64]) {
      await expect(parseBytes(bytes, {}, size)).rejects.toThrow(
        `The file isn't a zip, so it isn't an xlsx file: it ${end}`,
      );
    }
  });

  test("an encrypted workbook says what it is", async () => {
    const ole2 = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
    await expect(parseBytes(ole2, {}, 1)).rejects.toThrow(
      "The file is an OLE2 compound file, not a zip: a password-protected workbook or an .xls file",
    );
  });

  test.each([
    ["nothing", Buffer.alloc(0)],
    ["the start of a zip", Buffer.from("PK")],
    [
      "an empty zip",
      Buffer.from([0x50, 0x4b, 0x05, 0x06, ...Array<number>(18).fill(0)]),
    ],
  ])("%s fails", async (_case, bytes) => {
    await expect(parseBytes(bytes)).rejects.toBeInstanceOf(Error);
  });
});

describe("maxUncompressedBytes", () => {
  // 64 MiB of zeros deflate to about 64 KiB: a zip bomb in miniature
  const bomb = zipParts(
    new Map([
      ...buildParts({
        sheets: [{ name: "Data", data: row(1, `<c><v>1</v></c>`) }],
      }),
      ["xl/media/zeros.bin", "\0".repeat(64 * 1024 * 1024)],
    ]),
  );

  test("stops a zip bomb early, with a RangeError", async () => {
    const started = performance.now();
    await expect(
      parseBytes(bomb, { maxUncompressedBytes: 1024 * 1024 }),
    ).rejects.toThrow(
      new RangeError(
        "The zip inflates to more than 1048576 bytes, the maxUncompressedBytes limit, in xl/media/zeros.bin",
      ),
    );
    // well before the 64 MiB are all inflated
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  test("counts every part, the ones the parser only reads past too", async () => {
    await expect(
      parseBytes(bomb, { maxUncompressedBytes: 64 * 1024 * 1024 }),
    ).rejects.toBeInstanceOf(RangeError);
  });

  test("is no limit by default", async () => {
    expect(await parseBytes(bomb)).toHaveLength(1);
  });
});
