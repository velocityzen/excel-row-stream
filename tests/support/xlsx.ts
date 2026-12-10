import {
  strToU8,
  Zip,
  ZipDeflate,
  ZipPassThrough,
  zipSync,
  type Zippable,
} from "fflate";
import { fileURLToPath } from "node:url";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  createExcelParserStream,
  type RowWithValues,
} from "../../lib/index.js";
import type { WorkbookStreamOptions } from "../../lib/types.js";

export function fixture(name: string): string {
  return fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url));
}

export function escapeXml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

const MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const RELATIONSHIPS =
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

export interface SheetSpec {
  name: string;
  /** the content of <sheetData> */
  data: string;
  /** zip path, `xl/worksheets/sheet<n>.xml` by default */
  path?: string;
  /** the relationship target, `worksheets/sheet<n>.xml` by default */
  target?: string;
  /** the sheet's `state`, such as `hidden`; none by default */
  state?: string;
}

export interface WorkbookSpec {
  sheets: SheetSpec[];
  /** the content of <sst>, or a list of plain strings; omitted: no part */
  sharedStrings?: string | string[];
  /** the whole styles.xml; omitted: one General cell format; null: no part */
  styles?: string | null;
  /** the date1904 attribute: true writes "1" */
  date1904?: boolean | string;
  /** reorders the zip entries */
  order?: (paths: string[]) => string[];
  /** extra XML wrapped around every tag name, such as "x:" */
  prefix?: string;
}

export interface ZipOptions {
  /** reorders the zip entries */
  order?: (paths: string[]) => string[];
  /** each entry's compression level, 6 by default; 0 stores it */
  level?: (path: string) => 0 | 6;
  /**
   * write each entry as a stream, with its sizes in a data descriptor after
   * the data rather than in its header, as streaming zip writers do
   */
  descriptors?: boolean;
  /** each entry's encoding, UTF-8 without a byte order mark by default */
  encoding?: (path: string) => PartEncoding;
}

/** How a part's text is written: UTF-8 or UTF-16, with a byte order mark or not. */
export type PartEncoding =
  "utf8" | "utf8-bom" | "utf16le" | "utf16le-bom" | "utf16be" | "utf16be-bom";

export const PART_ENCODINGS: readonly PartEncoding[] = [
  "utf8",
  "utf8-bom",
  "utf16le",
  "utf16le-bom",
  "utf16be",
  "utf16be-bom",
];

/**
 * The bytes of text in an encoding. UTF-16 without a byte order mark is told
 * by the `<?` it starts with, so the text should start with one.
 */
export function encodeText(text: string, encoding: PartEncoding): Buffer {
  const bom = encoding.endsWith("-bom") ? "\uFEFF" : "";
  if (encoding.startsWith("utf8")) {
    return Buffer.from(bom + text, "utf8");
  }
  const bytes = Buffer.from(bom + text, "utf16le");
  return encoding.startsWith("utf16be") ? bytes.swap16() : bytes;
}

export function styles({
  numFmts = {},
  cellXfs = [0],
}: {
  numFmts?: Record<number, string>;
  cellXfs?: number[];
} = {}): string {
  const formats = Object.entries(numFmts)
    .map(
      ([id, code]) =>
        `<numFmt numFmtId="${id}" formatCode="${escapeXml(code)}"/>`,
    )
    .join("");

  return (
    `<?xml version="1.0" encoding="UTF-8"?><styleSheet xmlns="${MAIN}">` +
    `<numFmts>${formats}</numFmts>` +
    `<cellStyleXfs><xf numFmtId="0"/></cellStyleXfs>` +
    `<cellXfs>${cellXfs.map((id) => `<xf numFmtId="${id}"/>`).join("")}</cellXfs>` +
    `<dxfs><dxf><numFmt numFmtId="${cellXfs[0] ?? 0}" formatCode="0.000"/></dxf></dxfs>` +
    `</styleSheet>`
  );
}

/** Builds an xlsx in memory, in Excel's part order unless `order` says otherwise. */
export function buildWorkbook(spec: WorkbookSpec): Uint8Array {
  return zipParts(buildParts(spec), { order: spec.order });
}

/** The XML of each part of the workbook, by zip path. */
export function buildParts(spec: WorkbookSpec): Map<string, string> {
  const sheets = spec.sheets.map((sheet, i) => ({
    ...sheet,
    id: `rId${i + 1}`,
    path: sheet.path ?? `xl/worksheets/sheet${i + 1}.xml`,
    target: sheet.target ?? `worksheets/sheet${i + 1}.xml`,
  }));
  const state = (sheet: SheetSpec) =>
    sheet.state === undefined ? "" : ` state="${escapeXml(sheet.state)}"`;

  const relationships = sheets.map(
    (sheet) =>
      `<Relationship Id="${sheet.id}" Type="${RELATIONSHIPS}/worksheet" Target="${escapeXml(sheet.target)}"/>`,
  );

  const parts = new Map<string, string>();
  parts.set(
    "xl/workbook.xml",
    `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="${MAIN}" xmlns:r="${RELATIONSHIPS}">` +
      (spec.date1904 === undefined || spec.date1904 === false
        ? ""
        : `<workbookPr date1904="${spec.date1904 === true ? "1" : spec.date1904}"/>`) +
      `<sheets>${sheets
        .map(
          (sheet, i) =>
            `<sheet name="${escapeXml(sheet.name)}" sheetId="${i + 1}"${state(sheet)} r:id="${sheet.id}"/>`,
        )
        .join("")}</sheets></workbook>`,
  );

  if (spec.styles !== null) {
    relationships.push(
      `<Relationship Id="rIdStyles" Type="${RELATIONSHIPS}/styles" Target="styles.xml"/>`,
    );
  }

  if (spec.sharedStrings !== undefined) {
    relationships.push(
      `<Relationship Id="rIdStrings" Type="${RELATIONSHIPS}/sharedStrings" Target="sharedStrings.xml"/>`,
    );
  }

  parts.set(
    "xl/_rels/workbook.xml.rels",
    `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relationships.join("")}</Relationships>`,
  );

  const prefixed = (xml: string) =>
    spec.prefix === undefined
      ? xml
      : xml.replace(/<(\/?)([a-zA-Z]+)([ />])/g, `<$1${spec.prefix}$2$3`);

  for (const sheet of sheets) {
    parts.set(
      sheet.path,
      prefixed(
        `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="${MAIN}"><sheetData>${sheet.data}</sheetData></worksheet>`,
      ),
    );
  }

  if (spec.styles !== null) {
    parts.set("xl/styles.xml", spec.styles ?? styles());
  }

  if (spec.sharedStrings !== undefined) {
    const items =
      typeof spec.sharedStrings === "string"
        ? spec.sharedStrings
        : spec.sharedStrings
            .map((text) => `<si><t>${escapeXml(text)}</t></si>`)
            .join("");
    parts.set(
      "xl/sharedStrings.xml",
      prefixed(
        `<?xml version="1.0" encoding="UTF-8"?><sst xmlns="${MAIN}">${items}</sst>`,
      ),
    );
  }

  return parts;
}

/** A part's bytes in an encoding, its XML declaration saying which. */
export function encodePart(xml: string, encoding: PartEncoding): Uint8Array {
  if (encoding === "utf8") {
    return strToU8(xml);
  }
  return encodeText(
    encoding.startsWith("utf16")
      ? xml.replace('encoding="UTF-8"', 'encoding="UTF-16"')
      : xml,
    encoding,
  );
}

export function zipParts(
  parts: Map<string, string>,
  {
    order,
    level = () => 6,
    descriptors = false,
    encoding = () => "utf8",
  }: ZipOptions = {},
): Uint8Array {
  const paths = order ? order([...parts.keys()]) : [...parts.keys()];
  const entries = paths.flatMap((path) => {
    const xml = parts.get(path);
    if (xml === undefined) {
      return [];
    }
    return [{ path, data: encodePart(xml, encoding(path)) }];
  });

  if (!descriptors) {
    const zippable: Zippable = {};
    for (const { path, data } of entries) {
      zippable[path] = [data, { level: level(path) }];
    }
    return zipSync(zippable);
  }

  const out: Uint8Array[] = [];
  const zip = new Zip((error, data) => {
    if (error) {
      throw error;
    }
    out.push(data);
  });

  for (const { path, data } of entries) {
    const compression = level(path);
    const file =
      compression === 0
        ? new ZipPassThrough(path)
        : new ZipDeflate(path, { level: compression });
    zip.add(file);
    file.push(data, true);
  }
  zip.end();

  return Buffer.concat(out);
}

/** Puts every worksheet before the workbook's other parts, as Excel does. */
export function sheetsFirst(paths: string[]): string[] {
  const sheets = paths.filter((path) => path.startsWith("xl/worksheets/"));
  return [...sheets, ...paths.filter((path) => !sheets.includes(path))];
}

/**
 * Excel's order: the workbook and its rels, then the sheets, then styles and
 * shared strings, so sheet names are known before the sheets arrive.
 */
export function excelOrder(paths: string[]): string[] {
  const first = ["xl/workbook.xml", "xl/_rels/workbook.xml.rels"];
  const sheets = paths.filter((path) => path.startsWith("xl/worksheets/"));
  return [
    ...first,
    ...sheets,
    ...paths.filter((path) => !first.includes(path) && !sheets.includes(path)),
  ];
}

/** Puts the worksheets after everything else. */
export function sheetsLast(paths: string[]): string[] {
  const sheets = paths.filter((path) => path.startsWith("xl/worksheets/"));
  return [...paths.filter((path) => !sheets.includes(path)), ...sheets];
}

export function row(index: number, cells: string): string {
  return `<row r="${index}">${cells}</row>`;
}

/** Splits a buffer into chunks, to exercise parsing across chunk edges. */
export function chunks(bytes: Uint8Array, size = 64 * 1024): Buffer[] {
  return chunksOf(bytes, [size]);
}

/**
 * Splits a buffer into chunks of the sizes, taken in turn: a size of 0 is an
 * empty chunk, as a source may write. One size at least must be more than 0.
 */
export function chunksOf(
  bytes: Uint8Array,
  sizes: readonly number[],
): Buffer[] {
  if (!sizes.some((size) => size > 0)) {
    throw new RangeError("One chunk size at least must be more than 0");
  }
  const out: Buffer[] = [];
  let start = 0;
  for (let i = 0; start < bytes.length; i = (i + 1) % sizes.length) {
    const size = sizes[i] ?? 0;
    out.push(Buffer.from(bytes.subarray(start, start + size)));
    start += size;
  }
  return out;
}

/** About the most writes `fitChunkSizes` lets one input take. */
export const MAX_WRITES = 20_000;

/**
 * The chunk sizes, scaled up by a whole factor when cutting `length` bytes
 * with them would take more than about `maxWrites` writes. Empty chunks stay
 * empty and the pattern stays the same. A 130 KB file cut a byte at a time
 * makes 130,000 trips through zlib's thread pool, seconds on a busy machine
 * with no row to show, and finds nothing a small file cut the same way
 * doesn't.
 */
export function fitChunkSizes(
  sizes: readonly number[],
  length: number,
  maxWrites = MAX_WRITES,
): readonly number[] {
  const perRound = sizes.reduce((sum, size) => sum + size, 0);
  if (perRound === 0) {
    return sizes; // chunksOf rejects these
  }
  const writes = Math.ceil(length / perRound) * sizes.length;
  if (writes <= maxWrites) {
    return sizes;
  }
  const scale = Math.ceil(writes / maxWrites);
  return sizes.map((size) => size * scale);
}

export async function parseBytes(
  bytes: Uint8Array,
  options: Partial<WorkbookStreamOptions> = {},
  chunkSize?: number,
): Promise<RowWithValues[]> {
  const rows: RowWithValues[] = [];
  await pipeline(
    Readable.from(chunks(bytes, chunkSize)),
    createExcelParserStream({ matchSheet: /.*/, ...options }),
    new Writable({
      objectMode: true,
      write(row: RowWithValues, _encoding, callback) {
        rows.push(row);
        callback();
      },
    }),
  );
  return rows;
}

export function values(rows: RowWithValues[]): unknown[][] {
  return rows.map((row) => row.values);
}

/** Rejects if `promise` doesn't settle within `ms`. */
export async function withDeadline<T>(
  promise: Promise<T>,
  ms: number,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`did not settle within ${ms} ms`));
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Runs `work` and rejects once `ms` pass without it calling `progress`. The
 * deadline moves with each call, so work that is slow but keeps going, such
 * as a large file fed a byte at a time to a slow runner, settles; only work
 * that stops fails.
 */
export async function withProgressDeadline<T>(
  work: (progress: () => void) => Promise<T>,
  ms: number,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  let stall: (error: Error) => void = () => undefined;
  const stalled = new Promise<never>((_, reject) => {
    stall = reject;
  });
  const progress = (): void => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      stall(new Error(`did not settle: no progress for ${ms} ms`));
    }, ms);
  };

  progress();
  try {
    return await Promise.race([work(progress), stalled]);
  } finally {
    clearTimeout(timer);
  }
}
