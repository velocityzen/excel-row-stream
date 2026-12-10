import { describe, expect, test } from "vitest";
import {
  buildWorkbook,
  parseBytes,
  row,
  sheetsFirst,
  values,
} from "./support/xlsx.js";

const items = [
  `<si><t>plain</t></si>`,
  `<si><r><t>Hello </t></r><r><rPr><b/></rPr><t>World</t></r></si>`,
  `<si><t>漢字</t><rPh sb="0" eb="2"><t>かんじ</t></rPh><phoneticPr fontId="1"/></si>`,
  `<si/>`,
  `<si><r><t xml:space="preserve"> a </t></r><r><t>b</t></r><rPh sb="0" eb="1"><t>x</t></rPh><r><t>c</t></r></si>`,
  `<si><t>line_x000D__x000A_break _x005F_x0041_</t></si>`,
  `<si><t>&lt;&amp;&gt; &#x41;</t></si>`,
  // an escape can't span runs
  `<si><r><t>_</t></r><r><t>x0041_ _x0042_</t></r></si>`,
];

const expected = [
  "plain",
  "Hello World",
  "漢字",
  "",
  " a bc",
  "line\r\nbreak _x0041_",
  "<&> A",
  "_x0041_ B",
];

describe("shared strings", () => {
  test.each(Array.from(expected.keys()))(
    "every kind of string item, starting at item %i",
    async (start) => {
      // rotate the items, so each kind is tested first and after another
      const rotated = [...items.slice(start), ...items.slice(0, start)];
      const wanted = [...expected.slice(start), ...expected.slice(0, start)];
      const cells = rotated
        .map(
          (_, i) =>
            `<c r="${String.fromCharCode(65 + i)}1" t="s"><v>${i}</v></c>`,
        )
        .join("");

      const bytes = buildWorkbook({
        sheets: [{ name: "Data", data: row(1, cells) }],
        sharedStrings: rotated.join(""),
      });

      expect(values(await parseBytes(bytes))).toStrictEqual([wanted]);
    },
  );

  test("are the same whether the sheet comes before or after them", async () => {
    const bytes = buildWorkbook({
      sheets: [
        {
          name: "Data",
          data: row(
            1,
            `<c r="A1" t="s"><v>1</v></c><c r="B1" t="s"><v>0</v></c>`,
          ),
        },
      ],
      sharedStrings: items.slice(0, 2).join(""),
      order: sheetsFirst,
    });

    expect(values(await parseBytes(bytes))).toStrictEqual([
      ["Hello World", "plain"],
    ]);
  });
});

describe("inline strings", () => {
  test("join rich runs and skip phonetic guides", async () => {
    const bytes = buildWorkbook({
      sheets: [
        {
          name: "Data",
          data: row(
            1,
            [
              `<c r="A1" t="inlineStr"><is><r><t>ab</t></r><r><rPr><i/></rPr><t>cd</t></r></is></c>`,
              `<c r="B1" t="inlineStr"><is><t>漢字</t><rPh sb="0" eb="2"><t>かんじ</t></rPh></is></c>`,
              `<c r="C1" t="inlineStr"><is><t>tab_x0009_</t></is></c>`,
              `<c r="D1" t="inlineStr"><is/></c>`,
              `<c r="E1" t="inlineStr"/>`,
              `<c r="F1" t="inlineStr"><is><r><t>_</t></r><r><t>x0041_</t></r></is></c>`,
            ].join(""),
          ),
        },
      ],
    });

    expect(values(await parseBytes(bytes))).toStrictEqual([
      ["abcd", "漢字", "tab\t", "", null, "_x0041_"],
    ]);
  });
});
