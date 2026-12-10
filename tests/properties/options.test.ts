import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { describe, expect, test } from "vitest";
import { createExcelParserStream, parseExcelRows } from "../../lib/index.js";
import { privateTmpdir } from "./tmpdir.js";
import { chunkSizes, parse } from "./workbook.js";

const leftovers = privateTmpdir();

/** Values of every type, for options of any type. */
const anyValues = gs.oneOf(
  gs.just(undefined),
  gs.just(null),
  gs.booleans(),
  gs.integers({ minValue: -10, maxValue: 10 }),
  gs.floats(),
  gs.just(Infinity),
  gs.just(-Infinity),
  gs.just(Number.MAX_SAFE_INTEGER + 2),
  gs.text({ maxSize: 50 }),
  gs.just(/x/),
  gs.just([]),
  gs.just({}),
  gs.just(() => undefined),
  gs.just(Symbol("option")),
  gs.just(10n),
);

const BOOLEAN_OPTIONS = [
  "alwaysAddSecondsToCustomTimeFormat",
  "dropEmptyRows",
  "dropEmptyCells",
] as const;

/** The option names an options object gets wrong, by what each must be. */
function wrongOptions(options: Record<string, unknown>): string[] {
  const wrong: string[] = [];
  if (!(options.matchSheet instanceof RegExp)) {
    wrong.push("matchSheet");
  }
  for (const name of BOOLEAN_OPTIONS) {
    const value = options[name];
    if (value !== undefined && typeof value !== "boolean") {
      wrong.push(name);
    }
  }
  const max = options.maxUncompressedBytes;
  if (
    max !== undefined &&
    !(
      typeof max === "number" &&
      max >= 0 &&
      (Number.isSafeInteger(max) || max === Infinity)
    )
  ) {
    wrong.push("maxUncompressedBytes");
  }
  return wrong;
}

/** Options: each one left out, of its own type, or of any type. */
const optionObjects = gs.composite((tc) => {
  const options: Record<string, unknown> = {};
  const draw = (name: string, valid: gs.PrintableGenerator<unknown>) => {
    const how = tc.draw(gs.sampledFrom(["absent", "valid", "any"] as const));
    if (how !== "absent") {
      options[name] = tc.draw(how === "valid" ? valid : anyValues, name);
    }
  };
  draw("matchSheet", gs.just(/.*/));
  for (const name of BOOLEAN_OPTIONS) {
    draw(name, gs.booleans());
  }
  draw(
    "maxUncompressedBytes",
    gs.oneOf(
      gs.integers({ minValue: 0, maxValue: 2 ** 40 }),
      gs.just(Infinity),
    ),
  );
  return options;
});

describe("options", () => {
  test("a wrong option throws a TypeError at once, naming it", () => {
    hegel.test((tc) => {
      const options: unknown = tc.draw(
        gs.oneOf(optionObjects, anyValues),
        "options",
      );
      const wrong =
        typeof options === "object" && options !== null
          ? wrongOptions(options as Record<string, unknown>)
          : ["The options"];

      let thrown: unknown;
      try {
        createExcelParserStream(options as never).destroy();
      } catch (error) {
        thrown = error;
      }

      if (wrong.length === 0) {
        expect(thrown).toBeUndefined();
      } else {
        expect(thrown).toBeInstanceOf(TypeError);
        const message = (thrown as Error).message;
        expect(
          wrong.some((name) => message.startsWith(`${name} must be`)),
        ).toBe(true);
      }
    });
  });

  test("parseExcelRows checks them before it opens the file", () =>
    hegel.testAsync(async (tc) => {
      const options = tc.draw(optionObjects, "options");
      const wrong = wrongOptions(options);

      const parsing = parseExcelRows({
        ...options,
        // a file that isn't there: opening it fails
        file: "/nonexistent/excel-row-stream/missing.xlsx",
        onRow: () => undefined,
      } as never);

      if (wrong.length === 0) {
        await expect(parsing).rejects.toMatchObject({ code: "ENOENT" });
      } else {
        await expect(parsing).rejects.toBeInstanceOf(TypeError);
      }
    }));
});

const ZIP_STARTS = [
  [0x50, 0x4b, 0x03, 0x04],
  [0x50, 0x4b, 0x05, 0x06],
  [0x50, 0x4b, 0x07, 0x08],
];
const OLE2 = [0xd0, 0xcf, 0x11, 0xe0];

describe("a file that isn't a zip", () => {
  test("fails with an Error that says so, by its first bytes", () =>
    hegel.testAsync(async (tc) => {
      const bytes = Buffer.from(
        tc.draw(
          gs.oneOf(
            gs.binary({ maxSize: 64 }),
            // a start that a zip or an OLE2 file has, and then anything
            gs
              .tuples(
                gs.sampledFrom([...ZIP_STARTS, OLE2]),
                gs.integers({ minValue: 0, maxValue: 4 }),
                gs.binary({ maxSize: 32 }),
              )
              .map(
                ([start, length, rest]) =>
                  new Uint8Array([...start.slice(0, length), ...rest]),
              ),
          ),
          "bytes",
        ),
      );

      const { rows, error } = await parse(
        bytes,
        { matchSheet: /.*/ },
        { chunkSizes: tc.draw(chunkSizes, "chunk sizes"), deadline: 5_000 },
      );

      expect(rows).toStrictEqual([]);
      expect(error).toBeInstanceOf(Error);
      const message = (error as Error).message;

      const head = [...bytes.subarray(0, 4)];
      const startsLike = (start: number[]) =>
        head.every((byte, i) => byte === start[i]);
      if (head.length === 4 && startsLike(OLE2)) {
        expect(message).toContain("OLE2 compound file");
      } else if (head.length > 0 && ![...ZIP_STARTS, OLE2].some(startsLike)) {
        const hex = head.map((byte) => byte.toString(16).padStart(2, "0"));
        expect(message).toBe(
          `The file isn't a zip, so it isn't an xlsx file: it starts with the bytes ${hex.join(" ")}`,
        );
      }
      expect(leftovers()).toStrictEqual([]);
    }));
});
