import { Readable, Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createReadStream } from "node:fs";
import { describe, expect, test } from "vitest";
import {
  createExcelParserStream,
  createRowToRowAsObjectStream,
  createRowToRowWithColumnsStream,
  createThrowIfEmptyStream,
  type RowWithValues,
} from "../lib/index.js";
import { buildWorkbook, chunks, fixture, row } from "./support/xlsx.js";

async function collect(
  ...streams: NodeJS.ReadWriteStream[]
): Promise<unknown[]> {
  const out: unknown[] = [];
  await pipeline(
    createReadStream(fixture("predefined_formats.xlsx")),
    createExcelParserStream({ matchSheet: /.*/, dropEmptyRows: true }),
    ...(streams as [NodeJS.ReadWriteStream]),
    new Writable({
      objectMode: true,
      write(chunk: unknown, _encoding, callback) {
        out.push(chunk);
        callback();
      },
    }),
  );
  return out;
}

async function collectRows(
  rows: RowWithValues[],
  stream: Transform,
): Promise<unknown[]> {
  const out: unknown[] = [];
  await pipeline(
    Readable.from(rows),
    stream,
    new Writable({
      objectMode: true,
      write(chunk: unknown, _encoding, callback) {
        out.push(chunk);
        callback();
      },
    }),
  );
  return out;
}

describe("createRowToRowWithColumnsStream", () => {
  test("keys rows by the header", async () => {
    const rows = await collect(createRowToRowWithColumnsStream());

    expect(rows).toHaveLength(6);
    expect(rows[0]).toStrictEqual({
      index: 2,
      columns: {
        Nome: "jhon",
        Cognome: "doe",
        sesso: "maschio",
        "Data di nascita": "9/27/1986",
        cellulare: 1111111111,
        email: "test@gmail.com",
        provincia: "milano",
        cap: 20064,
        comune: "gorgonzola",
        nazione: "italia",
      },
    });
  });

  test("sanitizes column names", async () => {
    const rows = await collect(
      createRowToRowWithColumnsStream({
        sanitizeColumnName: (columnName) =>
          columnName.toLowerCase().replace(/\W/g, "_"),
      }),
    );

    expect(rows[0]).toMatchObject({
      index: 2,
      columns: { nome: "jhon", data_di_nascita: "9/27/1986" },
    });
  });

  test("takes the header from the first row it gets, whatever its index", async () => {
    // row 1 holds only a styled empty cell, so dropEmptyRows drops it
    const bytes = buildWorkbook({
      sheets: [
        {
          name: "Data",
          data:
            row(1, `<c r="A1" s="0"/>`) +
            row(2, `<c r="A2" t="s"><v>0</v></c>`) +
            row(3, `<c r="A3"><v>5</v></c>`),
        },
      ],
      sharedStrings: ["name"],
    });

    const out: unknown[] = [];
    await pipeline(
      Readable.from(chunks(bytes)),
      createExcelParserStream({ matchSheet: /.*/, dropEmptyRows: true }),
      createRowToRowWithColumnsStream(),
      new Writable({
        objectMode: true,
        write(chunk: unknown, _encoding, callback) {
          out.push(chunk);
          callback();
        },
      }),
    );

    expect(out).toStrictEqual([{ index: 3, columns: { name: 5 } }]);
  });

  test("any column name is an own property, and extra values are dropped", async () => {
    const [result] = (await collectRows(
      [
        { index: 1, values: ["__proto__", "constructor", "a", "a"] },
        { index: 2, values: [1, 2, 3, 4, 5] },
      ],
      createRowToRowWithColumnsStream(),
    )) as { columns: Record<string, unknown> }[];

    expect(result?.columns).toStrictEqual(
      Object.fromEntries([
        ["__proto__", 1],
        ["constructor", 2],
        ["a", 4],
      ]),
    );
    expect(Object.keys(result?.columns ?? {})).toStrictEqual([
      "__proto__",
      "constructor",
      "a",
    ]);
    expect(Object.getPrototypeOf(result?.columns)).toBe(Object.prototype);
  });
});

describe("createRowToRowAsObjectStream", () => {
  test("emits values", async () => {
    const rows = await collect(createRowToRowAsObjectStream());

    expect(rows).toHaveLength(7);
    expect(rows.every(Array.isArray)).toBe(true);
    expect(rows[1]).toContain("jhon");
  });

  test("emits columns", async () => {
    const rows = await collect(
      createRowToRowWithColumnsStream({
        sanitizeColumnName: (columnName) =>
          columnName.toLowerCase().replace(/\W/g, "_"),
      }),
      createRowToRowAsObjectStream(),
    );

    expect(rows).toHaveLength(6);
    expect(rows[0]).toMatchObject({
      nome: "jhon",
      data_di_nascita: "9/27/1986",
    });
    expect(rows[0]).not.toHaveProperty("index");
  });
});

describe("createThrowIfEmptyStream", () => {
  test("fails when no rows pass", async () => {
    const skipAll = new Transform({
      objectMode: true,
      transform(_row: RowWithValues, _encoding, callback) {
        callback();
      },
    });

    await expect(
      collect(
        skipAll,
        createThrowIfEmptyStream({ message: "Can not believe it" }),
      ),
    ).rejects.toThrow("Can not believe it");
  });

  test("passes rows through", async () => {
    const rows = await collect(createThrowIfEmptyStream({ message: "empty" }));
    expect(rows).toHaveLength(7);
  });
});
