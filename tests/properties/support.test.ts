import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { describe, expect, test } from "vitest";

import { chunksOf, fitChunkSizes } from "../support/xlsx.js";
import { chunkSizes } from "./workbook.js";

describe("fitChunkSizes", () => {
  test("keeps the writes near the limit, the pattern, and every byte", () => {
    hegel.test((tc) => {
      const sizes = tc.draw(chunkSizes, "chunk sizes");
      const length = tc.draw(gs.integers({ minValue: 0, maxValue: 200_000 }));
      const maxWrites = tc.draw(gs.integers({ minValue: 1, maxValue: 5_000 }));

      const fitted = fitChunkSizes(sizes, length, maxWrites);
      const bytes = new Uint8Array(length).map((_, i) => i % 251);
      const chunks = chunksOf(bytes, fitted);

      // at most one round of sizes past the limit
      const unfitted = Math.ceil(length / sizes.reduce((a, b) => a + b, 0));
      if (unfitted * sizes.length <= maxWrites) {
        expect(fitted).toBe(sizes);
      } else {
        expect(chunks.length).toBeLessThanOrEqual(maxWrites + sizes.length);
      }

      // one whole factor, so empty chunks stay empty and the pattern stays
      expect(fitted).toHaveLength(sizes.length);
      const scale = Math.max(...fitted) / Math.max(...sizes);
      expect(Number.isInteger(scale) && scale >= 1).toBe(true);
      expect(fitted).toStrictEqual(sizes.map((size) => size * scale));

      expect(Buffer.concat(chunks).equals(bytes)).toBe(true);
    });
  });
});
