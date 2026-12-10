import { once } from "node:events";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { parseExcelRows } from "../lib/index.js";
import { Spool, type Spooled } from "../lib/spool.js";
import type { RowWithValues, WorkbookStreamOptions } from "../lib/types.js";
import {
  createExcelWorkbookStream,
  type WorkbookStreamInternals,
} from "../lib/workbook.js";
import {
  buildParts,
  buildWorkbook,
  chunks,
  excelOrder,
  fixture,
  parseBytes,
  row,
  sheetsFirst,
  sheetsLast,
  values,
  zipParts,
} from "./support/xlsx.js";

/** Parses with the settings only tests use. */
async function parseWith(
  bytes: Uint8Array,
  internals: WorkbookStreamInternals,
  options: Partial<WorkbookStreamOptions> = {},
): Promise<RowWithValues[]> {
  const rows: RowWithValues[] = [];
  await pipeline(
    Readable.from(chunks(bytes)),
    createExcelWorkbookStream({ matchSheet: /.*/, ...options }, internals),
    new Writable({
      objectMode: true,
      write(row: RowWithValues, _encoding, callback) {
        rows.push(row);
        callback();
      },
    }),
  );
  return rows;
}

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

  test("hidden sheets are matched as any other", async () => {
    const bytes = buildWorkbook({
      sheets: [
        { name: "Shown", data: cell(1) },
        { name: "Hidden", data: cell(2), state: "hidden" },
        { name: "VeryHidden", data: cell(3), state: "veryHidden" },
      ],
    });

    expect(values(await parseBytes(bytes))).toStrictEqual([[1], [2], [3]]);
    expect(
      values(await parseBytes(bytes, { matchSheet: /Hidden/ })),
    ).toStrictEqual([[2], [3]]);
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
    // assigning undefined would set the text "undefined": Linux has no TMPDIR
    if (originalTmpdir === undefined) {
      delete process.env.TMPDIR;
    } else {
      process.env.TMPDIR = originalTmpdir;
    }
    vi.restoreAllMocks();
    await rm(directory, { recursive: true, force: true });
  });

  const spooledParts = buildParts({
    sheets: [
      { name: "Wanted", data: cell(1) },
      { name: "Skipped", data: cell(2) },
    ],
    sharedStrings: ["s"],
  });
  // the sheets come before the shared strings, which come last
  const spooledWorkbook = zipParts(spooledParts, { order: excelOrder });

  /** The kinds of what the stream spooled: memory or file. */
  async function spooledKinds(write: {
    mock: { results: { value: unknown }[] };
  }): Promise<string[]> {
    const spooled = await Promise.all(
      write.mock.results.map(({ value }) => value as Promise<Spooled>),
    );
    return spooled.map(({ kind }) => kind);
  }

  test("small sheets that come early are kept in memory", async () => {
    const write = vi.spyOn(Spool.prototype, "write");
    expect(values(await parseBytes(spooledWorkbook))).toStrictEqual([[1], [2]]);
    expect(await spooledKinds(write)).toStrictEqual(["memory", "memory"]);
    expect(await readdir(directory)).toStrictEqual([]);
  });

  test("sheets past the memory budget go to files, which are removed", async () => {
    const write = vi.spyOn(Spool.prototype, "write");
    const spooled: string[] = [];
    const rows = await parseWith(spooledWorkbook, {
      spoolMemory: 0,
      onSpool: (path) => spooled.push(path),
    });
    expect(values(rows)).toStrictEqual([[1], [2]]);
    expect(spooled).toStrictEqual([
      "xl/worksheets/sheet1.xml",
      "xl/worksheets/sheet2.xml",
    ]);
    expect(await spooledKinds(write)).toStrictEqual(["file", "file"]);
    expect(await readdir(directory)).toStrictEqual([]);
  });

  test("a sheet that would pass the budget goes to a file, the first stays", async () => {
    const write = vi.spyOn(Spool.prototype, "write");
    const big = row(1, `<c r="A1"><v>${"1".repeat(600)}</v></c>`);
    const bytes = buildWorkbook({
      sheets: [
        { name: "Small", data: cell(1) },
        { name: "Big", data: big },
      ],
      sharedStrings: ["s"],
      order: excelOrder,
    });

    await parseWith(bytes, { spoolMemory: 400 });
    expect(await spooledKinds(write)).toStrictEqual(["memory", "file"]);
    expect(await readdir(directory)).toStrictEqual([]);
  });

  test("sheets that matchSheet rejects are never spooled", async () => {
    const write = vi.spyOn(Spool.prototype, "write");
    expect(
      values(
        await parseWith(
          spooledWorkbook,
          { spoolMemory: 0 },
          { matchSheet: /^Wanted$/ },
        ),
      ),
    ).toStrictEqual([[1]]);
    expect(write).toHaveBeenCalledTimes(1);
    expect(await readdir(directory)).toStrictEqual([]);
  });

  test("fail the stream when the directory can't be made", async () => {
    process.env.TMPDIR = join(directory, "missing", "deeper");
    await expect(
      parseWith(spooledWorkbook, { spoolMemory: 0 }),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("a failure to remove them doesn't keep the stream from closing", async () => {
    vi.spyOn(Spool.prototype, "dispose").mockRejectedValue(
      new Error("can't remove"),
    );
    const broken = spooledWorkbook.subarray(0, spooledWorkbook.length - 30);
    const parser = createExcelWorkbookStream(
      { matchSheet: /.*/ },
      { spoolMemory: 0 },
    );

    await expect(
      pipeline(
        Readable.from(chunks(broken)),
        parser,
        new Writable({
          objectMode: true,
          write(_row, _encoding, callback) {
            callback();
          },
        }),
      ),
    ).rejects.not.toThrow("can't remove");
    if (!parser.closed) {
      await once(parser, "close");
    }
    expect(parser.destroyed).toBe(true);
  });

  test("are removed when the zip inflates past maxUncompressedBytes", async () => {
    // a byte short: the last part, after the sheets are in files, passes it
    const total = [...spooledParts.values()].reduce(
      (sum, xml) => sum + Buffer.byteLength(xml),
      0,
    );
    const write = vi.spyOn(Spool.prototype, "write");
    await expect(
      parseWith(
        spooledWorkbook,
        { spoolMemory: 0 },
        { maxUncompressedBytes: total - 1 },
      ),
    ).rejects.toThrow(
      `The zip inflates to more than ${total - 1} bytes, the maxUncompressedBytes limit, in xl/sharedStrings.xml`,
    );
    expect(await spooledKinds(write)).toStrictEqual(["file", "file"]);
    expect(await readdir(directory)).toStrictEqual([]);

    // and a limit the parts fit parses
    expect(
      await parseWith(
        spooledWorkbook,
        { spoolMemory: 0 },
        { maxUncompressedBytes: total },
      ),
    ).toHaveLength(2);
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
    const parser = createExcelWorkbookStream(
      { matchSheet: /.*/ },
      { spoolMemory: 0 },
    );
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
    await expect(parseWith(broken, { spoolMemory: 0 })).rejects.toThrow();
    expect(await readdir(directory)).toStrictEqual([]);
  });
});
