import { format, getFormatFromId } from "numfmt";
import { describe, expect, test } from "vitest";

import { compileDateFormat, LAST_DATE } from "../lib/dates.js";
import { createNumberFormatter, formatNumber } from "../lib/format.js";

const OPTIONS = {
  nbsp: false,
  dateSpanLarge: false,
  dateErrorThrows: true,
  throws: true,
};

function numfmt(code: string, value: number): string {
  return format(code, value, OPTIONS);
}

function compile(code: string) {
  return compileDateFormat(code, numfmt);
}

// values where numfmt's arithmetic has a rule: midnight, the 1900-02-29
// Excel counts, times that round to the next second, minute or day, noon,
// and the last day
const EDGES = [
  0,
  -0,
  1e-320,
  0.4,
  0.5,
  1,
  31,
  32,
  59,
  60,
  61,
  0.9999999,
  0.999994,
  0.999995,
  45000.5,
  45000.4999942,
  45000.4999943,
  45000.000011574,
  45000.00001157407,
  // half a second, which numfmt rounds up
  1 / 172_800,
  45000 + 3 / 172_800,
  45000 + 119 / 172_800,
  44999.99999999,
  2_958_464.99999,
  LAST_DATE - 1e-9,
];

describe("compileDateFormat", () => {
  test.each([
    // Excel's built-in date and time formats
    ...[14, 15, 16, 17, 18, 19, 20, 21, 22, 45].map((id) =>
      getFormatFromId(id),
    ),
    // as Excel, LibreOffice and others save them, from the corpus
    "[$-409]mmmm\\ d\\,\\ yyyy;@",
    "[$-409]dddd\\,\\ mmmm\\ dd\\,\\ yyyy",
    "[$-409]d\\-mmm;@",
    "[$-409]h:mm:ss\\ AM/PM",
    "[$-010409]dd-mmm-yyyy",
    "mm/dd/yy;@",
    "yyyy\\-mm\\-dd\\Thh:mm",
    "yyyy\\-m\\-d\\ hh:mm:ss",
    'h"时"mm"分"ss"秒";@',
    "DD.MM.YYYY",
    "dd/\\ mmm",
    "ddd, mmm d",
    "mmmmm",
    // other words for other locales
    "[$-407]dddd, d. mmmm yyyy",
    "[$-40C]d mmmm yyyy",
    "[$-411]yyyy/m/d AM/PM h:mm",
    // literals that numfmt writes as they are, or as a space
    '(yyyy) +-$ "at" _) *- [Red]h:mm A/P',
  ])("compiles %j, as numfmt formats it", (code) => {
    const compiled = compile(code);
    expect(compiled).toBeDefined();
    for (const value of EDGES) {
      expect(compiled?.(value), String(value)).toBe(numfmt(code, value));
    }
  });

  test.each([
    // numbers, General and text
    "0.00",
    "General",
    "@",
    "yyyy 0",
    // elapsed time and fractions of a second
    "[h]:mm:ss",
    "mm:ss.0",
    "dd-mmm-yyyy hh:mm:ss.000",
    // the system's date and time, currencies, number systems, calendars
    "[$-F800]dddd\\,\\ mmmm\\ dd\\,\\ yyyy",
    "[$-F400]h:mm:ss\\ AM/PM",
    "[$$-409]yyyy",
    "[$-2000409]yyyy",
    "[$-60409]yyyy",
    "[$-en-US]yyyy",
    "[$-409][$-409]yyyy",
    "B2yyyy",
    // eras, Buddhist years and sections
    "e",
    "bbbb",
    "ggg yyyy",
    "yyyy;mm",
    "yyyy;@;@",
    "[<1]h:mm;yyyy",
    // no date at all, or no code numfmt reads
    '"date"',
    "",
    "yyyy[",
  ])("leaves %j to numfmt", (code) => {
    expect(compile(code)).toBeUndefined();
  });

  test("gives nothing for a value Excel shows as ####", () => {
    const compiled = compile("m/d/yyyy h:mm");
    expect(
      [-1, -1e-9, LAST_DATE, LAST_DATE + 1, Infinity, -Infinity, NaN].map(
        (value) => compiled?.(value),
      ),
    ).toStrictEqual(Array<undefined>(7).fill(undefined));
    expect(compiled?.(LAST_DATE - 1)).toBe("12/30/9999 0:00");
  });

  test("is not used when numfmt fails", () => {
    const fails = () => {
      throw new Error("numfmt failed");
    };
    // reading the words, or formatting the code
    expect(compileDateFormat("yyyy", fails)).toBeUndefined();
    expect(
      compileDateFormat("yyyy", (code, value) =>
        code === "yyyy" ? fails() : numfmt(code, value),
      ),
    ).toBeUndefined();
  });

  test("is not used when it gives what numfmt doesn't", () => {
    // a numfmt whose calendar is a day off, as a new version might be
    const reference = (code: string, value: number) =>
      numfmt(code, code === "d mmm yyyy" ? value + 1 : value);
    expect(compileDateFormat("d mmm yyyy", reference)).toBeUndefined();
    expect(compileDateFormat("yyyy-mm-dd", reference)).toBeDefined();
  });
});

describe("createNumberFormatter with date formats", () => {
  const codes = new Map([
    [164, "yyyy-mm-dd hh:mm:ss"],
    [165, "[h]:mm"],
    [166, "h:mm"],
  ]);
  const ids = [14, 22, 164, 165, 166];
  const texts = [
    "0",
    "1",
    "60",
    "45000.75",
    "45000.999999",
    "-1",
    "2958465",
    "2958465.5",
    "1e999",
    "abc",
    "",
  ];

  test.each([false, true])(
    "gives what formatNumber gives, date1904 %s",
    (date1904) => {
      const format = createNumberFormatter(codes, date1904);
      for (const id of ids) {
        for (const text of [...texts, ...texts]) {
          expect(format(text, id), `${id} ${text}`).toStrictEqual(
            formatNumber(text, id, codes, date1904),
          );
        }
      }
    },
  );

  test("compiles more codes than it keeps", () => {
    const many = new Map(
      Array.from({ length: 300 }, (_, i) => [164 + i, `yyyy "${i}"`]),
    );
    // a sheet compiles 64 formats at most: 50 a sheet
    const ids = [...many.keys(), ...many.keys()];
    for (let start = 0; start < ids.length; start += 50) {
      const format = createNumberFormatter(many, false);
      for (const id of ids.slice(start, start + 50)) {
        expect(format("45000", id)).toBe(
          formatNumber("45000", id, many, false),
        );
      }
    }
  });

  test("moves dates, but not times, in the 1904 date system", () => {
    const format = createNumberFormatter(codes, true);
    expect(format("0", 14)).toBe("1/1/1904");
    expect(format("0.75", 166)).toBe("18:00");
    // a 1904 date past 9999 keeps its number
    expect(format(String(LAST_DATE - 1000), 14)).toBe(LAST_DATE - 1000);
  });
});
