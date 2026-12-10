import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { crc32 } from "node:zlib";
import { describe, expect, test } from "vitest";
import { ZipReader } from "../lib/zip.js";
import { chunks, fixture, withDeadline } from "./support/xlsx.js";
import {
  compressedData,
  feed,
  unzip,
  withCrc,
  writeZip,
  type ZipEntrySpec,
} from "./support/zip.js";

const DEADLINE = 5000;
const SIGNATURE = Buffer.from([0x50, 0x4b, 0x07, 0x08]);

const text = (value: string) => Buffer.from(value, "utf8");
const xml = text(`<row r="1"><c r="A1" t="s"><v>0</v></c></row>`.repeat(500));

/** Reads the zip with the reader, in chunks of `size`. */
function read(zip: Uint8Array, size = 64 * 1024, options = {}) {
  return withDeadline(unzip(chunks(zip, size), options), DEADLINE);
}

/** Reads a zip of one entry, opened, and gives how many bytes it holds. */
async function openedSize(zip: Buffer): Promise<number> {
  let size = 0;
  const reader = new ZipReader(async (entry) => {
    for await (const chunk of entry.open()) {
      size += (chunk as Buffer).length;
    }
  });
  void feed(reader, chunks(zip, 1024 * 1024)).catch(() => undefined);
  await withDeadline(reader.done, DEADLINE);
  return size;
}

/**
 * Each entry's path, size and CRC-32. toStrictEqual compares bytes one at a
 * time: on the 44 MB big.xlsx holds, that took seconds, past the timeout on
 * a slow CI runner.
 */
function digest(entries: readonly { path: string; data?: Uint8Array }[]) {
  return entries.map(({ path, data = new Uint8Array() }) => ({
    path,
    size: data.length,
    crc: crc32(data),
  }));
}

/** What the entries should read as: every one opened. */
function expected(entries: readonly ZipEntrySpec[]) {
  return entries.map(({ path, data }) => ({ path, data: Buffer.from(data) }));
}

/** A zip whose every entry has a data descriptor, as LibreOffice writes. */
function zipWithDescriptors(): Buffer {
  return writeZip([
    {
      path: "[Content_Types].xml",
      data: text("<Types/>"),
      method: "deflated",
      descriptor: "signed",
    },
    {
      path: "word/media/image1.png",
      data: randomBytes(20_000),
      method: "deflated",
      descriptor: "signed",
    },
    {
      path: "word/document.xml",
      data: text("<document/>"),
      method: "stored",
      descriptor: "signed",
    },
  ]);
}

describe("ZipReader", () => {
  describe("reads each layout of an entry", () => {
    const layouts = (["stored", "deflated"] as const).flatMap((method) =>
      (["none", "signed", "unsigned"] as const).flatMap((descriptor) =>
        [false, true].map((zip64) => ({ method, descriptor, zip64 })),
      ),
    );

    test.each(
      layouts.filter(
        // a stored entry's end is found by its descriptor's signature
        ({ method, descriptor }) =>
          !(method === "stored" && descriptor === "unsigned"),
      ),
    )("$method, descriptor $descriptor, zip64 $zip64", async (layout) => {
      const entries: ZipEntrySpec[] = [
        { path: "xl/worksheets/sheet1.xml", data: xml, ...layout },
        { path: "empty.txt", data: new Uint8Array(), ...layout },
        { path: "docProps/thumbnail.jpeg", data: randomBytes(3000), ...layout },
      ];
      const zip = writeZip(entries);

      for (const size of [1, 7, 1000, 64 * 1024]) {
        expect(await read(zip, size), `chunks of ${size}`).toStrictEqual(
          expected(entries),
        );
      }
    });

    test("a descriptor after sizes the header gives too", async () => {
      const entries: ZipEntrySpec[] = [
        {
          path: "a.xml",
          data: xml,
          method: "deflated",
          descriptor: "signed",
          sizesInHeader: true,
        },
        {
          path: "b.bin",
          data: randomBytes(100),
          method: "stored",
          descriptor: "unsigned",
          sizesInHeader: true,
        },
      ];
      expect(await read(writeZip(entries), 13)).toStrictEqual(
        expected(entries),
      );
    });

    test.each(["size", "compressedSize"] as const)(
      "a Zip64 extra field with only the %s",
      async (field) => {
        const entries: ZipEntrySpec[] = [
          {
            path: "a.xml",
            data: xml,
            method: "deflated",
            zip64: true,
            zip64Fields: field,
          },
          {
            path: "b.xml",
            data: xml,
            method: "deflated",
            descriptor: "signed",
            zip64: true,
            zip64Fields: field,
          },
        ];
        expect(await read(writeZip(entries), 100)).toStrictEqual(
          expected(entries),
        );
      },
    );

    test("names, read as UTF-8", async () => {
      const entries: ZipEntrySpec[] = [
        { path: "xl/работа/ﾃｽﾄ 1.xml", data: xml },
      ];
      expect(await read(writeZip(entries))).toStrictEqual(expected(entries));
    });

    test("directories", async () => {
      const entries: ZipEntrySpec[] = [
        { path: "xl/", data: new Uint8Array() },
        {
          path: "xl/worksheets/",
          data: new Uint8Array(),
          descriptor: "signed",
        },
      ];
      expect(await read(writeZip(entries))).toStrictEqual(expected(entries));
    });

    test("a deflated entry that the header says has no bytes", async () => {
      // as some writers give an empty file: method 8 with nothing after
      const zip = writeZip([
        { path: "a", data: new Uint8Array(), method: "stored" },
      ]);
      zip.writeUInt16LE(8, 8);
      expect(await read(zip)).toStrictEqual([
        { path: "a", data: Buffer.alloc(0) },
      ]);
    });
  });

  describe("finds the end of an entry whose bytes look like a descriptor", () => {
    test("a stored embedded zip, its descriptors' signatures inside", async () => {
      const inner = zipWithDescriptors();
      expect(inner.includes(SIGNATURE)).toBe(true);
      const entries: ZipEntrySpec[] = [
        {
          path: "xl/workbook.xml",
          data: xml,
          method: "deflated",
          descriptor: "signed",
        },
        {
          path: "xl/embeddings/oleObject1.bin",
          data: inner,
          method: "stored",
          descriptor: "signed",
        },
        {
          path: "xl/worksheets/sheet1.xml",
          data: xml,
          method: "deflated",
          descriptor: "signed",
        },
      ];

      for (const size of [1, 64, 64 * 1024]) {
        expect(await read(writeZip(entries), size)).toStrictEqual(
          expected(entries),
        );
      }
    });

    test("a deflated embedded zip, the signatures copied as they are", async () => {
      // deflate copies a picture it can't compress, so the inner zip's
      // descriptors come through in the compressed bytes
      const inner = zipWithDescriptors();
      const entry: ZipEntrySpec = {
        path: "xl/embeddings/oleObject1.bin",
        data: inner,
        method: "deflated",
        descriptor: "signed",
      };
      expect(compressedData(entry).includes(SIGNATURE)).toBe(true);
      const entries = [entry, { ...entry, path: "after.bin", data: xml }];

      for (const size of [1, 64, 64 * 1024]) {
        expect(await read(writeZip(entries), size)).toStrictEqual(
          expected(entries),
        );
      }
    });

    test("a stored entry holding a descriptor with another CRC-32", async () => {
      // the signature, then sizes that fit the bytes before it, but not
      // their CRC-32
      const before = text("some bytes");
      const fake = Buffer.alloc(12);
      fake.writeUInt32LE((crc32(before) + 1) >>> 0, 0);
      fake.writeUInt32LE(before.length, 4);
      fake.writeUInt32LE(before.length, 8);
      const data = Buffer.concat([before, SIGNATURE, fake, text("the rest")]);
      const entries: ZipEntrySpec[] = [
        { path: "a.bin", data, descriptor: "signed" },
      ];

      expect(await read(writeZip(entries), 3)).toStrictEqual(expected(entries));
    });

    test("a stored entry holding a descriptor for other bytes", async () => {
      // the signature, then a CRC-32 and sizes that fit the bytes before it
      // but one: only the real descriptor matches all three
      const before = text("some bytes");
      const fake = Buffer.alloc(12);
      fake.writeUInt32LE(crc32(before), 0);
      fake.writeUInt32LE(before.length + 1, 4);
      fake.writeUInt32LE(before.length, 8);
      const data = Buffer.concat([before, SIGNATURE, fake, text("the rest")]);
      const entries: ZipEntrySpec[] = [
        { path: "a.bin", data, descriptor: "signed" },
      ];

      expect(await read(writeZip(entries), 3)).toStrictEqual(expected(entries));
    });

    // A descriptor is read in the layout its compressed size fits, and if
    // two fit, in the one a zip record follows. A size whose low four bytes
    // spell a record's signature makes a second layout look followed too.
    const SPELLS_A_RECORD = 0x02014b50;

    test("a Zip64 descriptor whose size spells a record's signature", async () => {
      // read with 4-byte sizes, it gives a size of 0, the compressed size's
      // high half, followed by the signature: its Zip64 extra field says its
      // sizes are 8 bytes
      const zip = writeZip([
        {
          path: "a.bin",
          data: Buffer.alloc(SPELLS_A_RECORD),
          method: "deflated",
          descriptor: "signed",
          zip64: true,
        },
      ]);
      expect(await openedSize(zip)).toBe(SPELLS_A_RECORD);
    });

    test("a descriptor whose CRC-32 and size spell a record's signature", async () => {
      // read as if it had no signature, its CRC-32 is the signature's, and
      // its compressed size the CRC-32, which fits: it has a signature, so
      // that layout comes first
      const data = withCrc(Buffer.alloc(SPELLS_A_RECORD - 4), SPELLS_A_RECORD);
      const zip = writeZip([
        { path: "a.bin", data, method: "stored", descriptor: "signed" },
      ]);
      expect(await openedSize(zip)).toBe(SPELLS_A_RECORD);
    });
  });

  describe("reads past the zip's other records", () => {
    const entries: ZipEntrySpec[] = [
      { path: "a.xml", data: xml, method: "deflated" },
    ];

    test.each([
      ["a comment", { comment: text("a comment") }],
      ["Zip64 end records", { zip64End: true }],
      ["a spanned zip's marker", { marker: "spanned" as const }],
      ["a split zip's marker", { marker: "split" as const }],
      ["a digital signature", { signature: randomBytes(40) }],
      ["an archive extra data record", { archiveExtra: randomBytes(40) }],
    ])("%s", async (_name, spec) => {
      expect(await read(writeZip(entries, spec), 5)).toStrictEqual(
        expected(entries),
      );
    });

    test("bytes after the zip, which it takes and ignores", async () => {
      const zip = Buffer.concat([writeZip(entries), randomBytes(5000)]);
      for (const size of [1, 64, 64 * 1024]) {
        expect(await read(zip, size)).toStrictEqual(expected(entries));
      }
    });

    test("a write after the end is taken at once", async () => {
      const reader = new ZipReader(() => Promise.resolve());
      await feed(reader, [writeZip([])]);
      await reader.done;
      await withDeadline(
        new Promise<void>((resolve) => {
          reader.write(Buffer.from("more"), () => {
            resolve();
          });
        }),
        DEADLINE,
      );
    });

    test("empty writes", async () => {
      const zip = writeZip(entries);
      const pieces = chunks(zip, 100).flatMap((chunk) => [
        Buffer.alloc(0),
        chunk,
      ]);
      expect(await withDeadline(unzip(pieces), DEADLINE)).toStrictEqual(
        expected(entries),
      );
    });

    test("many writes at once", async () => {
      const zip = zipWithDescriptors();
      expect(
        await withDeadline(
          unzip(chunks(zip, 1), { oneAtATime: false }),
          DEADLINE,
        ),
      ).toHaveLength(3);
    });
  });

  describe("entries not opened", () => {
    test("are read past", async () => {
      const entries: ZipEntrySpec[] = [
        {
          path: "skip.bin",
          data: randomBytes(1000),
          method: "deflated",
          descriptor: "signed",
        },
        { path: "skip.txt", data: xml, descriptor: "signed" },
        { path: "keep.xml", data: xml, method: "deflated" },
      ];
      const read = await withDeadline(
        unzip(chunks(writeZip(entries), 7), {
          open: (path) => path === "keep.xml",
        }),
        DEADLINE,
      );
      expect(read).toStrictEqual([
        { path: "skip.bin" },
        { path: "skip.txt" },
        { path: "keep.xml", data: xml },
      ]);
    });

    test("go unchecked, as their bytes aren't used", async () => {
      const zip = writeZip([{ path: "a.bin", data: text("abc") }]);
      zip[30 + "a.bin".length] = 0x78; // the data's first byte
      await expect(read(zip, 64, { open: () => false })).resolves.toHaveLength(
        1,
      );
      await expect(read(zip)).rejects.toThrow(
        "a.bin is corrupt: its CRC-32 is",
      );
    });

    test("count towards the budget", async () => {
      const zip = writeZip([
        { path: "big.xml", data: xml, method: "deflated" },
      ]);
      await expect(
        read(zip, 64, { open: () => false, maxUncompressedBytes: 100 }),
      ).rejects.toThrow(RangeError);
    });

    test("with a method it can't inflate, if their size is known", async () => {
      const entries: ZipEntrySpec[] = [
        { path: "a.bin", data: randomBytes(100), methodNumber: 14 },
        {
          path: "b.bin",
          data: randomBytes(100),
          methodNumber: 12,
          descriptor: "signed",
          sizesInHeader: true,
        },
        { path: "c.xml", data: xml },
      ];
      const read = await withDeadline(
        unzip(chunks(writeZip(entries), 9), {
          open: (path) => path === "c.xml",
        }),
        DEADLINE,
      );
      expect(read).toStrictEqual([
        { path: "a.bin" },
        { path: "b.bin" },
        { path: "c.xml", data: xml },
      ]);
    });
  });

  describe("fails", () => {
    test("on a zip cut short, saying where", async () => {
      const zip = writeZip([{ path: "a.xml", data: xml, method: "deflated" }]);
      await expect(read(zip.subarray(0, 100))).rejects.toThrow(
        "The zip is cut short: it ends after 100 bytes, in a.xml",
      );
      await expect(read(zip.subarray(0, zip.length - 10))).rejects.toThrow(
        `The zip is cut short: it ends after ${zip.length - 10} bytes, before its end of central directory record`,
      );
    });

    test("on an empty input", async () => {
      await expect(read(Buffer.alloc(0))).rejects.toThrow(
        "The zip is cut short: it ends after 0 bytes",
      );
    });

    test.each([
      ["stored", "none"],
      ["stored", "signed"],
      ["deflated", "none"],
      ["deflated", "signed"],
      ["deflated", "unsigned"],
    ] as const)(
      "on a cut at any byte, %s, descriptor %s",
      async (method, descriptor) => {
        // small, so every cut can be tried
        const zip = writeZip([
          { path: "a.xml", data: xml.subarray(0, 600), method, descriptor },
          { path: "b.bin", data: randomBytes(300), method, descriptor },
        ]);
        // the end record's 22 bytes are the last the reader needs
        for (let length = 0; length < zip.length - 21; length += 1) {
          await expect(
            read(zip.subarray(0, length), 16),
            `cut at ${length}`,
          ).rejects.toThrow(/^The zip (is cut short|ends after)/);
        }
      },
      30_000,
    );

    test("on a Zip64 extra field too short for the sizes it should hold", async () => {
      const zip = writeZip([{ path: "a.bin", data: xml, zip64: true }]);
      // the field holds the size, but not the compressed size, which the
      // header leaves to it: 4 GB of data, then, that never comes
      zip.writeUInt16LE(8, 30 + "a.bin".length + 2);
      await expect(read(zip)).rejects.toThrow(
        "The zip is cut short: it ends after",
      );
    });

    test("on a marker in the middle of the zip", async () => {
      const zip = writeZip([{ path: "a.xml", data: xml }]);
      const at = 30 + "a.xml".length + xml.length;
      const marked = Buffer.concat([
        zip.subarray(0, at),
        Buffer.from([0x50, 0x4b, 0x07, 0x08]),
        zip.subarray(at),
      ]);
      await expect(read(marked)).rejects.toThrow(
        `The zip is corrupt: at byte ${at} it holds no zip record but the bytes 50 4b 07 08`,
      );
    });

    test("on a stored entry whose descriptor has no signature", async () => {
      const zip = writeZip([
        { path: "a.bin", data: xml, descriptor: "unsigned" },
      ]);
      await expect(read(zip)).rejects.toThrow(
        "a.bin is stored with a data descriptor that has no signature",
      );
    });

    test("on bytes that aren't a zip record", async () => {
      const zip = writeZip([{ path: "a.xml", data: xml }]);
      const at = 30 + "a.xml".length + xml.length;
      zip.write("JUNK", at, "latin1");
      await expect(read(zip)).rejects.toThrow(
        `The zip is corrupt: at byte ${at} it holds no zip record but the bytes 4a 55 4e 4b`,
      );
    });

    test("acknowledging every write, those waiting and those to come", async () => {
      const zip = Buffer.concat([
        Buffer.from("JUNK"),
        writeZip([{ path: "a.xml", data: xml }]),
      ]);
      const reader = new ZipReader(() => Promise.resolve());
      const fed = feed(reader, chunks(zip, 16), false);

      await expect(reader.done).rejects.toThrow("no zip record");
      await expect(withDeadline(fed, DEADLINE)).resolves.toBeUndefined();
      await expect(
        withDeadline(feed(reader, [zip]), DEADLINE),
      ).resolves.toBeUndefined();
    });

    test("on a stored entry whose bytes don't match its CRC-32", async () => {
      const zip = writeZip([{ path: "a.xml", data: xml }]);
      zip.writeUInt8(zip.readUInt8(40) ^ 1, 40);
      await expect(read(zip)).rejects.toThrow(
        /^a\.xml is corrupt: its CRC-32 is/,
      );
    });

    test("on a deflated entry that doesn't match its descriptor's CRC-32", async () => {
      const zip = writeZip([
        { path: "a.xml", data: xml, method: "deflated", descriptor: "signed" },
      ]);
      const crcAt = zip.indexOf(SIGNATURE) + 4;
      zip.writeUInt8(zip.readUInt8(crcAt) ^ 1, crcAt);
      await expect(read(zip)).rejects.toThrow(
        /^a\.xml is corrupt: its CRC-32 is/,
      );
    });

    test("on an entry of another size than its header says", async () => {
      const zip = writeZip([{ path: "a.xml", data: xml, method: "deflated" }]);
      zip.writeUInt32LE(xml.length + 1, 22);
      await expect(read(zip)).rejects.toThrow(
        `a.xml is corrupt: it holds ${xml.length} bytes, not ${xml.length + 1}`,
      );
    });

    test("on deflate data that's corrupt", async () => {
      const zip = writeZip([{ path: "a.xml", data: xml, method: "deflated" }]);
      zip.fill(0xff, 40, 60);
      const error = await read(zip).catch((error: unknown) => error);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toMatch(/^a\.xml is corrupt: /);
      expect((error as Error).cause).toHaveProperty("code", "Z_DATA_ERROR");
    });

    test("on a deflated entry with no descriptor after it", async () => {
      const zip = writeZip([
        { path: "a.xml", data: xml, method: "deflated", descriptor: "signed" },
      ]);
      zip.fill(0x20, zip.indexOf(SIGNATURE), zip.indexOf(SIGNATURE) + 16);
      await expect(read(zip)).rejects.toThrow(
        "a.xml is corrupt: no data descriptor for its",
      );
    });

    test("on an encrypted entry", async () => {
      const zip = writeZip([{ path: "a.xml", data: xml, flags: 0x0001 }]);
      await expect(read(zip)).rejects.toThrow(
        "a.xml is encrypted, so it can't be read",
      );
    });

    test("on an entry with a method it can't inflate, opened", async () => {
      const zip = writeZip([{ path: "a.bin", data: xml, methodNumber: 12 }]);
      await expect(read(zip)).rejects.toThrow(
        "a.bin is compressed with method 12, which can't be read",
      );
    });

    test("on an entry with a method it can't inflate, of unknown size", async () => {
      const zip = writeZip([
        { path: "a.bin", data: xml, methodNumber: 12, descriptor: "signed" },
      ]);
      await expect(read(zip, 64, { open: () => false })).rejects.toThrow(
        "it can't be read past",
      );
    });

    test("past the budget, with a RangeError", async () => {
      const zip = writeZip([
        { path: "a.xml", data: xml, method: "deflated" },
        { path: "b.xml", data: xml, method: "deflated", descriptor: "signed" },
      ]);
      await expect(
        read(zip, 64, { maxUncompressedBytes: xml.length + 10 }),
      ).rejects.toThrow(
        new RangeError(
          `The zip inflates to more than ${xml.length + 10} bytes, the maxUncompressedBytes limit, in b.xml`,
        ),
      );
      await expect(
        read(zip, 64, { maxUncompressedBytes: 2 * xml.length }),
      ).resolves.toHaveLength(2);
    });

    test("with the handler's error", async () => {
      const reader = new ZipReader(() =>
        Promise.reject(new Error("no thanks")),
      );
      void feed(reader, [writeZip([{ path: "a.xml", data: xml }])]).catch(
        () => undefined,
      );
      await expect(withDeadline(reader.done, DEADLINE)).rejects.toThrow(
        "no thanks",
      );
    });

    test("when an entry is opened after the handler's first await", async () => {
      const reader = new ZipReader(async (entry) => {
        await Promise.resolve();
        entry.open();
      });
      void feed(reader, [writeZip([{ path: "a.xml", data: xml }])]).catch(
        () => undefined,
      );
      await expect(withDeadline(reader.done, DEADLINE)).rejects.toThrow(
        "a.xml was opened twice, or after its handler's first await",
      );
    });

    test("when destroyed, with the error given", async () => {
      const reader = new ZipReader(async (entry) => {
        entry.open().resume();
        await new Promise(() => undefined);
      });
      void feed(reader, [writeZip([{ path: "a.xml", data: xml }])]).catch(
        () => undefined,
      );
      reader.destroy(new Error("stopped"));
      await expect(withDeadline(reader.done, DEADLINE)).rejects.toThrow(
        "stopped",
      );
    });
  });

  test.each([
    ["an entry is opened and never read", "stall", undefined],
    ["the handler never settles", "hang", undefined],
    ["the handler of an entry it reads past never settles", "hang", 12],
  ] as const)(
    "destroy settles the reader when %s",
    async (_when, how, method) => {
      const reader = new ZipReader(async (entry) => {
        if (how === "stall") {
          entry.open();
        }
        await new Promise(() => undefined);
      });
      const zip = writeZip([
        { path: "a.xml", data: xml, methodNumber: method },
      ]);
      void feed(reader, [zip]).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 20));
      reader.destroy(new Error("stopped"));
      await expect(withDeadline(reader.done, DEADLINE)).rejects.toThrow(
        "stopped",
      );
    },
  );

  test("acknowledges the writes waiting when it reaches the end", async () => {
    // the whole zip is taken in one write; one more comes while the entry is
    // handled, and waits, as the reader needs no more bytes
    let trailing: Promise<void> | undefined;
    const reader = new ZipReader(() => {
      trailing = feed(reader, [text("bytes after the zip")]);
      return Promise.resolve();
    });
    reader.write(writeZip([{ path: "a.xml", data: xml }]), () => undefined);

    await withDeadline(reader.done, DEADLINE);
    expect(trailing).toBeDefined();
    await expect(
      withDeadline(trailing ?? Promise.resolve(), DEADLINE),
    ).resolves.toBeUndefined();
  });

  test("holds writes back while an entry's reader is slow", async () => {
    const data = randomBytes(1024 * 1024);
    let release: () => void = () => undefined;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let received = 0;
    const reader = new ZipReader(async (entry) => {
      const bytes = entry.open();
      await released;
      for await (const chunk of bytes) {
        received += (chunk as Buffer).length;
      }
    });

    let taken = 0;
    const pieces = chunks(writeZip([{ path: "big.bin", data }]), 1024);
    const fed = (async () => {
      for (const piece of pieces) {
        await new Promise<void>((resolve) => {
          reader.write(piece, () => {
            taken += piece.length;
            resolve();
          });
        });
      }
      reader.end();
    })();

    await new Promise((resolve) => setTimeout(resolve, 100));
    // a stream's buffers, not the whole entry
    expect(taken).toBeLessThan(128 * 1024);
    release();
    await withDeadline(Promise.all([fed, reader.done]), DEADLINE);
    expect(received).toBe(data.length);
  });

  test("reads every fixture as its central directory says", async () => {
    const { unzipSync } = await import("fflate");
    for (const name of [
      "big.xlsx",
      "empty_cell_order.xlsx",
      "import.xlsx",
      "richtext.xlsx",
    ]) {
      const bytes = readFileSync(fixture(name));
      const truth = Object.entries(unzipSync(bytes)).map(([path, data]) => ({
        path,
        data,
      }));
      expect(digest(await read(bytes)), name).toStrictEqual(digest(truth));
    }
  });
});
