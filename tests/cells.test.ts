import { describe, expect, test } from "vitest";
import {
  buildParts,
  buildWorkbook,
  parseBytes,
  row,
  sheetsFirst,
  styles,
  PART_ENCODINGS,
  values,
  zipParts,
} from "./support/xlsx.js";

function sheet(data: string) {
  return { sheets: [{ name: "Data", data }] };
}

describe("cell values", () => {
  test("every cell type", async () => {
    const bytes = buildWorkbook({
      ...sheet(
        row(
          1,
          [
            `<c r="A1"><v>1.5</v></c>`,
            `<c r="B1" t="n"><v>-2</v></c>`,
            `<c r="C1" t="b"><v>1</v></c>`,
            `<c r="D1" t="b"><v>0</v></c>`,
            `<c r="E1" t="e"><v>#DIV/0!</v></c>`,
            `<c r="F1" t="d"><v>2023-05-01T00:00:00</v></c>`,
            `<c r="G1" t="s"><v>0</v></c>`,
            `<c r="H1" t="str"><f>A1&amp;"x"</f><v>1.5x</v></c>`,
            `<c r="I1" t="inlineStr"><is><t>inline</t></is></c>`,
            `<c r="J1" t="b"><f>TRUE()</f><v>1</v></c>`,
            `<c r="K1"><f>1/0</f><v>12</v></c>`,
          ].join(""),
        ),
      ),
      sharedStrings: ["shared"],
    });

    expect(values(await parseBytes(bytes))).toStrictEqual([
      [
        1.5,
        -2,
        true,
        false,
        "#DIV/0!",
        "2023-05-01T00:00:00",
        "shared",
        "1.5x",
        "inline",
        true,
        12,
      ],
    ]);
  });

  test("cells with no value are null", async () => {
    const bytes = buildWorkbook({
      ...sheet(
        row(
          1,
          `<c r="A1" s="0"/><c r="B1" t="s"/><c r="C1" t="str"/><c r="D1" t="b"/><c r="E1"><v></v></c><c r="F1"><v>2</v></c>`,
        ),
      ),
      sharedStrings: [],
    });

    expect(values(await parseBytes(bytes))).toStrictEqual([
      [null, null, null, null, null, 2],
    ]);
  });

  test("a shared string with no shared strings part fails, naming the cell", async () => {
    const bytes = buildWorkbook({
      ...sheet(
        row(1, `<c r="A1"><v>1</v></c>`) +
          row(2, `<c r="A2"><v>2</v></c><c r="AB2" t="s"><v>0</v></c>`),
      ),
    });

    await expect(parseBytes(bytes)).rejects.toThrow(
      "Cell AB2 is a shared string, but the workbook has no shared strings part",
    );
  });

  test("so does one whose part the rels name, but the zip doesn't hold", async () => {
    const parts = buildParts({
      ...sheet(row(1, `<c t="s"><v>0</v></c>`)),
      sharedStrings: ["lost"],
    });
    parts.delete("xl/sharedStrings.xml");

    await expect(parseBytes(zipParts(parts))).rejects.toThrow(
      "Cell A1 is a shared string, but the workbook has no shared strings part",
    );
  });

  test("a workbook with no shared strings part reads its other cells", async () => {
    const bytes = buildWorkbook(
      sheet(row(1, `<c r="A1"><v>1</v></c><c r="B1" t="s"/>`)),
    );

    expect(values(await parseBytes(bytes))).toStrictEqual([[1, null]]);
  });

  test.each(PART_ENCODINGS)(
    "reads a workbook whose parts are %s",
    async (encoding) => {
      const parts = buildParts({
        ...sheet(
          row(
            1,
            `<c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><t>ü😀</t></is></c><c r="C1"><v>1.5</v></c>`,
          ),
        ),
        sharedStrings: ["é€"],
      });
      const bytes = zipParts(parts, { encoding: () => encoding });

      expect(values(await parseBytes(bytes, {}, 3))).toStrictEqual([
        ["é€", "ü😀", 1.5],
      ]);
    },
  );

  test("a shared string index past the end is an empty string", async () => {
    const bytes = buildWorkbook({
      ...sheet(row(1, `<c r="A1" t="s"><v>7</v></c>`)),
      sharedStrings: ["only"],
    });

    expect(values(await parseBytes(bytes))).toStrictEqual([[""]]);
  });

  test("number formats come from cellXfs, and s=0 is a style too", async () => {
    const bytes = buildWorkbook({
      ...sheet(
        row(
          1,
          `<c r="A1" s="0"><v>20064</v></c><c r="B1" s="1"><v>20064</v></c><c r="C1" s="2"><v>0.5</v></c><c r="D1"><v>20064</v></c>`,
        ),
      ),
      styles: styles({
        numFmts: { 164: "dd/mm/yyyy" },
        cellXfs: [14, 164, 9],
      }),
    });

    expect(values(await parseBytes(bytes))).toStrictEqual([
      ["12/6/1954", "06/12/1954", "50%", "12/6/1954"],
    ]);
  });

  test("a number format in a differential format doesn't apply to cells", async () => {
    // styles() adds <dxf><numFmt numFmtId="0" formatCode="0.000"/></dxf>
    const bytes = buildWorkbook({
      ...sheet(row(1, `<c r="A1"><v>1.5</v></c>`)),
      styles: styles({ cellXfs: [0] }),
    });

    expect(values(await parseBytes(bytes))).toStrictEqual([[1.5]]);
  });

  test("date1904 accepts 1 and true", async () => {
    for (const date1904 of [false, true, "true", "0"]) {
      const bytes = buildWorkbook({
        ...sheet(row(1, `<c r="A1" s="1"><v>0</v></c>`)),
        styles: styles({ cellXfs: [0, 14] }),
        date1904,
      });

      const expected =
        date1904 === true || date1904 === "true" ? "1/1/1904" : "1/0/1900";
      expect(values(await parseBytes(bytes))).toStrictEqual([[expected]]);
    }
  });

  test("a workbook without styles.xml", async () => {
    const bytes = buildWorkbook({
      ...sheet(row(1, `<c r="A1" s="3"><v>1</v></c><c r="B1"><v>2</v></c>`)),
      styles: null,
    });

    expect(values(await parseBytes(bytes))).toStrictEqual([[1, 2]]);
  });

  test("a workbook without styles.xml, with its sheets first", async () => {
    const bytes = buildWorkbook({
      ...sheet(row(1, `<c r="A1"><v>1</v></c>`)),
      styles: null,
      order: sheetsFirst,
    });

    expect(values(await parseBytes(bytes))).toStrictEqual([[1]]);
  });

  test("a style index past the end of cellXfs is General", async () => {
    const bytes = buildWorkbook({
      ...sheet(row(1, `<c r="A1" s="99"><v>1</v></c>`)),
      styles: styles({ cellXfs: [0] }),
    });

    expect(values(await parseBytes(bytes))).toStrictEqual([[1]]);
  });

  test("a numeric cell that isn't a number is returned as text", async () => {
    const bytes = buildWorkbook(
      sheet(row(1, `<c r="A1"><v>12abc</v></c><c r="B1"><v>1E3</v></c>`)),
    );

    expect(values(await parseBytes(bytes))).toStrictEqual([["12abc", 1000]]);
  });

  test("cells without r follow the previous cell", async () => {
    const bytes = buildWorkbook(
      sheet(
        `<row><c><v>1</v></c><c><v>2</v></c><c r="E1"><v>5</v></c><c><v>6</v></c></row>`,
      ),
    );

    expect(await parseBytes(bytes)).toStrictEqual([
      { index: 1, values: [1, 2, null, null, 5, 6] },
    ]);
  });

  test("lowercase references", async () => {
    const bytes = buildWorkbook(sheet(row(1, `<c r="c1"><v>3</v></c>`)));
    expect(values(await parseBytes(bytes))).toStrictEqual([[null, null, 3]]);
  });

  test("namespace-prefixed tags", async () => {
    const bytes = buildWorkbook({
      sheets: [
        {
          name: "Data",
          data: row(
            1,
            `<c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><t>b</t></is></c>`,
          ),
        },
      ],
      sharedStrings: ["a"],
      prefix: "x:",
    });

    expect(values(await parseBytes(bytes))).toStrictEqual([["a", "b"]]);
  });

  test("dropEmptyCells drops only the empty cells at the end", async () => {
    const bytes = buildWorkbook(
      sheet(row(1, `<c r="B1"><v>2</v></c><c r="D1" s="0"/><c r="E1"/>`)),
    );

    expect(
      values(await parseBytes(bytes, { dropEmptyCells: true })),
    ).toStrictEqual([[null, 2]]);
    expect(values(await parseBytes(bytes))).toStrictEqual([
      [null, 2, null, null, null],
    ]);
  });
});

describe("row numbers", () => {
  test("come from the sheet, so rows Excel didn't store leave gaps", async () => {
    const bytes = buildWorkbook(
      sheet(
        row(1, `<c r="A1"><v>1</v></c>`) +
          row(5, `<c r="A5"><v>5</v></c>`) +
          row(6, `<c r="A6" s="0"/>`) +
          `<row><c><v>7</v></c></row>`,
      ),
    );

    expect(await parseBytes(bytes)).toStrictEqual([
      { index: 1, values: [1] },
      { index: 5, values: [5] },
      { index: 6, values: [null] },
      { index: 7, values: [7] },
    ]);

    expect(await parseBytes(bytes, { dropEmptyRows: true })).toStrictEqual([
      { index: 1, values: [1] },
      { index: 5, values: [5] },
      { index: 7, values: [7] },
    ]);
  });

  test("rows without cells are empty rows", async () => {
    const bytes = buildWorkbook(sheet(`<row r="1"/><row r="2"></row>`));

    expect(await parseBytes(bytes)).toStrictEqual([
      { index: 1, values: [] },
      { index: 2, values: [] },
    ]);
    expect(await parseBytes(bytes, { dropEmptyRows: true })).toStrictEqual([]);
  });
});
