# Workbooks from other projects

These workbooks come from the test suites of two other xlsx readers, copied
unchanged. They were picked from 423 files: every one of those was parsed and
its cells compared with what exceljs read, and these are the ones that cover
something the generated tests in `tests/support` and `tests/properties` don't:

- workbooks saved by Excel, Excel Online, LibreOffice, Google Sheets, WPS and
  Access;
- quirks that found bugs here;
- files made to attack a reader;
- files broken by fuzzers.

`tests/corpus.test.ts` reads them. For each workbook it checks:

- its rows in any chunks, against a snapshot in `tests/__snapshots__/corpus`;
- what it is there for;
- for every file that can't be read, the error it fails with.

POI's `*FormatTests.xlsx` tables hold Excel's own text for a value in a
format. The tests compare the parser's number formats with them, and keep the
differences in `tests/__snapshots__/corpus/formats`.

To add a file, copy it in unchanged, add a row below and to the test, and run
`npx vitest run tests/corpus.test.ts` to write its snapshot. Read the snapshot
before you commit it: it says what the parser gives, not what it should.

## Sources

| Folder     | Project                                             | Commit    | License                                     |
| ---------- | --------------------------------------------------- | --------- | ------------------------------------------- |
| `exceljs/` | [exceljs/exceljs](https://github.com/exceljs/exceljs) | `5bed18b` | MIT, in `exceljs/LICENSE`                   |
| `poi/`     | [apache/poi](https://github.com/apache/poi)         | `0d74b63` | Apache 2.0, in `poi/LICENSE` and `poi/NOTICE` |

Each path below is relative to its project's repository at that commit.

## exceljs

| File                                             | From                                | What it tests                                        |
| ------------------------------------------------ | ----------------------------------- | ---------------------------------------------------- |
| `1904.xlsx`                                      | `spec/integration/data/`            | the 1904 date system                                 |
| `chart-sheet.xlsx`                               | `spec/integration/data/`            | a chart sheet among worksheets                       |
| `google-sheets.xlsx`                             | `spec/integration/data/hidden-test/` | Google Sheets as the writer                          |
| `libre-calc-as-excel-2007-365.xlsx`              | `spec/integration/data/hidden-test/` | LibreOffice, saving as Excel 2007–365                |
| `libre-calc-as-office-open-xml-spreadsheet.xlsx` | `spec/integration/data/hidden-test/` | LibreOffice, saving as Office Open XML               |
| `invalid-xml.xlsx`                               | `spec/integration/data/`            | text before a sheet's root element: not well-formed |
| `missing-bits.xlsx`                              | `spec/integration/data/`            | a workbook without its styles and shared strings     |
| `shared_string_with_escape.xlsx`                 | `spec/integration/data/`            | `_x005F_x000D_`, an escaped escape                   |
| `test-issue-1842.xlsx`                           | `spec/integration/data/`            | Excel Online as the writer, an empty sheet           |

## Apache POI

| File                                                                  | From                       | What it tests                                                       |
| --------------------------------------------------------------------- | -------------------------- | ------------------------------------------------------------------- |
| `52575_main.xlsx`                                                     | `test-data/spreadsheet/`   | LibreOffice: an inline string with its text in `<v>`                |
| `60289.xlsx`                                                          | `test-data/spreadsheet/`   | Access: `_x000D_` before a `\r\n` line break                        |
| `64508.xlsx`                                                          | `test-data/spreadsheet/`   | `DD.MM.YYYY`, `#,###,##0`, a shared string cell with `<v/>`         |
| `Booleans.xlsx`                                                       | `test-data/spreadsheet/`   | formulas whose cached result is `FALSE`                             |
| `MalformedSSTCount.xlsx`                                              | `test-data/spreadsheet/`   | LibreOffice: a shared string table with the wrong `count`           |
| `SimpleStrict.xlsx`                                                   | `test-data/spreadsheet/`   | Strict Open XML: other namespaces, ISO 8601 dates                   |
| `XSSFSheet.copyRows.xlsx`                                             | `test-data/spreadsheet/`   | `\r\n` line breaks in text, every kind of cell                      |
| `bug70146.xlsx`                                                       | `test-data/spreadsheet/`   | LibreOffice 25: currency formats with `[$USD]` and `[$HKD $]`       |
| `invalid_cell_reference.xlsx`                                         | `test-data/spreadsheet/`   | a cell reference without its row                                    |
| `stress020.xlsx`                                                      | `test-data/integration/`   | WPS as the writer, Chinese text, `0.00_ ` formats                   |
| `poc-xmlbomb.xlsx`                                                    | `test-data/spreadsheet/`   | an entity expansion bomb in a DTD                                   |
| `xlsx-corrupted.xlsx`                                                 | `test-data/spreadsheet/`   | an external entity (XXE) in a DTD                                   |
| `clusterfuzz-testcase-minimized-POIXSSFFuzzer-5265527465181184.xlsx`  | `test-data/spreadsheet/`   | a workbook whose only sheet is a chart                              |
| `DateFormatTests.xlsx`                                                | `test-data/spreadsheet/`   | Excel's text for date formats                                       |
| `ElapsedFormatTests.xlsx`                                             | `test-data/spreadsheet/`   | Excel's text for elapsed time formats                               |
| `FormatChoiceTests.xlsx`                                              | `test-data/spreadsheet/`   | Excel's text for sections and conditions                            |
| `FormatConditionTests.xlsx`                                           | `test-data/spreadsheet/`   | Excel's text for conditions                                         |
| `GeneralFormatTests.xlsx`                                             | `test-data/spreadsheet/`   | Excel's text for General, which the parser keeps as numbers         |
| `NumberFormatApproxTests.xlsx`                                        | `test-data/spreadsheet/`   | Excel's text for unusual scientific formats                         |
| `NumberFormatTests.xlsx`                                              | `test-data/spreadsheet/`   | Excel's text for number formats                                     |
| `TextFormatTests.xlsx`                                                | `test-data/spreadsheet/`   | text formats, `@`                                                   |

These can't be read, and must fail with an `Error`:

| File                                                                 | From                     | Why                                                   |
| -------------------------------------------------------------------- | ------------------------ | ----------------------------------------------------- |
| `extenxls_pwd123.xlsx`                                               | `test-data/poifs/`       | password-protected: an OLE2 file, not a zip           |
| `duplicate-filename.xlsx`                                            | `test-data/spreadsheet/` | a sheet twice in the zip                              |
| `duplicate-filename-case-insensitive.xlsx`                           | `test-data/spreadsheet/` | a sheet twice, under names that differ in case        |
| `invalid.xlsx`                                                       | `test-data/openxml4j/`   | an empty zip                                          |
| `clusterfuzz-testcase-minimized-POIFuzzer-5040805309710336.xlsx`     | `test-data/spreadsheet/` | a Word document                                       |
| `clusterfuzz-testcase-minimized-POIXSSFFuzzer-6448258963341312.xlsx` | `test-data/spreadsheet/` | a part whose CRC-32 is wrong                          |
| `clusterfuzz-testcase-minimized-XLSX2CSVFuzzer-5025401116950528.xlsx` | `test-data/spreadsheet/` | compressed data that ends early                       |
| `clusterfuzz-testcase-minimized-XLSX2CSVFuzzer-5636439151607808.xlsx` | `test-data/spreadsheet/` | a zip cut short                                       |
| `clusterfuzz-testcase-minimized-XLSX2CSVFuzzer-6594557414080512.xlsx` | `test-data/spreadsheet/` | a zip that doesn't start with an entry                |
