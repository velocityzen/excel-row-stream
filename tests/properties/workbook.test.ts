import * as hegel from "@hegeldev/hegel";
import type { TestCase } from "@hegeldev/hegel";
import { isDeepStrictEqual } from "node:util";
import { describe, expect, test } from "vitest";
import type { RowWithValues } from "../../lib/index.js";
import { zipParts } from "../support/xlsx.js";
import { privateTmpdir } from "./tmpdir.js";
import {
  drawParse,
  drawWorkbook,
  expectedRows,
  parse,
  workbookParts,
  zipOptions,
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
 * sheets parsed from temporary files come after the others.
 */
function isSheetsInSomeOrder(
  rows: RowWithValues[],
  sheets: RowWithValues[][],
): boolean {
  return permutations(sheets).some((order) =>
    isDeepStrictEqual(rows, order.flat()),
  );
}

async function checkRoundTrip(
  tc: TestCase,
  limits?: { maxSheets: number; maxRows: number },
): Promise<void> {
  const workbook = drawWorkbook(tc, limits);
  const parts = workbookParts(workbook);
  const plan = drawParse(tc, workbook, [...parts.keys()]);
  const bytes = zipParts(parts, zipOptions(plan));

  const { rows, error } = await parse(bytes, plan.options, plan);
  expect(error).toBeUndefined();

  const expected = plan.selected.map((i) => {
    const sheet = workbook.sheets[i];
    return sheet ? expectedRows(sheet, workbook, plan.options) : [];
  });
  if (!isSheetsInSomeOrder(rows, expected)) {
    expect(rows).toStrictEqual(expected.flat());
  }

  expect(leftovers()).toStrictEqual([]);
}

// each case writes a sheet longer than the buffer: a tenth of the profile's
const LONG_SHEET_CASES: Record<string, number> = { nightly: 300, fuzz: 3000 };

describe("a workbook parses to the rows of its model", () => {
  test("any cells, sheets, part order, zip layout, options and chunk size", () =>
    hegel.testAsync((tc) => checkRoundTrip(tc)));

  // More rows than the parser's 16-row buffer, so a slow consumer closes the
  // backpressure gate in the middle of a sheet.
  test("sheets longer than the parser's buffer", () =>
    hegel.testAsync(
      (tc) => checkRoundTrip(tc, { maxSheets: 2, maxRows: 200 }),
      { testCases: LONG_SHEET_CASES[process.env.PROPERTY_TESTS ?? ""] ?? 30 },
    ));
});
