// Loads the built package the way a consumer would: through the exports map,
// with Node's own ESM and CommonJS loaders, and parses a fixture with each.
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const fixture = new URL("../tests/fixtures/date1904.xlsx", import.meta.url)
  .pathname;

const builds = {
  esm: await import("excel-row-stream"),
  cjs: require("excel-row-stream"),
};

const expectedExports = [
  "createExcelParserStream",
  "createRowToRowAsObjectStream",
  "createRowToRowWithColumnsStream",
  "createThrowIfEmptyStream",
  "parseExcelRows",
];

for (const [name, build] of Object.entries(builds)) {
  const missing = expectedExports.filter(
    (key) => typeof build[key] !== "function",
  );
  if (missing.length > 0) {
    throw new Error(`${name} build is missing ${missing.join(", ")}`);
  }

  const rows = [];
  await build.parseExcelRows({
    file: fixture,
    matchSheet: /.*/,
    onRow: (row) => rows.push(row),
  });

  if (rows.length === 0) {
    throw new Error(`${name} build parsed no rows`);
  }
}

console.log(
  `loaded ${Object.keys(builds).length} builds with import and require`,
);
