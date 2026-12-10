# Code Audit Report: excel-row-stream 3.0 (MM-1243)

**Scope:** standard audit across all six dimensions, using the `code-audit` skill.
**Audited:** commit `13f0b04` on `v/mm-1243-excel-row-stream-qa-audit-and-fixes-2026-12-09`, "QA audit: new XML parser, numfmt, compiled dates and tests (MM-1243)".
**Date:** 2026-12-10

> Line numbers refer to commit `13f0b04`. The checkout was switched to `main` (2.0.0) during the audit, so open the files on the branch to follow the references.

Every finding below was reproduced against a build of `13f0b04`. Repro scripts are listed at the end.

---

## Executive Summary

- **Overall health score: 8 / 10 (B+).** This is a carefully engineered streaming parser. It has strict typing, ~99.7% coverage, property-based and differential tests, a real-world corpus, type-checked docs and verified packaging. All tooling passes cleanly.
- **Critical issues: 0. High: 2. Medium: 5. Low: 10.**
- **Top 3 priorities:**
  1. **A zero-length chunk hangs the stream forever** (High). It's a one-line fix plus a test.
  2. **There are no resource limits on untrusted input** (High). A 250 KiB upload wrote 98 MiB to the temp dir (404:1), even for a sheet `matchSheet` rejects.
  3. **Some input is silently mis-read:** a missing shared-strings part makes every text cell `""`, and LibreOffice's uppercase `HH:MM` times skip the add-seconds rewrite (Medium).

### Tooling results

| Check                                    | Result                                                                              |
| ---------------------------------------- | ----------------------------------------------------------------------------------- |
| `vitest run --coverage`                  | 429 / 429 passed (15 files, 6.1 s)                                                  |
| Coverage                                 | 99.65% statements, 96.82% branches, 98.68% functions, 99.73% lines (thresholds met) |
| `tsc` (lib + tests)                      | clean                                                                               |
| `eslint` (strictTypeChecked + stylistic) | 0 problems                                                                          |
| `prettier --check`                       | clean                                                                               |
| `build` + `publint --strict` + `attw`    | clean; ESM and CJS both load and parse a fixture                                    |
| Docs examples type-check                 | 7 examples in README.md and UPGRADING.md pass                                       |
| `npm audit` (prod and dev)               | 0 vulnerabilities                                                                   |

---

## Findings by Category

### Architecture & Design

**Strengths:** the module boundaries are clean. `workbook.ts` orchestrates the zip, `parts.ts` reads the workbook-level parts, `worksheet.ts` gives cells their meaning, `xml.ts` tokenizes, and `format.ts` with `dates.ts` turns numbers into values. The public API is small (`index.ts`), and internal types are stripped with `@internal`. Backpressure runs end to end through `Gate`, and sheets are spooled to disk only when their dependencies come later in the zip.

#### 🟡 Medium Priority

- **The workbook orchestration is one 200-line closure with 12 mutable variables.** See `lib/workbook.ts:90-342`.
  - Impact: the part-ordering rules (`isReady`, `handleSheet`, `finish`) decide whether rows are correct. They can only be tested end to end by building zips, and each new edge case adds to the shared state.
  - Recommendation: extract a pure "part resolver" that answers "can this sheet be parsed now, spooled, or skipped?" from `{ info, rels, styles, sharedStrings }`, and unit-test it directly. Effort: 1-2 days.

#### 🟢 Low Priority

- **unzipper is a heavy dependency with quirks the code has to work around.** It pulls in bluebird, fs-extra, graceful-fs, duplexer2 and node-int64. Workarounds: the `pendingWrite` hack for trailing bytes (`lib/workbook.ts:249-262, 304-316`), CRC-32s left unchecked for data-descriptor entries (`lib/workbook.ts:58-62`), and the empty-write hang below.
  - Recommendation (long-term): evaluate a lean streaming unzip on `node:zlib`, or vendor a minimal local-header reader. Effort: more than 5 days.
- **The hand-rolled XML tokenizer is a long-term maintenance risk.** See `lib/xml.ts` (977 lines). It's a justified performance choice, and differential tests against htmlparser2 mitigate it well.
  - Recommendation: keep the differential and property suites as required CI gates, and note in a module comment that any tokenizer change needs a nightly property run.

### Code Quality

#### 🔴 High Priority

- **A zero-length chunk written to the parser hangs it forever, with no error.** See `lib/workbook.ts:282-317`.
  - Repro: `pipeline(Readable.from([Buffer.alloc(0), file]), createExcelParserStream(...), sink)` never settles. The same happens with an empty chunk anywhere before the end of the zip. An empty chunk after the zip's end is fine.
  - Root cause: `write()` passes the chunk to `unzip.write(chunk, cb)`. unzipper's `PullStream._write` acknowledges a write only after it pulls bytes from it, so an empty chunk is never acknowledged. Confirmed directly against unzipper.
  - Impact: a request in an upload server hangs, holding the socket and any spooled temp files. Empty chunks do occur with `Readable.fromWeb(fetch().body)`, multipart parsers and custom transforms.
  - Recommendation: add `if (chunk.length === 0) { callback(); return; }` at the top of `write()`. This was verified: all cases settle with the guard. Add a regression test, and add empty and 1-byte chunks to the chunking helper (`tests/support/xlsx.ts:259`). Effort: under 1 hour.

#### 🟡 Medium Priority

- **A missing shared-strings part silently turns every text cell into `""`.** See `lib/worksheet.ts:66-69` and `lib/workbook.ts:158`.
  - Repro: the rels declare `sharedStrings.xml` but the zip doesn't contain it. The result is `[["", ""]]` instead of an error. Spooled sheets are parsed with `sharedStrings ?? []`.
  - Impact: silent data loss. This goes against the 3.0 stance of failing loudly instead of losing rows, which UPGRADING.md states.
  - Recommendation: in `finish()`, fail if `rels.sharedStrings` was declared but never parsed, and fail if a `t="s"` cell is read when `sharedStrings` is undefined. Decide deliberately whether an out-of-range index stays `""` (it's tested on purpose in `tests/cells.test.ts:72`) or becomes `null`. Effort: 2-4 hours.
- **`alwaysAddSecondsToCustomTimeFormat` is case-sensitive, rewrites only the first match, and also rewrites quoted literals.** See `lib/helpers.ts:3-14`.
  - Repro: `h:mm` gives `"12:15:01"`, while `HH:MM` gives `"12:15"` for the same value. Writing `"Start "h:mm" end "h:mm` rewrites only the first time.
  - Impact: LibreOffice writes uppercase codes (the fixtures show `DD/MM/YYYY` and `GENERAL`), so identical data gives different strings depending on which app saved the file.
  - Recommendation: rewrite at the token level with numfmt's `tokenize`, which `dates.ts` already uses. Match `DATETIME` tokens without regard to case, and skip `STRING` and `ESCAPED` tokens. Add uppercase cases to `tests/units.test.ts:98`. Effort: about half a day.
- **The cyclomatic complexity hotspots are big.** These were found with the ESLint `complexity` rule at a threshold of 12:
  - `compileDateFormat` at `lib/dates.ts:169`: complexity 56, 234 lines
  - `XmlParser#scanTag` at `lib/xml.ts:820`: complexity 39, 125 lines
  - the compiled formatter at `lib/dates.ts:334`: complexity 30
  - `XmlParser#simpleTag` at `lib/xml.ts:624`: complexity 27
  - `cellValue` at `lib/worksheet.ts:64`: complexity 17
  - `handleEntry` at `lib/workbook.ts:194`: complexity 15
  - Impact: high review cost and a risk of regressions. The tokenizer functions are acceptable as hot paths. `compileDateFormat` isn't a hot path; it runs once per format code.
  - Recommendation: split `compileDateFormat` into stages: tokens to pieces, minute/month disambiguation, and a table of piece writers. Leave the XML hot paths alone, but add complexity budgets as ESLint warnings so they don't grow. Effort: 1-2 days.

#### 🟢 Low Priority

- **Options aren't validated.** See `lib/index.ts:16-20` and `lib/workbook.ts:90-96`. `matchSheet: "Orders"` (from JS callers or config) fails late with `TypeError: sheetPattern.test is not a function`, and an undefined value fails with `Cannot read properties of undefined (reading 'global')`.
  - Recommendation: throw an explicit `TypeError` from the factory. Effort: under 1 hour.
- **Input that isn't a zip at all gets unzipper's raw error**, such as `invalid signature: 0x6e2c6469` for an uploaded CSV. See `lib/workbook.ts:283-302`, which already sniffs OLE2.
  - Recommendation: also check for `PK\x03\x04` and say "not an xlsx (zip) file". Effort: under 1 hour.
- **`Number()` coerces some text in numeric cells.** See `lib/format.ts:39` and `lib/format.ts:190`. `"0x10"` becomes `16`, `"0b11"` becomes `3`, and `"Infinity"` becomes `Infinity`, while UPGRADING.md says text in a numeric cell is returned as text.
  - Recommendation: check against a strict decimal-number pattern before calling `Number()`. Effort: 1 hour.
- **Hidden and very-hidden sheets are parsed, and this isn't documented.** See `lib/parts.ts:84-93`, which ignores `state`. With `/.*/`, callers get rows from hidden lookup sheets.
  - Recommendation: document it, or add an `includeHiddenSheets` option. Effort: 1-2 hours.
- **The hours are taken `% 60`.** See `lib/dates.ts:352`, `Math.floor(time / 60 / 60) % 60`. It's harmless because `time < 86400`, but it reads like a copy slip. Use no modulo, or `% 24`.
- **`WorkBook*` and `Workbook*` naming is mixed.** See `lib/types.ts:27-54` and `lib/parts.ts` versus `WorkbookStreamOptions` and `createExcelWorkbookStream`. Settle on `Workbook*` for internal types.
- **`addSecondsToTimeFormats` mutates its argument and returns it.** See `lib/helpers.ts:6-14`. Return a new map to keep the helpers pure.
- **Some production code exists only for tests.** `XmlAttributes.toObject()` (`lib/xml.ts:200`) and `XmlParserOptions.allText` (`lib/xml.ts:291`) are used only by tests. That's acceptable because they're internal; mark them `@internal` or move them to a test subclass.

### Security

**Strengths:**

- No DTD or entity expansion, so XXE and billion-laughs attacks don't apply; this is tested with POI's `poc-xmlbomb.xlsx`.
- Zip entry paths never reach the filesystem: spooled files use counter names inside a `mkdtemp` directory with mode 0700.
- Header keys can't cause prototype pollution (`lib/compose.ts:40-46`, `lib/xml.ts:204`).
- CRC-32 verification, Excel's row and column limits, and duplicate-part rejection are in place.
- There are 0 known dependency vulnerabilities.

#### 🔴 High Priority

- **There are no limits on decompressed size, so zip bombs can exhaust the temp disk or memory.**
  - Disk: see `lib/workbook.ts:187-191` and `lib/spool.ts:16-22`. A sheet that comes before `workbook.xml` is spooled in full, even if `matchSheet` would reject it, because its name isn't known yet.
  - Measured: a **250 KiB** zip wrote **98 MiB** to `os.tmpdir()`, a 404:1 ratio, and produced 0 rows. Deflate can reach about 1000:1, so a 25 MB upload can write 10-25 GB.
  - Memory: shared strings are unbounded (`lib/parts.ts:264-301`). So are a single `<v>` or `<t>` text (`lib/worksheet.ts:141-143`) and a tag split across chunks (`lib/xml.ts:412-418`).
  - Impact: the README promotes parsing uploads. A single small request can fill the disk or trigger an out-of-memory crash on a shared host (OWASP API4: unrestricted resource consumption).
  - Recommendation: add options such as `maxUncompressedBytes`, `maxSpoolBytes` and `maxSharedStrings`. Count bytes in the existing `verified()` transform, which every entry already passes through, and fail with a clear error. Also add a "Limits" section to the README covering untrusted input. Effort: 1-2 days.

#### 🟢 Low Priority

- **CI hardening.** The workflows have no `permissions:` block, so they get the repo's default token permissions, and actions are pinned by tag rather than SHA. See `.github/workflows/node.js.yml` and `.github/workflows/properties-nightly.yml`.
  - Recommendation: add `permissions: contents: read` and pin actions to commit SHAs. Effort: under 1 hour.

### Performance

**Strengths:**

- per-format value caches with hit-rate eviction (`lib/format.ts:150-222`)
- compiled date formats checked against numfmt (`lib/dates.ts`)
- an attribute scanner that allocates nothing (`lib/xml.ts:150-217`)
- linear-time tokenizing, which is tested
- real backpressure
- a reproducible benchmark (`npm run bench`)

#### 🟡 Medium Priority

- **Sheets that come before the workbook part are always spooled.** See `lib/workbook.ts:171-192`. The data is written to disk and read back, even for sheets that will be skipped. Excel's order avoids this, but streaming writers and repackers often don't.
  - Recommendation: covered by the limits above. Optionally, buffer small sheets in memory up to a threshold before spooling to disk. Effort: about 1 day.

#### 🟢 Low Priority

- **The module-level date-format cache clears completely at 256 entries.** See `lib/format.ts:121-136`. Many concurrent streams with distinct codes could thrash it, and each compile costs about 50 numfmt calls.
  - Recommendation: use a small LRU cache. Effort: 1 hour.

### Testing

**Strengths:**

- 429 tests across 22 test files (6,076 lines)
- coverage thresholds enforced (`vitest.config.mts:12-17`)
- Hegel property tests, with a nightly deep profile
- differential tests against htmlparser2
- snapshot tests against Apache POI and exceljs corpora and Excel's own format tables
- tests for truncation at every offset
- docs and packaging checked in CI

#### 🟡 Medium Priority

- **The chunking scenarios miss the empty-chunk hang.** `chunks()` (`tests/support/xlsx.ts:259-265`) only produces fixed-size, non-empty chunks.
  - Recommendation: add a property that parses each fixture with random chunk sizes, including 0 and 1. It would have caught the High finding. Effort: 2-3 hours.

#### 🟢 Low Priority

- **Several paths have no tests:**
  - a sharedStrings part that the rels declare but the zip lacks
  - uppercase time codes
  - UTF-16 parts. The decoder is hard-coded to UTF-8 (`lib/xml.ts:329`), so a UTF-16 part silently gives 0 rows. ECMA-376 allows UTF-16, though Excel, LibreOffice and Google Sheets all write UTF-8.
  - a write that arrives after the zip's end (`lib/workbook.ts:304-307`). The trailing-bytes test sends the whole tail in one chunk.
  - a `mkdtemp` failure (`lib/spool.ts:39-40`)
  - `dispose` rejecting inside `destroy` (`lib/workbook.ts:335`)
  - Recommendation: add a targeted test for each. For UTF-16, either sniff the BOM or fail explicitly. Effort: about half a day.

### Maintainability

**Strengths:** the README and UPGRADING.md are excellent. They're precise, list every behavior change with "spot it / instead" guidance, and their examples are type-checked in CI. Comments explain the reasoning. Strict TypeScript settings are used, including `noUncheckedIndexedAccess`.

#### 🟡 Medium Priority

- **The release is blocked: `RELEASE.md` is empty (0 bytes) in `13f0b04`.** The `before:release` hook in `.release-it.json` greps it for the version, so `npm run release` will fail. Also, `package.json` still says `2.0.0` while the README and UPGRADING describe 3.0.0. release-it bumps the version, which is fine, but check that the bump is a major one.
  - Recommendation: write the 3.0.0 notes (UPGRADING.md's summary list is a ready start). Effort: 1 hour.

#### 🟢 Low Priority

- **The local `release` script skips two CI checks.** It doesn't run `compile` (type-checking tests) or `format`. See `package.json` scripts.
  - Recommendation: run the same sequence as CI. Effort: 10 minutes.

---

## Prioritized Action Plan

### 1. Quick wins (under 1 day)

1. Guard against empty chunks in `write()` and add a regression test. **(High)**
2. Fail on declared-but-missing shared strings and on `t="s"` cells read without a table.
3. Validate options eagerly, and give a friendly "not a zip" error for non-zip input.
4. Use a strict number check in place of bare `Number()` for numeric-cell text.
5. Write RELEASE.md for 3.0.0, and align the `release` script with CI.
6. Harden CI with `permissions:` and SHA-pinned actions.
7. Fix the `% 60` hours slip, and document hidden-sheet behavior.

### 2. Medium-term (1-5 days)

1. Add resource limits (`maxUncompressedBytes`, `maxSpoolBytes`, `maxSharedStrings`) and a README section on untrusted input. **(High)**
2. Rewrite add-seconds at the token level, without regard to case.
3. Add a random-chunking property test that includes 0- and 1-byte chunks.
4. Extract the workbook part-ordering decisions into a pure, unit-tested module.
5. Decompose `compileDateFormat`.
6. Handle UTF-16 parts by sniffing the BOM, or fail explicitly.

### 3. Long-term (more than 5 days)

1. Re-evaluate unzipper in favor of a lean streaming unzip on `node:zlib`. That would remove four workarounds and verify data-descriptor CRCs.
2. Keep the hand-rolled XML tokenizer under required differential and property gates, with complexity budgets.

---

## Metrics

- **Files analyzed:** 13 source files (2,825 lines), all read in full; 22 test files (6,076 lines) surveyed; CI, packaging and release config
- **Lines of code:** 2,825 in `lib/`; 6,076 in tests
- **Test coverage:** 99.65% statements, 96.82% branches, 98.68% functions, 99.73% lines
- **Complexity hotspots:** 8 functions above complexity 12, and 4 functions over 80 lines
- **Dependencies:** 2 runtime (numfmt, unzipper, plus unzipper's 5 transitive dependencies); 0 known vulnerabilities

## Verification notes

- Repro scripts live in the session scratchpad at `/private/tmp/claude-501/s/642966965808/scratchpad/audit/`; that folder isn't permanent.
  - `t-repro2.mjs`: the empty-chunk hang
  - `t-repro1.mjs`: shared strings, options, UTF-16, number coercion and the time-format cases
  - `repro4.mjs`: spool amplification
  - `repro5.mjs`: 400 randomized destroy points
- One suspicion was checked and **not** confirmed: a temp-directory leak when the stream is destroyed mid-spool. 400 randomized runs left 0 directories behind, so it's not reported.

---

## Resolution (2026-12-10)

Each finding became a Linear ticket under MM-1243. All but MM-1332 are fixed in the working tree of this branch, not yet committed. Each fix has unit tests and a Hegel property; MM-1322 and MM-1329 change only docs and CI, so there is nothing to fuzz.

| Ticket  | Finding                                       | Fix                                                                                                                                   |
| ------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| MM-1316 | A zero-length chunk hangs the stream          | `write()` acknowledges empty chunks; the round-trip property draws chunk sizes that include 0 and 1                                   |
| MM-1317 | No limit on decompressed size                 | `maxUncompressedBytes` counts every part, read or drained, and fails with a `RangeError`; README "Untrusted files"                    |
| MM-1318 | Missing shared strings give `""`              | A shared string cell with no table fails, naming the cell; `exceljs/missing-bits.xlsx` moved to the files that fail                   |
| MM-1319 | Add-seconds misses `HH:MM` and later sections | Token-level rewrite with numfmt's tokenizer: any case, every section, quoted and escaped text left alone; no longer mutates its input |
| MM-1320 | Part-ordering rules in one closure            | `lib/plan.ts`: pure `partKind`, `isReady`, `sheetAction`; the property checks the spooled set against a model of the zip order        |
| MM-1321 | `compileDateFormat` complexity 56             | A `Reader` class, `dateSection` and `matchesReference`; ESLint budgets: complexity 20, depth 4, 240 lines; the hot path is exempted   |
| MM-1322 | Release blocked by an empty RELEASE.md        | 3.0.0 notes; `npm run check` is what CI and `release` both run                                                                        |
| MM-1323 | Small early sheets go to disk                 | The spool keeps sheets in memory up to 8 MiB in all, then files                                                                       |
| MM-1324 | Cryptic option and non-zip errors             | Options checked up front with a `TypeError`; "isn't a zip" error from the first four bytes, however the input is cut                  |
| MM-1325 | `Number()` reads hex, binary and `Infinity`   | Only finite decimal text is a number                                                                                                  |
| MM-1326 | Hidden sheets undocumented                    | Documented under `matchSheet`; the model draws sheet states                                                                           |
| MM-1327 | UTF-16 parts give no rows                     | Encoding sniffed from the BOM or `<?`; UTF-16LE/BE decoded across chunks; a UTF-8 BOM dropped                                         |
| MM-1328 | Hygiene                                       | `% 60` dropped; `WorkBook*` renamed `Workbook*`; test-only XML API marked `@internal`                                                 |
| MM-1329 | CI hardening                                  | `permissions: contents: read`; actions pinned to commit SHAs                                                                          |
| MM-1330 | Date-format cache cleared at 256              | An LRU cache                                                                                                                          |
| MM-1331 | Untested failure paths                        | Tests for writes after the zip's end, `mkdtemp` failing and `dispose` rejecting; trailing bytes in the round-trip property            |
| MM-1332 | Replace unzipper                              | Not done: long-term, left in Backlog                                                                                                  |
