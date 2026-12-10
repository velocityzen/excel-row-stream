// Throughput benchmarks against the built package: `npm run bench` builds it
// first. Each group parses one workbook, generated in memory, of a given
// shape. A group's first case is its floor: unzipping the workbook and
// parsing every part's XML with this build's parser, for handlers that read
// no attribute and no text. The table shows each case's median time and
// allocation per row, and its time relative to the floor.
//
//   npm run bench -- [--filter <regex>] [--quick] [--save <file>]
//                    [--compare <file>] [--package <path>]
//
// --filter   only cases whose "group / name" matches
// --quick    fewer samples, for a fast look
// --save     write the results as JSON
// --compare  show each case's change against results saved earlier
// --package  benchmark another build of the package, such as an older one:
//            the path of a module that exports createExcelParserStream
import { strToU8, zipSync } from "fflate";
import { readFileSync, writeFileSync } from "node:fs";
import { availableParallelism, loadavg } from "node:os";
import { resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { getHeapStatistics } from "node:v8";
import unzipper from "unzipper";
import { XmlParser } from "../build/esm/xml.js";

const { values: args } = parseArgs({
  options: {
    filter: { type: "string" },
    quick: { type: "boolean", default: false },
    save: { type: "string" },
    compare: { type: "string" },
    package: { type: "string" },
  },
});

const { createExcelParserStream } = args.package
  ? await import(pathToFileURL(resolve(args.package)).href)
  : await import("excel-row-stream");

// ---------------------------------------------------------------------------
// workbooks

const MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const RELS =
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

const escapeXml = (text) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

function columnName(column) {
  let name = "";
  for (let n = column + 1; n > 0; n = Math.floor((n - 1) / 26)) {
    name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  }
  return name;
}

/**
 * An xlsx with one sheet. `cell(row, column)` returns a cell's XML without
 * its reference, or undefined for no cell. `order` is "excel" (the sheet
 * before the styles and shared strings, as Excel writes it, so the parser
 * spools it to disk) or "streamed" (the sheet last).
 */
function workbook({
  rows,
  columns,
  cell,
  strings = [],
  numFmts = {},
  cellXfs = [0],
  order = "streamed",
}) {
  let sheet = "";
  for (let r = 1; r <= rows; r++) {
    let cells = "";
    for (let c = 0; c < columns; c++) {
      const xml = cell(r, c);
      if (xml !== undefined) {
        cells += xml.replace("<c", `<c r="${columnName(c)}${r}"`);
      }
    }
    sheet += `<row r="${r}">${cells}</row>`;
  }

  const parts = {
    "xl/workbook.xml": `<?xml version="1.0"?><workbook xmlns="${MAIN}" xmlns:r="${RELS}"><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${RELS}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${RELS}/styles" Target="styles.xml"/><Relationship Id="rId3" Type="${RELS}/sharedStrings" Target="sharedStrings.xml"/></Relationships>`,
  };
  const sheetPart = {
    "xl/worksheets/sheet1.xml": `<?xml version="1.0"?><worksheet xmlns="${MAIN}"><sheetData>${sheet}</sheetData></worksheet>`,
  };
  const metadata = {
    "xl/styles.xml": `<?xml version="1.0"?><styleSheet xmlns="${MAIN}"><numFmts>${Object.entries(
      numFmts,
    )
      .map(
        ([id, code]) =>
          `<numFmt numFmtId="${id}" formatCode="${escapeXml(code)}"/>`,
      )
      .join(
        "",
      )}</numFmts><cellXfs>${cellXfs.map((id) => `<xf numFmtId="${id}"/>`).join("")}</cellXfs></styleSheet>`,
    "xl/sharedStrings.xml": `<?xml version="1.0"?><sst xmlns="${MAIN}">${strings.join("")}</sst>`,
  };

  const ordered =
    order === "excel"
      ? { ...parts, ...sheetPart, ...metadata }
      : { ...parts, ...metadata, ...sheetPart };
  return zipSync(
    Object.fromEntries(
      Object.entries(ordered).map(([path, xml]) => [path, strToU8(xml)]),
    ),
  );
}

const plain = (i) => `<si><t>text ${i} of the shared strings table</t></si>`;
const rich = (i) =>
  `<si><r><rPr><b/></rPr><t>bold ${i}</t></r><r><t xml:space="preserve"> and plain</t></r><rPh sb="0" eb="1"><t>ふりがな</t></rPh></si>`;

const ROWS = 20_000;
const SHAPES = [
  {
    group: "numbers, General",
    rows: ROWS,
    book: () =>
      workbook({
        rows: ROWS,
        columns: 10,
        cell: (r, c) => `<c><v>${(r * 10 + c) * 1.25}</v></c>`,
      }),
  },
  {
    group: "shared strings",
    rows: ROWS,
    book: (order) =>
      workbook({
        rows: ROWS,
        columns: 10,
        strings: Array.from({ length: 1_000 }, (_, i) => plain(i)),
        cell: (r, c) => `<c t="s"><v>${(r * 10 + c) % 1_000}</v></c>`,
        order,
      }),
    orders: true,
  },
  {
    group: "rich shared strings",
    rows: ROWS,
    book: () =>
      workbook({
        rows: ROWS,
        columns: 10,
        strings: Array.from({ length: 1_000 }, (_, i) => rich(i)),
        cell: (r, c) => `<c t="s"><v>${(r * 10 + c) % 1_000}</v></c>`,
      }),
  },
  {
    group: "inline strings",
    rows: ROWS,
    book: () =>
      workbook({
        rows: ROWS,
        columns: 10,
        cell: (r, c) => `<c t="inlineStr"><is><t>inline ${r} ${c}</t></is></c>`,
      }),
  },
  {
    group: "dates, built-in format",
    rows: ROWS,
    book: () =>
      workbook({
        rows: ROWS,
        columns: 10,
        cellXfs: [0, 14],
        cell: (r, c) => `<c s="1"><v>${40_000 + r + c / 10}</v></c>`,
      }),
  },
  {
    group: "dates, built-in format, 365 distinct days",
    rows: ROWS,
    book: () =>
      workbook({
        rows: ROWS,
        columns: 10,
        cellXfs: [0, 14],
        cell: (r, c) => `<c s="1"><v>${45_000 + ((r * 7 + c) % 365)}</v></c>`,
      }),
  },
  {
    group: "date-times, custom format",
    rows: ROWS,
    book: () =>
      workbook({
        rows: ROWS,
        columns: 10,
        numFmts: { 164: "yyyy-mm-dd h:mm" },
        cellXfs: [0, 164],
        cell: (r, c) => `<c s="1"><v>${40_000 + r + c / 10}</v></c>`,
      }),
  },
  {
    group: "mixed: string, number, date, boolean, formula",
    rows: ROWS,
    book: () =>
      workbook({
        rows: ROWS,
        columns: 10,
        strings: Array.from({ length: 1_000 }, (_, i) => plain(i)),
        cellXfs: [0, 14, 10],
        cell: (r, c) =>
          [
            `<c t="s"><v>${r % 1_000}</v></c>`,
            `<c><v>${r}</v></c>`,
            `<c s="1"><v>${40_000 + r}</v></c>`,
            `<c t="b"><v>${r % 2}</v></c>`,
            `<c s="2"><f>B${r}/100</f><v>${r / 100}</v></c>`,
          ][c % 5],
      }),
  },
  {
    group: "wide rows, 200 cells",
    rows: 1_000,
    book: () =>
      workbook({
        rows: 1_000,
        columns: 200,
        cell: (r, c) => `<c><v>${r + c}</v></c>`,
      }),
  },
  {
    group: "sparse rows, 4 of 100 cells",
    rows: ROWS,
    book: () =>
      workbook({
        rows: ROWS,
        columns: 100,
        cell: (r, c) => (c % 25 === 0 ? `<c><v>${r + c}</v></c>` : undefined),
      }),
  },
];

const FIXTURE = new URL("../tests/fixtures/big.xlsx", import.meta.url);

function chunks(bytes, size = 64 * 1024) {
  const out = [];
  for (let start = 0; start < bytes.length; start += size) {
    out.push(Buffer.from(bytes.subarray(start, start + size)));
  }
  return out;
}

// ---------------------------------------------------------------------------
// cases

async function parse(input, options = {}) {
  let rows = 0;
  await pipeline(
    Readable.from(input),
    createExcelParserStream({ matchSheet: /.*/, ...options }),
    new Writable({
      objectMode: true,
      write(_row, _encoding, callback) {
        rows++;
        callback();
      },
    }),
  );
  return rows;
}

const noop = () => {};

// the parts a parser reads; the rest are drained, which unzipper does
// without inflating them
const PARTS =
  /^xl\/(workbook\.xml|_rels\/workbook\.xml\.rels|styles\.xml|sharedstrings\.xml|worksheets\/[^/]+\.xml)$/i;

/** Unzips the parts a parser reads, and parses them for no-op handlers. */
async function floor(input) {
  const unzip = unzipper.Parse();
  const entries = [];
  unzip.on("entry", (entry) => {
    if (!PARTS.test(entry.path)) {
      entries.push(entry.autodrain().promise());
      return;
    }

    entries.push(
      new Promise((resolve, reject) => {
        const parser = new XmlParser({
          onopentag: noop,
          onclosetag: noop,
        });
        entry.on("data", (chunk) => {
          parser.scan(chunk.toString());
        });
        entry.on("end", () => {
          parser.scanEnd();
          resolve();
        });
        entry.on("error", reject);
      }),
    );
  });
  await pipeline(Readable.from(input), unzip);
  await Promise.all(entries);
}

const groups = [];
// inputs are built when a group first runs, so --filter skips building them
function lazy(build) {
  let value;
  return () => (value ??= build());
}

for (const shape of SHAPES) {
  const orders = shape.orders ? ["streamed", "excel"] : ["streamed"];
  for (const order of orders) {
    const input = lazy(() => chunks(shape.book(order)));
    const group =
      orders.length > 1
        ? `${shape.group}, ${order === "excel" ? "Excel's order: spooled to disk" : "sheet last: streamed"}`
        : shape.group;
    groups.push({
      group,
      n: shape.rows,
      cases: [
        ["floor: unzip and scan", () => floor(input())],
        ["createExcelParserStream", () => parse(input())],
        ...(shape.group === "sparse rows, 4 of 100 cells"
          ? [
              [
                "with dropEmptyCells",
                () => parse(input(), { dropEmptyCells: true }),
              ],
            ]
          : []),
      ],
    });
  }
}

const big = lazy(() => chunks(readFileSync(FIXTURE)));
groups.push({
  group: "tests/fixtures/big.xlsx, 80,000 rows",
  n: 80_000,
  cases: [
    ["floor: unzip and scan", () => floor(big())],
    ["createExcelParserStream", () => parse(big())],
    ["with dropEmptyRows", () => parse(big(), { dropEmptyRows: true })],
  ],
});

// ---------------------------------------------------------------------------
// harness

const gc = globalThis.gc ?? (() => {});
const allocated = () => getHeapStatistics().total_allocated_bytes;
const minSamples = args.quick ? 3 : 7;
const maxSamples = args.quick ? 5 : 30;
const sampleBudgetMs = args.quick ? 300 : 2_000;

function median(sorted) {
  return sorted[Math.floor(sorted.length / 2)];
}

async function measure(run, n) {
  // the previous case's garbage is collected before this one starts, but not
  // between samples: a parse that follows a full collection spools to disk
  // a fifth slower, which no real parse does
  gc();

  // a build that loses rows isn't faster: the parse's rows are counted
  const rows = await run();

  // warm up until the JIT settles a little
  const warmupEnd = performance.now() + (args.quick ? 100 : 500);
  do {
    await run();
  } while (performance.now() < warmupEnd);

  const times = [];
  const bytes = [];
  const budgetEnd = performance.now() + sampleBudgetMs;
  while (
    times.length < minSamples ||
    (times.length < maxSamples && performance.now() < budgetEnd)
  ) {
    const before = allocated();
    const start = performance.now();
    await run();
    times.push(((performance.now() - start) * 1e6) / n);
    bytes.push((allocated() - before) / n);
  }

  times.sort((a, b) => a - b);
  bytes.sort((a, b) => a - b);
  const q1 = times[Math.floor(times.length / 4)];
  const q3 = times[Math.floor((times.length * 3) / 4)];
  return {
    nsPerRow: median(times),
    spread: (q3 - q1) / median(times),
    bytesPerRow: median(bytes),
    samples: times.length,
    rows,
  };
}

const filter = args.filter ? new RegExp(args.filter, "i") : undefined;
const previous = args.compare
  ? JSON.parse(readFileSync(args.compare, "utf8"))
  : {};
const results = {};

const pad = (s, n) => String(s).padEnd(n);
const lpad = (s, n) => String(s).padStart(n);

const load = loadavg()[0];
const cores = availableParallelism();
if (load > cores / 2) {
  console.log(
    `(load average ${load.toFixed(0)} on ${cores} cores: expect noisy numbers)`,
  );
}
if (!globalThis.gc) {
  console.log("(run with --expose-gc to start each case on a clean heap)");
}
if (args.package) {
  console.log(`(benchmarking ${args.package})`);
}

for (const { group, n, cases } of groups) {
  const matches = (name) => !filter || filter.test(`${group} / ${name}`);
  if (!cases.some(([name]) => matches(name))) {
    continue;
  }
  // the floor always runs, so the ratios have something to compare with
  const selected = cases.filter(([name], i) => i === 0 || matches(name));

  console.log(`\n${group} (n = ${n.toLocaleString("en")} rows)`);
  let baseline;
  for (const [name, run] of selected) {
    const r = await measure(run, n);
    const key = `${group} / ${name}`;
    results[key] = r;
    baseline ??= r.nsPerRow;

    const before = previous[key];
    const change = before
      ? `  ${lpad(
          `${r.nsPerRow >= before.nsPerRow ? "+" : ""}${(
            ((r.nsPerRow - before.nsPerRow) / before.nsPerRow) *
            100
          ).toFixed(0)}%`,
          5,
        )} vs saved`
      : "";
    console.log(
      `  ${pad(name, 28)} ${lpad(r.nsPerRow.toFixed(0), 7)} ns/row ` +
        `${lpad(`±${(r.spread * 100).toFixed(0)}%`, 5)}  ` +
        `${lpad((r.nsPerRow / baseline).toFixed(2), 6)}x  ` +
        `${lpad(Math.round(r.bytesPerRow), 7)} B/row${change}`,
    );
    if (typeof r.rows === "number" && r.rows !== n) {
      console.log(`    gave ${r.rows.toLocaleString("en")} rows, not ${n}`);
    }
  }
}

if (args.save) {
  writeFileSync(args.save, `${JSON.stringify(results, null, 2)}\n`);
  console.log(`\nsaved to ${args.save}`);
}
