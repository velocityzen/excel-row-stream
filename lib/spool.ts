import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

/**
 * Temporary files for sheets that arrive before the parts needed to parse
 * them, in a private directory created on first use and removed by `dispose`.
 */
export class Spool {
  #directory: Promise<string> | undefined;
  #count = 0;

  async write(source: Readable, signal?: AbortSignal): Promise<string> {
    this.#directory ??= mkdtemp(join(tmpdir(), "excel-row-stream-"));
    this.#count++;
    const file = join(await this.#directory, `${this.#count}.xml`);
    await pipeline(source, createWriteStream(file), { signal });
    return file;
  }

  read(file: string): Readable {
    return createReadStream(file);
  }

  async remove(file: string): Promise<void> {
    await rm(file, { force: true });
  }

  async dispose(): Promise<void> {
    const directory = this.#directory;
    this.#directory = undefined;
    if (directory === undefined) {
      return;
    }

    const path = await directory.catch(() => undefined);
    if (path !== undefined) {
      await rm(path, { recursive: true, force: true });
    }
  }
}
