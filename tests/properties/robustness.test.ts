import * as hegel from "@hegeldev/hegel";
import type { TestCase } from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import type { RowWithValues } from "../../lib/index.js";
import { MAX_COLUMNS, MAX_ROWS } from "../../lib/reference.js";
import { fixture, zipParts } from "../support/xlsx.js";
import { privateTmpdir } from "./tmpdir.js";
import {
  chunkSizes,
  drawParse,
  drawWorkbook,
  parse,
  workbookParts,
  zipOptions,
} from "./workbook.js";
import { anyInput } from "./xml.js";

const leftovers = privateTmpdir();

/** The real files, but big.xlsx, which makes each case take seconds. */
const FIXTURES = [
  "add_seconds.xlsx",
  "date1904.xlsx",
  "empty_cell_order.xlsx",
  "file_with_2_sheets.xlsx",
  "import.xlsx",
  "issue_44_empty_0.xlsx",
  "nonumfmt.xlsx",
  "notanxlsx",
  "predefined_formats.xlsx",
  "richtext.xlsx",
  "uppercase_sheet_name.xlsx",
].map((name) => ({ name, bytes: readFileSync(fixture(name)) }));

/** XML that breaks a rule of the format, or of XML. */
const SNIPPETS = [
  // cell and row references
  '<c r="ZZZZZZ1"><v>1</v></c>',
  '<c r="XFE1"><v>1</v></c>',
  '<c r="A0"><v>1</v></c>',
  '<c r="A99999999"><v>1</v></c>',
  '<c r="$A$1"><v>1</v></c>',
  '<c r="1A"><v>1</v></c>',
  '<c r=""><v>1</v></c>',
  '<row r="0"><c><v>1</v></c></row>',
  '<row r="-1"/>',
  '<row r="1e3"/>',
  '<row r="1048577"/>',
  '<row r="99999999999999999999"/>',
  // styles, types and values
  '<c s="99999999999"><v>1</v></c>',
  '<c s="-1"><v>1</v></c>',
  '<c s="x"><v>1</v></c>',
  '<c t="s"><v>99999</v></c>',
  '<c t="s"><v>-1</v></c>',
  '<c t="s"><v>1.5</v></c>',
  '<c t="s"><v>constructor</v></c>',
  '<c t="zzz"><v>1</v></c>',
  "<c><v>1e999</v></c>",
  "<c><v>NaN</v></c>",
  "<c><v>0x10</v></c>",
  '<c t="b"><v>2</v></c>',
  '<c t="inlineStr"><v>1</v></c>',
  '<c t="inlineStr"><is><is><t>x</t></is></is></c>',
  "<c><v>1</v><v>2</v></c>",
  // workbook, rels and styles
  '<numFmt numFmtId="164" formatCode="[[[["/>',
  '<numFmt numFmtId="164" formatCode="0;0;0;0;0"/>',
  '<numFmt numFmtId="x" formatCode="0"/>',
  '<xf numFmtId="999999"/>',
  '<xf numFmtId="-5"/>',
  '<sheet name="x" r:id="rId999"/>',
  '<sheet name="__proto__" r:id="rId1"/>',
  '<Relationship Id="rId1" Type="x/worksheet" Target="../../../outside.xml"/>',
  '<Relationship Id="rId1" Type="x/worksheet" Target="%zz"/>',
  '<workbookPr date1904="maybe"/>',
  // XML
  "&bogus;",
  "&#xFFFFFFFF;",
  "&#0;",
  "&#xD800;",
  "<![CDATA[<c><v>1</v></c>]]>",
  "<!-- <row> -->",
  "<?pi x?>",
  '<!DOCTYPE x [<!ENTITY a "b">]>&a;',
  "</sheetData>",
  "</row>",
  "</c>",
  "<si>",
  "</si>",
  "<rPh>",
  "<t>",
  "<is>",
  "<",
  ">",
  '"',
  "&",
  "\u0000",
  "￾",
  "<a>".repeat(5000),
  `<c t="inlineStr"><is><t>${"x".repeat(200_000)}</t></is></c>`,
];

type XmlMutation =
  | { kind: "insert"; part: string; at: number; text: string }
  | { kind: "delete"; part: string; at: number; length: number }
  | { kind: "copy"; part: string; at: number; from: number; length: number }
  | { kind: "replace part"; part: string; with: string }
  | { kind: "drop part"; part: string };

/** Text to insert: rule breakers, any text, XML-like text, or several. */
const insertions = gs.oneOf(
  gs.sampledFrom(SNIPPETS),
  gs.text(),
  anyInput,
  gs
    .arrays(gs.sampledFrom(SNIPPETS), { minSize: 2, maxSize: 6 })
    .map((snippets) => snippets.join("")),
);

type ByteMutation =
  | { kind: "truncate"; at: number }
  | { kind: "overwrite"; at: number; bytes: Uint8Array }
  | { kind: "insert"; at: number; bytes: Uint8Array }
  | { kind: "delete"; at: number; length: number }
  | { kind: "append"; bytes: Uint8Array };

function drawXmlMutation(
  tc: TestCase,
  parts: Map<string, string>,
): XmlMutation {
  const part = tc.draw(gs.sampledFrom([...parts.keys()]), "part");
  const length = parts.get(part)?.length ?? 0;
  const at = tc.draw(gs.integers({ minValue: 0, maxValue: length }), "at");

  const lengths = gs.oneOf(
    gs.integers({ minValue: 1, maxValue: 64 }),
    gs.integers({ minValue: 1, maxValue: 4096 }),
  );

  switch (
    tc.draw(
      gs.sampledFrom([
        "insert",
        "delete",
        "copy",
        "replace part",
        "drop part",
      ] as const),
    )
  ) {
    case "insert":
      return { kind: "insert", part, at, text: tc.draw(insertions) };
    case "delete":
      return { kind: "delete", part, at, length: tc.draw(lengths) };
    case "copy":
      // a piece of the part elsewhere in it: repeated rows, tags in tags
      return {
        kind: "copy",
        part,
        at,
        from: tc.draw(gs.integers({ minValue: 0, maxValue: length })),
        length: tc.draw(lengths),
      };
    case "replace part":
      return {
        kind: "replace part",
        part,
        with: tc.draw(gs.sampledFrom([...parts.keys()])),
      };
    case "drop part":
      return { kind: "drop part", part };
  }
}

function applyXml(parts: Map<string, string>, mutation: XmlMutation): void {
  const xml = parts.get(mutation.part) ?? "";
  switch (mutation.kind) {
    case "insert":
      parts.set(
        mutation.part,
        xml.slice(0, mutation.at) + mutation.text + xml.slice(mutation.at),
      );
      return;
    case "delete":
      parts.set(
        mutation.part,
        xml.slice(0, mutation.at) + xml.slice(mutation.at + mutation.length),
      );
      return;
    case "copy":
      parts.set(
        mutation.part,
        xml.slice(0, mutation.at) +
          xml.slice(mutation.from, mutation.from + mutation.length) +
          xml.slice(mutation.at),
      );
      return;
    case "replace part":
      parts.set(mutation.part, parts.get(mutation.with) ?? "");
      return;
    case "drop part":
      parts.delete(mutation.part);
      return;
  }
}

function drawByteMutation(tc: TestCase, size: number): ByteMutation {
  const at = tc.draw(gs.integers({ minValue: 0, maxValue: size }), "at");
  const bytes = () => tc.draw(gs.binary({ minSize: 1, maxSize: 64 }), "bytes");

  switch (
    tc.draw(
      gs.sampledFrom([
        "truncate",
        "overwrite",
        "insert",
        "delete",
        "append",
      ] as const),
    )
  ) {
    case "truncate":
      return { kind: "truncate", at };
    case "overwrite":
      return { kind: "overwrite", at, bytes: bytes() };
    case "insert":
      return { kind: "insert", at, bytes: bytes() };
    case "delete":
      return {
        kind: "delete",
        at,
        length: tc.draw(
          gs.oneOf(
            gs.integers({ minValue: 1, maxValue: 64 }),
            gs.integers({ minValue: 1, maxValue: 4096 }),
          ),
        ),
      };
    case "append":
      return { kind: "append", bytes: bytes() };
  }
}

function applyBytes(input: Uint8Array, mutation: ByteMutation): Uint8Array {
  const before = input.subarray(0, "at" in mutation ? mutation.at : 0);
  switch (mutation.kind) {
    case "truncate":
      return before;
    case "overwrite": {
      const out = Uint8Array.from(input);
      out.set(
        mutation.bytes.subarray(0, out.length - mutation.at),
        mutation.at,
      );
      return out;
    }
    case "insert":
      return Buffer.concat([
        before,
        mutation.bytes,
        input.subarray(mutation.at),
      ]);
    case "delete":
      return Buffer.concat([
        before,
        input.subarray(mutation.at + mutation.length),
      ]);
    case "append":
      return Buffer.concat([input, mutation.bytes]);
  }
}

function checkRow(row: RowWithValues): void {
  if (
    !Number.isInteger(row.index) ||
    row.index < 1 ||
    row.index > MAX_ROWS ||
    row.values.length > MAX_COLUMNS ||
    !row.values.every(
      (value) =>
        value === null ||
        typeof value === "string" ||
        typeof value === "number" ||
        typeof value === "boolean",
    )
  ) {
    throw new Error(`malformed row ${JSON.stringify(row).slice(0, 200)}`);
  }
}

/**
 * Parses the input, and checks it settles with well-formed rows or an Error,
 * and leaves nothing behind in TMPDIR. A hang fails the property.
 */
async function checkSettles(tc: TestCase, bytes: Uint8Array): Promise<void> {
  const { rows, error } = await parse(
    bytes,
    {
      matchSheet: /.*/,
      dropEmptyRows: tc.draw(gs.booleans(), "dropEmptyRows"),
      dropEmptyCells: tc.draw(gs.booleans(), "dropEmptyCells"),
    },
    {
      chunkSizes: tc.draw(chunkSizes, "chunk sizes"),
      slow: tc.draw(gs.booleans(), "slow consumer"),
      deadline: 5_000,
      internals: {
        spoolMemory: tc.draw(
          gs.oneOf(gs.just(undefined), gs.just(0)),
          "spool memory",
        ),
      },
    },
  );

  rows.forEach(checkRow);
  if (error !== undefined) {
    expect(error).toBeInstanceOf(Error);
  }
  expect(leftovers()).toStrictEqual([]);
}

describe("any input settles with rows or an Error", () => {
  test("generated workbooks with broken XML, missing parts and broken bytes", () =>
    hegel.testAsync(async (tc) => {
      const workbook = drawWorkbook(tc);
      const parts = workbookParts(workbook);
      const plan = drawParse(tc, workbook, [...parts.keys()]);

      const xmlMutations = tc.draw(gs.integers({ minValue: 0, maxValue: 6 }));
      for (let i = 0; i < xmlMutations; i++) {
        applyXml(parts, drawXmlMutation(tc, parts));
      }

      const zipped = zipParts(parts, {
        ...zipOptions(plan),
        order: (paths) => [
          ...plan.zip.order.filter((path) => paths.includes(path)),
          ...paths.filter((path) => !plan.zip.order.includes(path)),
        ],
      });

      let bytes = zipped;
      const byteMutations = tc.draw(gs.integers({ minValue: 0, maxValue: 4 }));
      for (let i = 0; i < byteMutations; i++) {
        bytes = applyBytes(bytes, drawByteMutation(tc, bytes.length));
      }

      await checkSettles(tc, bytes);
    }));

  test("the fixtures with broken bytes", () =>
    hegel.testAsync(async (tc) => {
      const { bytes: original } = tc.draw(
        gs.sampledFrom(FIXTURES).printWith((file, p) => {
          p.text(file.name);
        }),
        "fixture",
      );

      let bytes: Uint8Array = original;
      const mutations = tc.draw(gs.integers({ minValue: 1, maxValue: 6 }));
      for (let i = 0; i < mutations; i++) {
        bytes = applyBytes(bytes, drawByteMutation(tc, bytes.length));
      }

      await checkSettles(tc, bytes);
    }));
});
