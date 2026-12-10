import { readFile } from "node:fs/promises";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { describe, expect, test } from "vitest";
import { createExcelParserStream, type RowWithValues } from "../lib/index.js";
import {
  buildParts,
  buildWorkbook,
  chunks,
  fixture,
  parseBytes,
  row,
  sheetsFirst,
  values,
  withDeadline,
  zipParts,
} from "./support/xlsx.js";

const DEADLINE = 5_000;
const EMPTY = Buffer.alloc(0);

/** Parses the chunks as they are, empty ones too. */
async function parseChunks(pieces: Buffer[]): Promise<RowWithValues[]> {
  const rows: RowWithValues[] = [];
  await pipeline(
    Readable.from(pieces),
    createExcelParserStream({ matchSheet: /.*/ }),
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

describe("broken input settles with an error", () => {
  test("truncated at any point", async () => {
    const bytes = await readFile(fixture("predefined_formats.xlsx"));
    const step = Math.max(1, Math.floor(bytes.length / 60));

    for (let length = 0; length < bytes.length - 22; length += step) {
      await expect(
        withDeadline(parseBytes(bytes.subarray(0, length), {}, 997), DEADLINE),
        `cut at ${length} of ${bytes.length}`,
      ).rejects.toBeInstanceOf(Error);
    }
  });

  test("truncated, with sheets spooled to disk", async () => {
    const bytes = buildWorkbook({
      sheets: [{ name: "Data", data: row(1, `<c r="A1"><v>1</v></c>`) }],
      sharedStrings: ["s"],
      order: sheetsFirst,
    });

    for (let length = 0; length < bytes.length - 22; length += 7) {
      await expect(
        withDeadline(parseBytes(bytes.subarray(0, length), {}, 64), DEADLINE),
      ).rejects.toBeInstanceOf(Error);
    }
  });

  test("an empty input", async () => {
    await expect(
      withDeadline(parseBytes(new Uint8Array()), DEADLINE),
    ).rejects.toThrow("FILE_ENDED");
  });

  test.each([
    ["past column XFD", "XFE1"],
    ["a huge column", "ZZZZZZ1"],
    ["no column", "1"],
    ["no column or row", ""],
    ["junk after the row", "A1:B2"],
    ["an absolute reference", "$A$1"],
  ])("a cell reference with %s", async (_, reference) => {
    const bytes = buildWorkbook({
      sheets: [
        { name: "Data", data: row(1, `<c r="${reference}"><v>1</v></c>`) },
      ],
    });

    const started = performance.now();
    await expect(withDeadline(parseBytes(bytes), DEADLINE)).rejects.toThrow(
      RangeError,
    );
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  test.each([["0"], ["1048577"], ["-1"], ["1.5"], ["x"]])(
    "a row number of %s",
    async (reference) => {
      const bytes = buildWorkbook({
        sheets: [{ name: "Data", data: `<row r="${reference}"/>` }],
      });

      await expect(withDeadline(parseBytes(bytes), DEADLINE)).rejects.toThrow(
        RangeError,
      );
    },
  );

  test("more than 16,384 cells in a row", async () => {
    const bytes = buildWorkbook({
      sheets: [
        {
          name: "Data",
          data: row(1, `<c r="XFD1"><v>1</v></c><c><v>2</v></c>`),
        },
      ],
    });

    await expect(withDeadline(parseBytes(bytes), DEADLINE)).rejects.toThrow(
      RangeError,
    );
  });

  test("a row after row 1,048,576", async () => {
    const bytes = buildWorkbook({
      sheets: [{ name: "Data", data: `<row r="1048576"/><row/>` }],
    });

    await expect(withDeadline(parseBytes(bytes), DEADLINE)).rejects.toThrow(
      RangeError,
    );
  });

  test.each([
    ["the sheet", "xl/worksheets/sheet1.xml", "<v>1</v>", "<v>7</v>"],
    ["the shared strings", "xl/sharedStrings.xml", "<t>s</t>", "<t>z</t>"],
  ])(
    "a stored entry whose data doesn't match its CRC-32: %s",
    async (_part, path, from, to) => {
      const parts = buildParts({
        sheets: [{ name: "Data", data: row(1, `<c r="A1"><v>1</v></c>`) }],
        sharedStrings: ["s"],
      });
      const bytes = Buffer.from(zipParts(parts, { level: () => 0 }));
      const at = bytes.indexOf(from, bytes.indexOf(path));
      bytes.write(to, at);

      // found by the robustness property: a corrupt entry that still
      // inflates used to give rows from the corrupt XML
      await expect(withDeadline(parseBytes(bytes), DEADLINE)).rejects.toThrow(
        `${path} is corrupt`,
      );
    },
  );
});

describe("input that is fine", () => {
  // Found by the robustness property. A tag cut off in its attributes at the
  // end of the XML is closed without being opened: a cut row emitted the
  // previous row's number again, and a cut first cell wrote to values[-1].
  test.each([
    [
      "a row",
      `<row r="1"><c r="A1"><v>1</v></c></row><row r="2" spans="`,
      [{ index: 1, values: [1] }],
    ],
    ["a cell", `<row r="1"><c r="A1" s="`, [{ index: 1, values: [] }]],
  ])("%s cut off in its attributes is ignored", async (_tag, data, rows) => {
    const bytes = buildWorkbook({ sheets: [{ name: "Data", data }] });

    const parsed = await withDeadline(parseBytes(bytes), DEADLINE);
    expect(parsed).toStrictEqual(rows);
    expect(parsed.map((row) => Object.keys(row.values))).toStrictEqual(
      rows.map((row) => Object.keys(row.values)),
    );
  });

  // Found by the QA audit: unzipper acknowledges a write only once it has
  // taken bytes from it, so an empty chunk stalled the stream for good.
  test.each([
    ["first", (pieces: Buffer[]) => [EMPTY, ...pieces]],
    [
      "in the middle",
      (pieces: Buffer[]) => pieces.flatMap((piece) => [piece, EMPTY]),
    ],
    ["last", (pieces: Buffer[]) => [...pieces, EMPTY]],
    [
      "many in a row",
      (pieces: Buffer[]) => [EMPTY, EMPTY, ...pieces, EMPTY, EMPTY],
    ],
  ])("an empty chunk %s doesn't stall the stream", async (_where, place) => {
    const bytes = await readFile(fixture("predefined_formats.xlsx"));
    const rows = await withDeadline(
      parseChunks(place(chunks(bytes, 1024))),
      DEADLINE,
    );
    expect(rows).toHaveLength(7);
  });

  test("input of nothing but empty chunks fails", async () => {
    await expect(
      withDeadline(parseChunks([EMPTY, EMPTY]), DEADLINE),
    ).rejects.toBeInstanceOf(Error);
  });

  test("bytes after the end of the zip are ignored", async () => {
    const bytes = await readFile(fixture("predefined_formats.xlsx"));
    const trailing = Buffer.concat([bytes, Buffer.from("trailing bytes")]);

    for (const chunkSize of [1, 7, 64, 1024, 64 * 1024]) {
      const rows = await withDeadline(
        parseBytes(trailing, {}, chunkSize),
        DEADLINE,
      );
      expect(rows).toHaveLength(7);
    }
  });

  test("so are writes that all come after the end of the zip", async () => {
    const bytes = await readFile(fixture("predefined_formats.xlsx"));
    const pieces = [
      ...chunks(bytes, 1024),
      ...Array.from({ length: 50 }, () => Buffer.from("more bytes")),
    ];

    expect(await withDeadline(parseChunks(pieces), DEADLINE)).toHaveLength(7);
  });

  test("the last column, XFD", async () => {
    const bytes = buildWorkbook({
      sheets: [{ name: "Data", data: row(1, `<c r="XFD1"><v>1</v></c>`) }],
    });

    const [only] = values(await parseBytes(bytes));
    expect(only).toHaveLength(16_384);
    expect(only?.at(-1)).toBe(1);
  });

  test("broken XML in a sheet doesn't hang", async () => {
    const bytes = buildWorkbook({
      sheets: [
        {
          name: "Data",
          data: `<row r="1"><c r="A1"><v>1</c></row><row r="2"><c r="A2" t="s"><v>`,
        },
      ],
      sharedStrings: ["s"],
    });

    await expect(
      withDeadline(parseBytes(bytes), DEADLINE).then(values),
    ).resolves.toBeInstanceOf(Array);
  });
});
