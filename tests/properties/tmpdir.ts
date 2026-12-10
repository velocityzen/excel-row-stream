import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll } from "vitest";

/**
 * Points TMPDIR at a fresh directory for the test file, so that whatever the
 * parser leaves behind there can be seen. Returns a function that lists it.
 */
export function privateTmpdir(): () => string[] {
  let directory: string | undefined;
  let saved: string | undefined;

  beforeAll(() => {
    saved = process.env.TMPDIR;
    directory = mkdtempSync(join(tmpdir(), "excel-row-stream-properties-"));
    process.env.TMPDIR = directory;
  });

  afterAll(() => {
    if (saved === undefined) {
      delete process.env.TMPDIR;
    } else {
      process.env.TMPDIR = saved;
    }
    if (directory !== undefined) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  return () => (directory === undefined ? [] : readdirSync(directory));
}
