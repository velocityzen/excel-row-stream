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
            `<sheet name="${escapeXml(sheet.name)}" sheetId="${i + 1}" r:id="${sheet.id}"/>`,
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

export function zipParts(
  parts: Map<string, string>,
  { order, level = () => 6, descriptors = false }: ZipOptions = {},
): Uint8Array {
  const paths = order ? order([...parts.keys()]) : [...parts.keys()];
  const entries = paths.flatMap((path) => {
    const xml = parts.get(path);
    return xml === undefined ? [] : [{ path, data: strToU8(xml) }];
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
  const out: Buffer[] = [];
  for (let start = 0; start < bytes.length; start += size) {
    out.push(Buffer.from(bytes.subarray(start, start + size)));
  }
  return out;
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
