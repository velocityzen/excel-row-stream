import type { Readable } from "node:stream";
import type {
  WorkbookInfo,
  WorkbookRels,
  WorkbookSharedStrings,
  WorkbookStyles,
} from "./types.js";
import { parseXml, type XmlAttributes } from "./xml.js";

const XSTRING_ESCAPE = /_x([0-9A-Fa-f]{4})_/g;

/**
 * OOXML strings escape characters XML can't hold as `_xHHHH_` (`_x000D_` is a
 * carriage return, and `_x005F_` escapes a literal underscore).
 */
export function decodeXString(text: string): string {
  if (!text.includes("_x")) {
    return text;
  }

  return text.replace(XSTRING_ESCAPE, (_, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  );
}

export function isTrue(value: string | undefined): boolean {
  return value === "1" || value === "true";
}

function relationshipId(attributes: XmlAttributes): string | undefined {
  const id = attributes.get("r:id");
  if (id !== undefined) {
    return id;
  }

  // the relationships namespace under another prefix
  const name = attributes.names().find((name) => name.endsWith(":id"));
  return name === undefined ? undefined : attributes.get(name);
}

/**
 * Turns a relationship target into the zip path it points to: targets are
 * relative to `xl/`, or absolute from the package root, and zip paths compare
 * without case.
 */
export function resolvePartPath(target: string, base = "xl/"): string {
  let decoded = target.replaceAll("\\", "/");
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    // not percent-encoded
  }

  const path = decoded.startsWith("/") ? decoded : base + decoded;
  const segments: string[] = [];
  for (const segment of path.split("/")) {
    if (segment === "" || segment === ".") {
      continue;
    }

    if (segment === "..") {
      segments.pop();
    } else {
      segments.push(segment);
    }
  }

  return segments.join("/").toLowerCase();
}

export function emptyWorkbookStyles(): WorkbookStyles {
  return { formatCodes: new Map(), cellXfs: [] };
}

export async function parseWorkbookInfo(
  source: Readable,
  signal?: AbortSignal,
): Promise<WorkbookInfo> {
  const info: WorkbookInfo = { sheetNames: new Map(), date1904: false };

  await parseXml(
    source,
    {
      onopentag(name, attributes) {
        if (name === "sheet") {
          const id = relationshipId(attributes);
          const sheetName = attributes.get("name");
          if (id !== undefined && sheetName !== undefined) {
            info.sheetNames.set(id, sheetName);
          }
        } else if (name === "workbookPr") {
          info.date1904 = isTrue(attributes.get("date1904"));
        }
      },
    },
    { signal },
  );

  return info;
}

export async function parseWorkbookRels(
  source: Readable,
  signal?: AbortSignal,
): Promise<WorkbookRels> {
  const rels: WorkbookRels = { parts: new Map(), worksheets: new Set() };

  await parseXml(
    source,
    {
      onopentag(name, attributes) {
        if (name !== "Relationship") {
          return;
        }

        const id = attributes.get("Id");
        const target = attributes.get("Target");
        const type = attributes.get("Type") ?? "";
        if (id === undefined || target === undefined) {
          return;
        }

        const path = resolvePartPath(target);
        rels.parts.set(path, id);

        if (type.endsWith("/worksheet")) {
          rels.worksheets.add(path);
        } else if (type.endsWith("/styles")) {
          rels.styles = path;
        } else if (type.endsWith("/sharedStrings")) {
          rels.sharedStrings = path;
        }
      },
    },
    { signal },
  );

  return rels;
}

function toNumberFormatId(value: string | undefined): number {
  const id = Number(value);
  return Number.isInteger(id) && id >= 0 ? id : 0;
}

export async function parseWorkbookStyles(
  source: Readable,
  signal?: AbortSignal,
): Promise<WorkbookStyles> {
  const styles = emptyWorkbookStyles();
  // numFmt also appears in differential formats (dxf), and xf in cell style
  // formats: only the ones in numFmts and cellXfs apply to cells
  let inNumFmts = false;
  let inCellXfs = false;

  await parseXml(
    source,
    {
      onopentag(name, attributes) {
        switch (name) {
          case "numFmts":
            inNumFmts = true;
            break;

          case "cellXfs":
            inCellXfs = true;
            break;

          case "numFmt": {
            const formatCode = attributes.get("formatCode");
            if (inNumFmts && formatCode !== undefined) {
              styles.formatCodes.set(
                toNumberFormatId(attributes.get("numFmtId")),
                formatCode,
              );
            }
            break;
          }

          case "xf":
            if (inCellXfs) {
              styles.cellXfs.push(toNumberFormatId(attributes.get("numFmtId")));
            }
            break;
        }
      },
      onclosetag(name) {
        switch (name) {
          case "numFmts":
            inNumFmts = false;
            break;

          case "cellXfs":
            inCellXfs = false;
            break;
        }
      },
    },
    { signal },
  );

  return styles;
}

/**
 * Collects the text of each string item: plain (`<si><t>`) and rich
 * (`<si><r><t>`) runs are joined, phonetic guides (`<rPh>`) are skipped.
 * Each `<t>` is decoded on its own: an `_xHHHH_` escape can't span runs.
 * `open` says whether the element's text is wanted: a `<t>`'s, outside a
 * phonetic guide.
 */
export function createStringItemCollector() {
  let phonetic = 0;
  let capturing = false;
  let text = "";
  // the text of the `<t>` being read
  let run = "";

  function endRun(): void {
    if (run !== "") {
      text += decodeXString(run);
      run = "";
    }
  }

  return {
    start(): void {
      phonetic = 0;
      capturing = false;
      text = "";
      run = "";
    },
    open(name: string): boolean {
      if (name === "rPh") {
        phonetic++;
      } else if (name === "t" && phonetic === 0) {
        endRun();
        capturing = true;
        return true;
      }
      return false;
    },
    close(name: string): void {
      if (name === "rPh") {
        phonetic = Math.max(0, phonetic - 1);
      } else if (name === "t") {
        endRun();
        capturing = false;
      }
    },
    text(data: string): void {
      if (capturing) {
        run += data;
      }
    },
    end(): string {
      endRun();
      capturing = false;
      return text;
    },
  };
}

export async function parseWorkbookSharedStrings(
  source: Readable,
  signal?: AbortSignal,
): Promise<WorkbookSharedStrings> {
  const strings: WorkbookSharedStrings = [];
  const item = createStringItemCollector();
  let inItem = false;

  await parseXml(
    source,
    {
      onopentag(name) {
        if (name === "si") {
          inItem = true;
          item.start();
          return false;
        }
        return inItem && item.open(name);
      },
      ontext(text) {
        if (inItem) {
          item.text(text);
        }
      },
      onclosetag(name) {
        if (name === "si") {
          inItem = false;
          strings.push(item.end());
        } else if (inItem) {
          item.close(name);
        }
      },
    },
    { signal },
  );

  return strings;
}
