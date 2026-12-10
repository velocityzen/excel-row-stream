import { createReadStream } from "node:fs";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setImmediate as nextTurn } from "node:timers/promises";
import { describe, expect, test } from "vitest";
import { createExcelParserStream, type RowWithValues } from "../lib/index.js";
import {
  buildWorkbook,
  chunks,
  fixture,
  row,
  sheetsFirst,
} from "./support/xlsx.js";

async function consumeSlowly(
  source: Readable,
): Promise<{ rows: number; maxBuffered: number; lastIndex: number }> {
  const parser = createExcelParserStream({ matchSheet: /.*/ });
  let rows = 0;
  let maxBuffered = 0;
  let lastIndex = 0;

  await pipeline(
    source,
    parser,
    new Writable({
      objectMode: true,
      highWaterMark: 1,
      write(row: RowWithValues, _encoding, callback) {
        rows++;
        maxBuffered = Math.max(maxBuffered, parser.readableLength);
        expect(row.index).toBe(lastIndex + 1);
        lastIndex = row.index;
        nextTurn().then(() => {
          callback();
        }, callback);
      },
    }),
  );

  return { rows, maxBuffered, lastIndex };
}

// a turn of the event loop for each of 80,000 rows: about a second, and far
// longer on a busy machine
const SLOW_CONSUMER_TIMEOUT = 30_000;

describe("backpressure", () => {
  test(
    "a slow consumer holds back a sheet streamed from the zip",
    async () => {
      const result = await consumeSlowly(createReadStream(fixture("big.xlsx")));

      expect(result.rows).toBe(80_000);
      expect(result.lastIndex).toBe(80_000);
      // 2.0.0 buffered 78,590 rows here
      expect(result.maxBuffered).toBeLessThan(2_000);
    },
    SLOW_CONSUMER_TIMEOUT,
  );

  test(
    "a slow consumer holds back a sheet spooled to disk",
    async () => {
      const bytes = buildWorkbook({
        sheets: [
          {
            name: "Data",
            data: Array.from({ length: 20_000 }, (_, i) =>
              row(
                i + 1,
                `<c r="A${i + 1}" t="s"><v>0</v></c><c r="B${i + 1}"><v>${i}</v></c>`,
              ),
            ).join(""),
          },
        ],
        sharedStrings: ["text"],
        order: sheetsFirst,
      });

      const result = await consumeSlowly(Readable.from(chunks(bytes)));

      expect(result.rows).toBe(20_000);
      expect(result.maxBuffered).toBeLessThan(5_000);
    },
    SLOW_CONSUMER_TIMEOUT,
  );
});
