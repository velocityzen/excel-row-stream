import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  chunksOf,
  fitChunkSizes,
  MAX_WRITES,
  withProgressDeadline,
} from "./support/xlsx.js";

const MS = 100;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Work that waits each gap in turn, reporting progress after each. */
function steps(gaps: readonly number[], result = "done") {
  return async (progress: () => void): Promise<string> => {
    for (const gap of gaps) {
      await sleep(gap);
      progress();
    }
    return result;
  };
}

/** Work that never settles and never reports progress. */
function never(): Promise<string> {
  return new Promise<string>(() => undefined);
}

/** Settles the deadline under fake timers: its value, or its error. */
async function settle(
  work: (progress: () => void) => Promise<string>,
): Promise<{ value?: string; error?: unknown; at: number }> {
  const start = Date.now();
  let outcome: { value?: string; error?: unknown } | undefined;
  withProgressDeadline(work, MS).then(
    (value) => (outcome = { value }),
    (error: unknown) => (outcome = { error }),
  );
  while (outcome === undefined) {
    await vi.advanceTimersByTimeAsync(1);
  }
  return { ...outcome, at: Date.now() - start };
}

describe("withProgressDeadline", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("settles work that is slow but keeps going", async () => {
    // ten times the deadline in all, never more than 0.9 of it without progress
    const { value, at } = await settle(steps(Array(11).fill(90)));
    expect(value).toBe("done");
    expect(at).toBe(990);
  });

  test("rejects work that stops, a deadline after its last progress", async () => {
    const { error, at } = await settle(steps([50, 50, 10_000]));
    expect(error).toStrictEqual(
      new Error(`did not settle: no progress for ${MS} ms`),
    );
    expect(at).toBe(100 + MS);
  });

  test("rejects work that never reports progress", async () => {
    const { error, at } = await settle(never);
    expect(error).toBeInstanceOf(Error);
    expect(at).toBe(MS);
  });

  test.each([
    { gaps: [MS - 1], fails: false },
    { gaps: [MS], fails: true },
    { gaps: [10, MS - 1, 10], fails: false },
    { gaps: [10, MS, 10], fails: true },
    { gaps: [10, 10, MS + 1], fails: true },
  ])("a gap of $gaps fails: $fails", async ({ gaps, fails }) => {
    const { error } = await settle(steps(gaps));
    expect(error !== undefined).toBe(fails);
  });

  test("passes on the work's own error", async () => {
    const failure = new Error("broken");
    const { error } = await settle(async (progress) => {
      await sleep(10);
      progress();
      throw failure;
    });
    expect(error).toBe(failure);
  });

  test("leaves no timer behind, whether the work settles or stalls", async () => {
    await settle(steps([10, 20]));
    expect(vi.getTimerCount()).toBe(0);

    await settle(never);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("fitChunkSizes", () => {
  test("leaves sizes alone while the writes fit", () => {
    const sizes = [0, 1];
    expect(fitChunkSizes(sizes, MAX_WRITES / 2)).toBe(sizes);
    expect(fitChunkSizes([1], MAX_WRITES)).toStrictEqual([1]);
  });

  test("scales every size by one whole factor past the limit", () => {
    expect(fitChunkSizes([1], MAX_WRITES + 1)).toStrictEqual([2]);
    // 130,000 bytes a byte at a time, as add_seconds.xlsx was fed
    expect(fitChunkSizes([1], 130_000)).toStrictEqual([7]);
    // seven writes for every byte, empty chunks kept
    expect(fitChunkSizes([0, 0, 0, 0, 0, 0, 1], 130_000)).toStrictEqual([
      0, 0, 0, 0, 0, 0, 46,
    ]);
    // 125 rounds of three writes is 375, so 38 times larger: 12 writes
    expect(fitChunkSizes([3, 0, 5], 1_000, 10)).toStrictEqual([114, 0, 190]);
  });

  test("passes on sizes that are all empty, for chunksOf to reject", () => {
    expect(fitChunkSizes([0, 0], 1_000_000)).toStrictEqual([0, 0]);
  });

  test("cuts a large input in about MAX_WRITES chunks, losing no byte", () => {
    const bytes = new Uint8Array(130_000).map((_, i) => i % 251);
    const chunks = chunksOf(bytes, fitChunkSizes([0, 1], bytes.length));
    expect(chunks.length).toBeLessThanOrEqual(MAX_WRITES + 2);
    expect(Buffer.concat(chunks).equals(bytes)).toBe(true);
  });
});
