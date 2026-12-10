import { describe, expect, test } from "vitest";
import { parseExcelRows, type RowWithValues } from "../lib/index.js";
import type { ParseExcelRowsOptions } from "../lib/file.js";
import { fixture } from "./support/xlsx.js";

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
      "invalid signature: 0x6d612069",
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
