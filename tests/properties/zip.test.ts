import * as hegel from "@hegeldev/hegel";
import type { TestCase } from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { crc32 } from "node:zlib";
import { describe, expect, test } from "vitest";
import { chunksOf, fitChunkSizes, withDeadline } from "../support/xlsx.js";
import {
  thrownFor,
  unzip,
  writeZip,
  writeZipLayout,
  type Behavior,
  type UnzipOptions,
  type Unzipped,
  type ZipEntrySpec,
  type ZipField,
  type ZipSpec,
} from "../support/zip.js";
import { applyBytes, drawByteMutation } from "./bytes.js";
import { chunkSizes } from "./workbook.js";

const DEADLINE = 5000;
// few enough writes that a case takes milliseconds, even at a byte a write
const MAX_WRITES = 5000;
const SIGNATURE = Buffer.from([0x50, 0x4b, 0x07, 0x08]);

/** A small zip whose entries have data descriptors, as LibreOffice writes. */
function innerZip(data: Uint8Array): Buffer {
  return writeZip([
    { path: "a.xml", data, method: "deflated", descriptor: "signed" },
    { path: "b.bin", data, method: "stored", descriptor: "signed" },
  ]);
}

/**
 * A descriptor's signature, then sizes that fit the bytes before it and a
 * CRC-32 that doesn't: in a stored entry, only the CRC-32 says it isn't the
 * entry's own.
 */
function decoy(before: Uint8Array, crc: number, after: Uint8Array): Buffer {
  const fields = Buffer.alloc(12);
  fields.writeUInt32LE(crc === crc32(before) ? (crc + 1) >>> 0 : crc, 0);
  fields.writeUInt32LE(before.length, 4);
  fields.writeUInt32LE(before.length, 8);
  return Buffer.concat([before, SIGNATURE, fields, after]);
}

/**
 * An entry's bytes: any bytes, text that compresses well, bytes holding a
 * data descriptor's signature, or a zip of its own, as an embedded document
 * is, whose descriptors' signatures are inside.
 */
const entryData = gs.oneOf(
  gs.binary({ maxSize: 2000 }),
  gs
    .tuples(
      gs.text({ maxSize: 40 }),
      gs.integers({ minValue: 1, maxValue: 100 }),
    )
    .map(([text, times]) => Buffer.from(text.repeat(times))),
  gs
    .tuples(gs.binary({ maxSize: 100 }), gs.binary({ maxSize: 100 }))
    .map(([before, after]) => Buffer.concat([before, SIGNATURE, after])),
  gs.binary({ maxSize: 300 }).map(innerZip),
  gs
    .tuples(
      gs.binary({ maxSize: 100 }),
      gs.integers({ minValue: 0, maxValue: 0xffffffff }),
      gs.binary({ maxSize: 100 }),
    )
    .map(([before, crc, after]) => decoy(before, crc, after)),
);

// compression methods the reader can't inflate: it reads past them
const UNSUPPORTED = [1, 6, 9, 12, 14, 93, 95, 98, 99];

/** Whether the reader inflates the entry, so it can be opened. */
function supported({ methodNumber }: ZipEntrySpec): boolean {
  return methodNumber === undefined || methodNumber === 8;
}

/** The entry's name as the reader gives it: a lone surrogate doesn't last. */
function nameOf({ path }: ZipEntrySpec): string {
  return Buffer.from(path, "utf8").toString("utf8");
}

function drawEntry(tc: TestCase, index: number): ZipEntrySpec {
  const path = `${index}/${tc.draw(gs.text({ maxSize: 12 }), "name")}`;
  const kind = tc.draw(
    gs.sampledFrom([
      "stored",
      "stored",
      "deflated",
      "deflated",
      "deflated",
      "unsupported",
      "empty deflated",
    ] as const),
    "kind",
  );
  if (kind === "empty deflated") {
    // as some writers give an empty file: method 8, with no bytes at all
    return { path, data: new Uint8Array(), methodNumber: 8 };
  }

  const method = kind === "deflated" ? "deflated" : "stored";
  const data = tc.draw(entryData, "data");
  // a stored entry with an unsigned descriptor ends where its header says,
  // or nowhere a streaming reader can find; and a header that says 0 says
  // nothing, so an empty one has a signed descriptor; one the reader can't
  // inflate needs its size in the header
  const descriptors = () => {
    if (data.length > 0 || method === "deflated") {
      return ["none", "signed", "unsigned"] as const;
    }
    return kind === "unsupported"
      ? (["none"] as const)
      : (["none", "signed"] as const);
  };
  const descriptor = tc.draw(gs.sampledFrom(descriptors()), "descriptor");
  const sizesInHeader =
    descriptor !== "none" &&
    ((method === "stored" && descriptor === "unsigned") ||
      kind === "unsupported" ||
      tc.draw(gs.booleans(), "sizes in the header too"));
  const zip64 = tc.draw(gs.booleans(), "zip64");

  return {
    path,
    data,
    method,
    methodNumber:
      kind === "unsupported"
        ? tc.draw(gs.sampledFrom(UNSUPPORTED), "method number")
        : undefined,
    level: tc.draw(gs.integers({ minValue: 0, maxValue: 9 }), "level"),
    descriptor,
    sizesInHeader,
    zip64,
    zip64Fields: zip64
      ? tc.draw(
          gs.sampledFrom(["both", "size", "compressedSize"] as const),
          "zip64 fields",
        )
      : undefined,
  };
}

interface DrawnZip {
  entries: ZipEntrySpec[];
  zip: Buffer;
  fields: ZipField[];
  /** Where the end record ends: the reader needs every byte up to it. */
  end: number;
}

function drawZip(tc: TestCase): DrawnZip {
  const count = tc.draw(gs.integers({ minValue: 0, maxValue: 5 }), "entries");
  const entries = Array.from({ length: count }, (_, index) =>
    drawEntry(tc, index),
  );
  const optional = <T>(generator: gs.PrintableGenerator<T>, label: string) =>
    tc.draw(gs.booleans(), label) ? tc.draw(generator, label) : undefined;
  const spec: ZipSpec = {
    comment: optional(gs.binary({ maxSize: 50 }), "comment"),
    zip64End: tc.draw(gs.booleans(), "zip64 end records"),
    marker: optional(gs.sampledFrom(["spanned", "split"] as const), "marker"),
    signature: optional(gs.binary({ maxSize: 50 }), "digital signature"),
    archiveExtra: optional(gs.binary({ maxSize: 50 }), "archive extra data"),
  };

  const { zip, fields } = writeZipLayout(entries, spec);
  const trailing = tc.draw(gs.binary({ maxSize: 100 }), "bytes after the zip");
  return {
    entries,
    zip: Buffer.concat([zip, trailing]),
    fields,
    end: zip.length - (spec.comment?.length ?? 0),
  };
}

// values that sit on an edge, for a field of any width
const EDGES = [0, 1, 8, 0x7f, 0x80, 0xff, 0x7fff, 0xffff, 0xffffffff];

/** A field's bytes as a number, for the fields 2, 4 or 8 bytes long. */
function readField(zip: Buffer, { offset, length }: ZipField): bigint {
  if (length === 8) {
    return zip.readBigUInt64LE(offset);
  }
  return BigInt(
    length === 2 ? zip.readUInt16LE(offset) : zip.readUInt32LE(offset),
  );
}

/** Writes a number into a field 2, 4 or 8 bytes long, cut to fit. */
function writeField(zip: Buffer, { offset, length }: ZipField, value: bigint) {
  const fitted = BigInt.asUintN(8 * length, value);
  if (length === 8) {
    zip.writeBigUInt64LE(fitted, offset);
  } else if (length === 4) {
    zip.writeUInt32LE(Number(fitted), offset);
  } else {
    zip.writeUInt16LE(Number(fitted), offset);
  }
}

const CHANGES = [
  "edge",
  "plus one",
  "minus one",
  "flip a bit",
  "any bytes",
  "another field's",
  "grow",
  "shrink",
] as const;

/**
 * Changes one field of one record: to an edge value, by one, by a bit, to
 * any bytes, to another field's bytes, or to a longer or shorter field, so
 * that what follows moves.
 */
function mutateField(tc: TestCase, zip: Buffer, fields: ZipField[]): Buffer {
  const field = tc.draw(gs.sampledFrom(fields), "field");
  const { offset, length } = field;
  const number = length === 2 || length === 4 || length === 8;
  const out = Buffer.from(zip);

  switch (tc.draw(gs.sampledFrom(CHANGES), "change")) {
    case "edge":
      if (number) {
        writeField(out, field, BigInt(tc.draw(gs.sampledFrom(EDGES), "value")));
      } else {
        out.fill(
          tc.draw(gs.sampledFrom([0, 0xff]), "fill"),
          offset,
          offset + length,
        );
      }
      return out;
    case "plus one":
      if (number) {
        writeField(out, field, readField(out, field) + 1n);
      }
      return out;
    case "minus one":
      if (number) {
        writeField(out, field, readField(out, field) - 1n);
      }
      return out;
    case "flip a bit": {
      if (length > 0) {
        const bit = tc.draw(
          gs.integers({ minValue: 0, maxValue: 8 * length - 1 }),
          "bit",
        );
        const at = offset + Math.floor(bit / 8);
        out.writeUInt8(out.readUInt8(at) ^ (1 << (bit % 8)), at);
      }
      return out;
    }
    case "any bytes":
      out.set(
        tc.draw(gs.binary({ minSize: length, maxSize: length }), "bytes"),
        offset,
      );
      return out;
    case "another field's": {
      const other = tc.draw(gs.sampledFrom(fields), "other field");
      out.set(
        zip.subarray(
          other.offset,
          other.offset + Math.min(length, other.length),
        ),
        offset,
      );
      return out;
    }
    case "grow":
      return Buffer.concat([
        zip.subarray(0, offset + length),
        tc.draw(gs.binary({ minSize: 1, maxSize: 64 }), "bytes"),
        zip.subarray(offset + length),
      ]);
    case "shrink": {
      const cut = tc.draw(
        gs.integers({ minValue: 0, maxValue: length }),
        "bytes to cut",
      );
      return Buffer.concat([
        zip.subarray(0, offset + length - cut),
        zip.subarray(offset + length),
      ]);
    }
  }
}

/**
 * A zip broken by a change aimed at one of its fields, then changes to any
 * of its bytes: once bytes move, the fields' places no longer hold.
 */
function drawBrokenZip(tc: TestCase): Buffer {
  const { zip, fields } = drawZip(tc);
  let broken =
    fields.length > 0 && tc.draw(gs.booleans(), "aim at a field")
      ? mutateField(tc, zip, fields)
      : zip;
  const changes = tc.draw(
    gs.integers({ minValue: broken === zip ? 1 : 0, maxValue: 3 }),
    "byte changes",
  );
  for (let i = 0; i < changes; i += 1) {
    broken = Buffer.from(
      applyBytes(broken, drawByteMutation(tc, broken.length)),
    );
  }
  return broken;
}

/** Reads the zip in drawn chunks, writing them one at a time or together. */
function read(
  tc: TestCase,
  zip: Uint8Array,
  options: UnzipOptions = {},
): Promise<Unzipped[]> {
  const sizes = fitChunkSizes(
    tc.draw(chunkSizes, "chunk sizes"),
    zip.length,
    MAX_WRITES,
  );
  const oneAtATime = tc.draw(gs.booleans(), "one write at a time");
  return withDeadline(
    unzip(chunksOf(zip, sizes), { oneAtATime, ...options }),
    DEADLINE,
  );
}

type Outcome = { entries: Unzipped[] } | { error: string; type: string };

/**
 * How a read ends: its entries, or its error. A hang fails the property.
 * zlib words one error two ways, as it decodes fast with input to spare or
 * slowly without, so its errors go by the entry and zlib's code.
 */
async function outcome(reading: Promise<Unzipped[]>): Promise<Outcome> {
  try {
    return { entries: await reading };
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    const { message, name, cause } = error as Error;
    expect(message).not.toMatch(/^did not settle/);
    const code = (cause as { code?: unknown } | undefined)?.code;
    if (typeof code === "string" && code.startsWith("Z_")) {
      const entry = message.slice(0, message.indexOf(" is corrupt: "));
      return { error: `${entry} is corrupt: zlib's ${code}`, type: name };
    }
    return { error: message, type: name };
  }
}

/** Which entries to open, by name, the same each time the zip is read. */
function drawOpen(tc: TestCase): (path: string) => boolean {
  const seed = tc.draw(gs.integers({ minValue: 0, maxValue: 2 }), "open");
  return (path) => seed === 0 || (Buffer.from(path).length + seed) % 3 !== 0;
}

const BEHAVIORS: readonly Behavior[] = [
  "read",
  "skip",
  "slow",
  "late",
  "throw",
  "stall",
  "hang",
];

const STOPPED: Outcome = { error: "stopped", type: "Error" };

/** How a valid zip's read ends, given what the handler does with each. */
function expectedOutcome(
  entries: readonly ZipEntrySpec[],
  behaviors: readonly Behavior[],
): Outcome {
  const read: Unzipped[] = [];
  const failed = (message: string): Outcome => ({
    error: message,
    type: "Error",
  });

  for (const [index, entry] of entries.entries()) {
    const path = nameOf(entry);
    const behavior = behaviors[index];
    if (behavior === "skip") {
      read.push({ path });
      continue;
    }
    if (behavior === "late") {
      return failed(
        `${path} was opened twice, or after its handler's first await`,
      );
    }
    if (behavior === "throw") {
      return failed(thrownFor(path).message);
    }
    if (behavior === "hang") {
      return STOPPED;
    }
    // the rest open it, which an entry it can't inflate fails
    if (!supported(entry)) {
      return failed(
        `${path} is compressed with method ${entry.methodNumber ?? 0}, which can't be read: only stored and deflated entries can`,
      );
    }
    if (behavior === "stall") {
      return STOPPED;
    }
    read.push({ path, data: Buffer.from(entry.data) });
  }
  return { entries: read };
}

describe("ZipReader", () => {
  test("reads every entry of a zip, whatever its layout and chunks", async () => {
    await hegel.testAsync(async (tc) => {
      const { entries, zip } = drawZip(tc);
      const opened = entries.map(
        (entry) => supported(entry) && tc.draw(gs.booleans(), "open it"),
      );
      let index = 0;

      const read_ = await read(tc, zip, {
        open: () => opened[index++] ?? false,
      });

      const expected: Unzipped[] = entries.map((entry, at) =>
        opened[at] === true
          ? { path: nameOf(entry), data: Buffer.from(entry.data) }
          : { path: nameOf(entry) },
      );
      expect(read_).toStrictEqual(expected);
    });
  });

  test("fails on a zip cut before its end record ends, saying so", async () => {
    await hegel.testAsync(async (tc) => {
      const { entries, zip, end } = drawZip(tc);
      const unsupported = new Set(
        entries.filter((entry) => !supported(entry)).map(nameOf),
      );
      const at = tc.draw(
        gs.integers({ minValue: 0, maxValue: end - 1 }),
        "cut at",
      );

      await expect(
        read(tc, zip.subarray(0, at), {
          open: (path) => !unsupported.has(path),
        }),
      ).rejects.toThrow(/^The zip (is cut short|ends after)/);
    });
  });

  test("ends a broken zip the same way, whatever its chunks", async () => {
    await hegel.testAsync(async (tc) => {
      const zip = drawBrokenZip(tc);
      const open = drawOpen(tc);

      // the zip in one write, then in drawn chunks: entries, or an Error,
      // and the same of each
      const whole = await outcome(
        withDeadline(unzip([zip], { open }), DEADLINE),
      );
      const chunked = await outcome(read(tc, zip, { open }));
      expect(chunked).toStrictEqual(whole);
    });
  });

  test("settles as its handler says, or as destroy says", async () => {
    await hegel.testAsync(async (tc) => {
      const { entries, zip } = drawZip(tc);
      const behaviors = entries.map((entry) =>
        tc.draw(gs.sampledFrom(BEHAVIORS), `what to do with ${entry.path}`),
      );
      // an entry opened and never read, or a handler that never settles,
      // waits for destroy
      const destroyAfter =
        behaviors.includes("stall") ||
        behaviors.includes("hang") ||
        tc.draw(gs.booleans(), "destroy")
          ? tc.draw(gs.integers({ minValue: 0, maxValue: 20 }), "destroy at")
          : undefined;

      const result = await outcome(
        read(tc, zip, {
          behave: (index) => behaviors[index] ?? "read",
          destroyAfter,
        }),
      );

      const expected = expectedOutcome(entries, behaviors);
      if (destroyAfter === undefined) {
        expect(result).toStrictEqual(expected);
      } else {
        expect([expected, STOPPED]).toContainEqual(result);
      }
    });
  });

  test("counts every byte it inflates against the budget", async () => {
    await hegel.testAsync(async (tc) => {
      const { entries, zip } = drawZip(tc);
      const inflated = entries.filter(supported);
      const total = inflated.reduce((sum, { data }) => sum + data.length, 0);
      const drawn = drawOpen(tc);
      const unsupported = new Set(
        entries.filter((entry) => !supported(entry)).map(nameOf),
      );
      const open = (path: string) => !unsupported.has(path) && drawn(path);

      await expect(
        read(tc, zip, { open, maxUncompressedBytes: total }),
      ).resolves.toHaveLength(entries.length);
      if (total > 0) {
        await expect(
          read(tc, zip, { open, maxUncompressedBytes: total - 1 }),
        ).rejects.toThrow(RangeError);
      }
    });
  });
});
