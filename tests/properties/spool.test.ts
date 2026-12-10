import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { Readable } from "node:stream";
import { describe, expect, test } from "vitest";
import { Spool, type Spooled } from "../../lib/spool.js";
import { chunksOf } from "../support/xlsx.js";
import { privateTmpdir } from "./tmpdir.js";
import { chunkSizes } from "./workbook.js";

const leftovers = privateTmpdir();

interface Kept {
  spooled: Spooled;
  bytes: Buffer;
}

async function readAll(source: Readable): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const chunk of source) {
    parts.push(chunk as Buffer);
  }
  return Buffer.concat(parts);
}

/** A source of the bytes that aborts `controller` before its `at`th chunk. */
function source(
  bytes: Buffer,
  sizes: number[],
  abort?: { controller: AbortController; at: number },
): Readable {
  const pieces = bytes.length === 0 ? [] : chunksOf(bytes, sizes);
  return Readable.from(
    (function* () {
      for (const [i, piece] of pieces.entries()) {
        if (i === abort?.at) {
          abort.controller.abort();
        }
        yield piece;
      }
    })(),
  );
}

describe("Spool", () => {
  test("holds sheets in memory while all of them fit, and the rest in files", () =>
    hegel.testAsync(async (tc) => {
      const memory = tc.draw(
        gs.oneOf(
          gs.just(0),
          gs.integers({ minValue: 1, maxValue: 256 }),
          gs.integers({ minValue: 257, maxValue: 4096 }),
        ),
        "memory",
      );
      const spool = new Spool(memory);
      const kept: Kept[] = [];
      // the model: the bytes of the sheets kept in memory
      let held = 0;

      try {
        const steps = tc.draw(
          gs.arrays(
            gs.sampledFrom(["write", "abort", "read", "remove"] as const),
            {
              maxSize: 12,
            },
          ),
          "steps",
        );
        for (const step of steps) {
          switch (step) {
            case "write":
            case "abort": {
              const bytes = Buffer.from(
                tc.draw(gs.binary({ maxSize: 600 }), "sheet"),
              );
              const sizes = tc.draw(chunkSizes, "chunk sizes");
              const controller = new AbortController();
              const at =
                step === "abort"
                  ? tc.draw(
                      gs.integers({ minValue: 0, maxValue: 8 }),
                      "abort before chunk",
                    )
                  : -1;
              const write = spool.write(
                source(bytes, sizes, { controller, at }),
                controller.signal,
              );

              const count =
                bytes.length === 0 ? 0 : chunksOf(bytes, sizes).length;
              const aborted = at >= 0 && at < count;
              expect(await isRejected(write)).toBe(aborted);
              if (aborted) {
                // a write that fails lets go of what it held
                break;
              }
              const spooled = await write;
              // in memory exactly while all the sheets fit
              expect(spooled.kind).toBe(
                held + bytes.length <= memory ? "memory" : "file",
              );
              if (spooled.kind === "memory") {
                held += bytes.length;
              }
              kept.push({ spooled, bytes });
              break;
            }

            case "read":
            case "remove": {
              if (kept.length === 0) {
                break;
              }
              const i = tc.draw(
                gs.integers({ minValue: 0, maxValue: kept.length - 1 }),
                "sheet",
              );
              const sheet = kept[i];
              if (sheet === undefined) {
                break;
              }
              if (step === "read") {
                expect(await readAll(spool.read(sheet.spooled))).toStrictEqual(
                  sheet.bytes,
                );
              } else {
                if (sheet.spooled.kind === "memory") {
                  held -= sheet.bytes.length;
                }
                await spool.remove(sheet.spooled);
                kept.splice(i, 1);
              }
              break;
            }
          }

          expect(spool.held).toBe(held);
          expect(spool.held).toBeLessThanOrEqual(memory);
        }
      } catch (error) {
        // a failing case still removes its files, so they don't show in the next
        await spool.dispose();
        throw error;
      }

      await spool.dispose();
      expect(spool.held).toBe(0);
      // the directory, and every file in it, is gone
      expect(leftovers()).toStrictEqual([]);
    }));
});

/** Whether the promise rejects, without waiting longer than it takes. */
async function isRejected(promise: Promise<unknown>): Promise<boolean> {
  return promise.then(
    () => false,
    () => true,
  );
}
