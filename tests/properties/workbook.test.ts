import * as hegel from "@hegeldev/hegel";
import type { TestCase } from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { isDeepStrictEqual } from "node:util";
import { describe, expect, test } from "vitest";
import type { RowWithValues } from "../../lib/index.js";
import { encodePart, zipParts } from "../support/xlsx.js";
import { privateTmpdir } from "./tmpdir.js";
import {
  drawParse,
  drawWorkbook,
  expectedError,
  expectedRows,
  expectedSpooled,
  parse,
  workbookParts,
  zipOptions,
  type ParseModel,
  type WorkbookModel,
} from "./workbook.js";

const leftovers = privateTmpdir();

function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) {
    return [items];
  }
  return items.flatMap((item, i) =>
    permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [
      item,
      ...rest,
    ]),
  );
}

/**
 * Whether `rows` are the sheets' rows, each sheet whole and in one piece, in
 * some order of the sheets: rows don't say which sheet they are from, and
 * spooled sheets come after the others.
 */
function isSheetsInSomeOrder(
  rows: RowWithValues[],
  sheets: RowWithValues[][],
): boolean {
  return permutations(sheets).some((order) =>
    isDeepStrictEqual(rows, order.flat()),
  );
}

function expectRows(
  rows: RowWithValues[],
  workbook: WorkbookModel,
  plan: ParseModel,
): void {
  const expected = plan.selected.map((i) => {
    const sheet = workbook.sheets[i];
    return sheet ? expectedRows(sheet, workbook, plan.options) : [];
  });
  if (!isSheetsInSomeOrder(rows, expected)) {
    expect(rows).toStrictEqual(expected.flat());
  }
}

async function checkRoundTrip(
  tc: TestCase,
  limits?: { maxSheets: number; maxRows: number },
): Promise<void> {
  const workbook = drawWorkbook(tc, limits);
  const parts = workbookParts(workbook);
  const plan = drawParse(tc, workbook, [...parts.keys()]);
  const zipped = zipParts(parts, zipOptions(plan));
  const bytes = Buffer.concat([zipped, plan.trailing]);

  const spooled: string[] = [];
  const { rows, error } = await parse(bytes, plan.options, {
    ...plan,
    internals: {
      spoolMemory: plan.spoolMemory,
      onSpool: (path) => spooled.push(path),
    },
  });

  const message = expectedError(workbook, plan);
  if (message === undefined) {
    expect(error).toBeUndefined();
    expectRows(rows, workbook, plan);
    expect(spooled).toStrictEqual(expectedSpooled(workbook, parts, plan));
  } else {
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(message);
  }

  expect(leftovers()).toStrictEqual([]);
}

// each case writes a sheet longer than the buffer: a tenth of the profile's
const LONG_SHEET_CASES: Record<string, number> = { nightly: 300, fuzz: 3000 };

describe("a workbook parses to the rows of its model", () => {
  test("any cells, sheets, part order, zip layout, options and chunk sizes", () =>
    hegel.testAsync((tc) => checkRoundTrip(tc)));

  // More rows than the parser's 16-row buffer, so a slow consumer closes the
  // backpressure gate in the middle of a sheet.
  test("sheets longer than the parser's buffer", () =>
    hegel.testAsync(
      (tc) => checkRoundTrip(tc, { maxSheets: 2, maxRows: 200 }),
      { testCases: LONG_SHEET_CASES[process.env.PROPERTY_TESTS ?? ""] ?? 30 },
    ));
});

describe("maxUncompressedBytes", () => {
  test("fails with a RangeError exactly when the parts inflate past it", () =>
    hegel.testAsync(async (tc) => {
      const workbook = { ...drawWorkbook(tc), dropSharedStrings: false };
      const parts = workbookParts(workbook);
      const plan = drawParse(tc, workbook, [...parts.keys()]);
      const bytes = zipParts(parts, zipOptions(plan));

      // every part counts, the ones the parser only reads past too
      let total = 0;
      for (const xml of parts.values()) {
        total += encodePart(xml, plan.zip.encoding).length;
      }
      const limit = tc.draw(
        gs.oneOf(
          gs.just(total),
          gs.just(total - 1),
          gs.integers({
            minValue: Math.max(0, total - 64),
            maxValue: total + 64,
          }),
          gs.integers({ minValue: 0, maxValue: total * 2 }),
        ),
        "limit",
      );

      const options = { ...plan.options, maxUncompressedBytes: limit };
      const { rows, error } = await parse(bytes, options, {
        ...plan,
        internals: { spoolMemory: plan.spoolMemory },
      });

      if (total > limit) {
        expect(error).toBeInstanceOf(RangeError);
        expect((error as Error).message).toContain(
          `more than ${limit} bytes, the maxUncompressedBytes limit`,
        );
      } else {
        expect(error).toBeUndefined();
        expectRows(rows, workbook, { ...plan, options });
      }
      expect(leftovers()).toStrictEqual([]);
    }));
});
