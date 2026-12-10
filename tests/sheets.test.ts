import { once } from "node:events";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createExcelParserStream, parseExcelRows } from "../lib/index.js";
import { Spool } from "../lib/spool.js";
import {
  buildWorkbook,
  chunks,
  excelOrder,
  fixture,
  parseBytes,
  row,
  sheetsFirst,
  sheetsLast,
  values,
} from "./support/xlsx.js";

function cell(value: number): string {
  return row(1, `<c r="A1"><v>${value}</v></c>`);
}

const threeSheets = [
  { name: "Data", data: cell(1) },
  { name: "Data2", data: cell(2) },
  { name: "Other", data: cell(3) },
];

describe("matchSheet", () => {
  test.each([
    ["no flags", /Data/],
    ["g", /Data/g],
    ["y", /Data/y],
    ["gy", /Data/gy],
  ])("matches every sheet with %s", async (_, matchSheet) => {
    for (const order of [undefined, sheetsFirst]) {
      const bytes = buildWorkbook({ sheets: threeSheets, order });
      expect(values(await parseBytes(bytes, { matchSheet }))).toStrictEqual([
        [1],
        [2],
      ]);
      // the caller's regex is left as it was
      expect(matchSheet.lastIndex).toBe(0);
    }
  });

  test("finds names through absolute, relative and odd targets", async () => {
    const bytes = buildWorkbook({
      sheets: [
        { name: "Abs", data: cell(1), target: "/xl/worksheets/sheet1.xml" },
        {
          name: "Dot",
          data: cell(2),
          target: "./worksheets/../worksheets/sheet2.xml",
        },
        { name: "Case", data: cell(3), target: "Worksheets/SHEET3.xml" },
        {
          name: "Named",
          data: cell(4),
          path: "xl/worksheets/data.xml",
          target: "worksheets/data.xml",
        },
      ],
    });

    for (const [name, value] of [
      ["Abs", 1],
      ["Dot", 2],
      ["Case", 3],
      ["Named", 4],
    ] as const) {
      expect(
        values(
          await parseBytes(bytes, { matchSheet: new RegExp(`^${name}$`) }),
        ),
      ).toStrictEqual([[value]]);
    }
  });

  test("names a sheet the workbook doesn't list by its file", async () => {
    const bytes = buildWorkbook({
      sheets: [{ name: "Data", data: cell(1), target: "worksheets/other.xml" }],
    });

    expect(
      values(await parseBytes(bytes, { matchSheet: /^sheet1$/ })),
    ).toStrictEqual([[1]]);
  });
});

describe("part order", () => {
  test.each([
    ["metadata first", undefined],
    ["sheets first, as Excel writes", sheetsFirst],
    ["sheets last", sheetsLast],
  ])("%s", async (_, order) => {
    const bytes = buildWorkbook({
      sheets: [
        { name: "A", data: row(1, `<c r="A1" t="s"><v>0</v></c>`) },
        { name: "B", data: row(1, `<c r="A1" t="s"><v>1</v></c>`) },
      ],
      sharedStrings: ["a", "b"],
      order,
    });

    const rows = values(await parseBytes(bytes));
    expect(rows).toHaveLength(2);
    expect(rows).toContainEqual(["a"]);
    expect(rows).toContainEqual(["b"]);
  });

  test("rows of one sheet are never interleaved with another's", async () => {
    const many = (sheet: number) =>
      Array.from({ length: 2000 }, (_, i) =>
        row(i + 1, `<c r="A${i + 1}"><v>${sheet}</v></c>`),
      ).join("");

    const bytes = buildWorkbook({
      sheets: [
        { name: "A", data: many(1) },
        { name: "B", data: many(2) },
      ],
    });

    const rows = values(await parseBytes(bytes, {}, 512));
    expect(rows.map(([value]) => value)).toStrictEqual([
      ...Array<number>(2000).fill(1),
      ...Array<number>(2000).fill(2),
    ]);
  });
});

describe("temporary files", () => {
  const originalTmpdir = process.env.TMPDIR;
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "excel-row-stream-test-"));
    process.env.TMPDIR = directory;
  });

  afterEach(async () => {
    process.env.TMPDIR = originalTmpdir;
    vi.restoreAllMocks();
    await rm(directory, { recursive: true, force: true });
  });

  const spooledWorkbook = buildWorkbook({
    sheets: [
      { name: "Wanted", data: cell(1) },
      { name: "Skipped", data: cell(2) },
    ],
    sharedStrings: ["s"],
    order: excelOrder,
  });

  test("sheets that come before the shared strings are spooled, and removed", async () => {
    const write = vi.spyOn(Spool.prototype, "write");
    expect(values(await parseBytes(spooledWorkbook))).toStrictEqual([[1], [2]]);
    expect(write).toHaveBeenCalledTimes(2);
    expect(await readdir(directory)).toStrictEqual([]);
  });

  test("sheets that matchSheet rejects are never spooled", async () => {
    const write = vi.spyOn(Spool.prototype, "write");
    expect(
      values(await parseBytes(spooledWorkbook, { matchSheet: /^Wanted$/ })),
    ).toStrictEqual([[1]]);
    expect(write).toHaveBeenCalledTimes(1);
    expect(await readdir(directory)).toStrictEqual([]);
  });

  test("are removed when onRow throws", async () => {
    await expect(
      parseExcelRows({
        file: fixture("file_with_2_sheets.xlsx"),
        matchSheet: /.*/,
        onRow: () => {
          throw new Error("stop");
        },
      }),
    ).rejects.toThrow("stop");
    expect(await readdir(directory)).toStrictEqual([]);
  });

  test("are removed when the consumer destroys the stream", async () => {
    const parser = createExcelParserStream({ matchSheet: /.*/ });
    await expect(
      pipeline(
        Readable.from(chunks(spooledWorkbook)),
        parser,
        new Writable({
          objectMode: true,
          write(_row, _encoding, callback) {
            callback(new Error("consumer failed"));
          },
        }),
      ),
    ).rejects.toThrow("consumer failed");

    if (!parser.closed) {
      await once(parser, "close");
    }
    expect(await readdir(directory)).toStrictEqual([]);
  });

  test("are removed when the zip is broken", async () => {
    const broken = spooledWorkbook.subarray(0, spooledWorkbook.length - 30);
    await expect(parseBytes(broken)).rejects.toThrow();
    expect(await readdir(directory)).toStrictEqual([]);
  });
});
