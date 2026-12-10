# 3.0.0

A rewrite of the parser for correct rows, steady memory and files that
always settle. It keeps every export of 2.0.0, with the same names and
types, but some rows contain different values: read the
[upgrade guide](https://github.com/velocityzen/excel-row-stream/blob/main/UPGRADING.md)
before you upgrade.

## Breaking changes

- `row.index` is the row's number in the sheet, not a count of the rows
  emitted so far.
- Boolean cells are `true` and `false`; ISO date cells are the date as
  stored; text in a numeric cell, and a number written in hex or as
  `Infinity`, is returned as text.
- Numbers are formatted with numfmt in place of ssf: built-in date formats
  show four-digit years, and General numbers from LibreOffice are numbers.
- Line breaks in text are `\n`.
- `createRowToRowWithColumnsStream` takes its header from the first row it
  receives.
- `alwaysAddSecondsToCustomTimeFormat` adds seconds to every time in a
  format, in any case and every section.
- Options are checked when the stream is made: a wrong one throws a
  `TypeError`.
- Files that hung or crashed fail with an `Error`, and so do files that
  aren't workbooks, and a shared string cell whose workbook has no shared
  strings part.
- Node.js 22.12 is the minimum, and the package has an `exports` map.

## New

- `maxUncompressedBytes` bounds the bytes a file can inflate to, for files
  from users: see "Untrusted files" in the README.
- Parts written in UTF-16 are read.
- Sheets that come before the parts they need are kept in memory up to
  8 MiB, and only then written to a temporary file.

## Fixed

- A chunk of no bytes, bytes after the end of the zip, a truncated file and
  broken XML no longer make the parse hang.
- No rows are lost when several sheets are parsed from temporary files.
- Rich text, phonetic guides and `_x000D_` escapes give the whole text.
- A corrupt part fails with a CRC-32 error instead of giving wrong rows.
