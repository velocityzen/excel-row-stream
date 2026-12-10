import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addAbortSignal, Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

/** How many bytes of spooled sheets a stream keeps in memory, all together. */
export const SPOOL_MEMORY = 8 * 1024 * 1024;

/** A spooled sheet: its bytes in memory, or the file that holds them. */
export type Spooled =
  | { kind: "memory"; chunks: Buffer[]; size: number }
  | { kind: "file"; file: string };

/**
 * Keeps sheets that arrive before the parts needed to parse them. Sheets are
 * held in memory while all of them together fit in `memory` bytes; a sheet
 * that would pass that goes to a file, in a private directory created on
 * first use and removed by `dispose`.
 */
export class Spool {
  readonly #memory: number;
  #held = 0;
  #directory: Promise<string> | undefined;
  #count = 0;
  #disposed = false;

  constructor(memory = SPOOL_MEMORY) {
    this.#memory = memory;
  }

  /** The bytes held in memory now. */
  get held(): number {
    return this.#held;
  }

  async write(source: Readable, signal?: AbortSignal): Promise<Spooled> {
    if (signal) {
      addAbortSignal(signal, source);
    }
    const iterator = source[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
    const chunks: Buffer[] = [];
    let size = 0;

    try {
      for (;;) {
        const next = await iterator.next();
        if (next.done === true) {
          return { kind: "memory", chunks, size };
        }

        const chunk = next.value;
        if (this.#held + chunk.length > this.#memory) {
          // this sheet goes to a file, with what it holds in memory so far
          this.#held -= size;
          size = 0;
          const file = await this.#newFile();
          await pipeline(
            (async function* () {
              yield* chunks.splice(0);
              yield chunk;
              for (;;) {
                const rest = await iterator.next();
                if (rest.done === true) {
                  return;
                }
                yield rest.value;
              }
            })(),
            createWriteStream(file),
            { signal },
          );
          return { kind: "file", file };
        }

        chunks.push(chunk);
        size += chunk.length;
        this.#held += chunk.length;
      }
    } catch (error) {
      this.#held -= size;
      source.destroy();
      throw error;
    }
  }

  read(spooled: Spooled): Readable {
    return spooled.kind === "memory"
      ? Readable.from(spooled.chunks, { objectMode: false })
      : createReadStream(spooled.file);
  }

  /** Lets go of a spooled sheet: its memory, or its file. */
  async remove(spooled: Spooled): Promise<void> {
    if (spooled.kind === "memory") {
      this.#held -= spooled.size;
      spooled.chunks = [];
      spooled.size = 0;
      return;
    }
    await rm(spooled.file, { force: true });
  }

  /** Removes the directory. The spool takes no new files after this. */
  async dispose(): Promise<void> {
    this.#disposed = true;
    this.#held = 0;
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

  #checkOpen(): void {
    if (this.#disposed) {
      throw new Error("The spool was disposed: it takes no new files");
    }
  }

  async #newFile(): Promise<string> {
    this.#checkOpen();
    this.#directory ??= mkdtemp(join(tmpdir(), "excel-row-stream-"));
    this.#count++;
    const file = join(await this.#directory, `${this.#count}.xml`);
    // dispose may have run while the directory was made
    this.#checkOpen();
    return file;
  }
}
