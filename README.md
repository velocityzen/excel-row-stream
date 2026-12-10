# excel-row-stream

[![NPM Version](https://img.shields.io/npm/v/excel-row-stream.svg?style=flat-square)](https://www.npmjs.com/package/excel-row-stream)
[![NPM Downloads](https://img.shields.io/npm/dt/excel-row-stream.svg?style=flat-square)](https://www.npmjs.com/package/excel-row-stream)

Streams the rows of an xlsx file. It reads the file once, as the bytes
arrive, and emits each row of the sheets you pick as an array of values. A
sheet of a million rows never sits in memory, and a slow consumer slows the
reading down instead of filling a buffer.

**Upgrading from 2.x?** 3.0.0 numbers rows as the sheet does, returns
booleans as `true` and `false`, needs Node.js 22.12 and fixes hangs and lost
rows. The
[upgrade guide](https://github.com/velocityzen/excel-row-stream/blob/main/UPGRADING.md)
lists every change and what to do about it.

## Installation

```
npm install excel-row-stream
```

It needs Node.js 22.12 or later. Import from the package root, with ESM or
CommonJS:

```ts
import { createExcelParserStream, parseExcelRows } from "excel-row-stream";
```

## Usage

### Parse a file

`parseExcelRows` reads a file and calls `onRow` for each row of the sheets
that `matchSheet` matches. It resolves when the file is done, and rejects if
the file can't be read or parsed or if `onRow` throws.

```ts
import { parseExcelRows } from "excel-row-stream";

await parseExcelRows({
  file: "./orders.xlsx",
  matchSheet: /^Orders$/,
  dropEmptyRows: true,
  onRow(row) {
    console.log(row.index, row.values);
  },
});
```

`onRow` is called synchronously, and a promise it returns is not awaited.
For async work on each row, use the stream.

### Stream

`createExcelParserStream(options)` returns a `Duplex`: write the bytes of an
xlsx file to it and read a `RowWithValues` for each row. Use it in a
`pipeline` when the file comes from somewhere else, such as an upload, or
when each row needs async work. The parser reads only as fast as the next
stream takes rows.

```ts
import { createReadStream } from "node:fs";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createExcelParserStream, type RowWithValues } from "excel-row-stream";

await pipeline(
  createReadStream("./orders.xlsx"),
  createExcelParserStream({ matchSheet: /^Orders$/, dropEmptyRows: true }),
  new Writable({
    objectMode: true,
    write(row: RowWithValues, _encoding, callback) {
      saveOrder(row.values).then(() => {
        callback();
      }, callback);
    },
  }),
);
```

### Options

- **`matchSheet`** (required): a `RegExp` tested against each sheet's name,
  as shown on its tab. Only matching sheets are parsed. The `g` and `y` flags
  are ignored. A sheet the workbook doesn't name is matched by its part's
  file name, such as `sheet1`. Hidden and very hidden sheets are matched
  like any other: anchor the pattern, such as `/^Orders$/`, so it doesn't
  also pick a hidden helper sheet such as `Orders (calc)`.
- **`dropEmptyRows`**: skip rows whose cells are all empty. Default `false`.
- **`dropEmptyCells`**: drop the empty cells at the end of each row. Default
  `false`.
- **`alwaysAddSecondsToCustomTimeFormat`**: show seconds in custom time
  formats, so `h:mm` becomes `hh:mm:ss`. Default `true`. Excel often shows
  times without seconds while it stores more, and this library is meant for
  reading the data rather than what Excel shows, as pandas does. Only custom
  formats are changed; Excel gives one to a cell when it infers a time.
  Every time of hours and minutes changes, in any case, such as `HH:MM`,
  and in every section of the format; text in quotes, an escaped character
  and an elapsed time such as `[h]:mm` stay as they are.
- **`maxUncompressedBytes`**: the most bytes the parser inflates from the
  zip, all its parts together, those it only reads past too. Past it, the
  stream fails with a `RangeError`. Default `Infinity`. Set it when the
  file comes from someone you don't trust: see
  [Untrusted files](#untrusted-files).

Options are checked when the stream is made: a wrong one, such as a string
for `matchSheet`, throws a `TypeError` that names it, and `parseExcelRows`
rejects with it before it opens the file.

## Rows

Each row is a `RowWithValues`, `{ index, values }`.

- **`index`** is the row's number in the sheet, as Excel shows it, starting
  from 1. Excel doesn't store rows that were never used, and they aren't
  emitted, so numbers can skip: a sheet with data in rows 1 and 5 gives
  indexes 1 and 5.
- **`values[0]`** is column A, `values[1]` column B, and so on. Empty cells
  before the last stored cell are `null`. Excel stores cells that only have
  formatting, so rows can differ in length and end in `null`s;
  `dropEmptyCells` drops those.

The rows of every matched sheet come through one stream, one sheet after
another, never interleaved. Rows don't carry their sheet's name, and sheets
don't always come in tab order, so use one stream per sheet when you need to
tell them apart.

### Values

| Cell                                                                      | Value                                                            |
| ------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Number in the General format                                              | `number`                                                         |
| Number in any other format: dates, times, percentages, decimals, currency | `string`, as Excel shows it, such as `"9/27/1986"` or `"12.50%"` |
| Text, including a formula's text result                                   | `string`                                                         |
| Boolean                                                                   | `true` or `false`                                                |
| Error                                                                     | the error's text, such as `"#DIV/0!"`                            |
| ISO 8601 date (`t="d"`, written by some tools)                            | the date as stored, such as `"2023-05-01T00:00:00"`              |
| Text in a numeric cell, or a number that isn't decimal, such as `0x1F`    | the text, as stored                                              |
| No value                                                                  | `null`                                                           |

Formula cells give their last calculated value. Numbers are formatted with
[numfmt](https://github.com/borgar/numfmt), which follows Excel for the
built-in formats and custom ones, in the workbook's date system (1900 or
1904). Built-in date formats show the year as Excel does today, such as
`9/27/1986`. A number whose format numfmt can't read stays a number, and so
does a date Excel can't show, before 1900 or after 9999. Line breaks in text
are `\n`, however the file writes them.

`values` is `unknown[]`: check each value before you use it, for example
with a schema library such as [zod](https://zod.dev) or
[valibot](https://valibot.dev).

## Memory, disk and errors

- The parser keeps the workbook's shared strings, its table of distinct
  texts, in memory. Rows are emitted as they are parsed.
- An xlsx file is a zip, read from start to end. Excel writes the sheets
  before the shared strings and styles needed to read them, so a matched
  sheet that comes first is kept until the zip is done, and parsed then.
  Such sheets are kept in memory while all of them together take up to
  8 MiB; a sheet that would take them past that is written to a private
  temporary directory under `os.tmpdir()`. Each sheet is let go once it is
  parsed, and the directory is removed when the stream ends or is
  destroyed. Sheets that `matchSheet` rejects are skipped without being
  kept, as long as the workbook's list of sheets comes before them in the
  zip, as Excel writes it.
- A truncated file, a part whose data doesn't match its CRC-32, a part
  that's in the zip twice, or a cell past column `XFD` or row 1,048,576
  fails the stream with an `Error`. So does a file that isn't an xlsx
  workbook: a file that isn't a zip at all, which the error says by its
  first bytes; a password-protected workbook or an `.xls` file, which are
  OLE2 files rather than zips; or a zip that holds no workbook, such as a
  `.docx`. A shared string cell in a workbook without its shared strings
  part fails too, naming the cell: its text is lost.
  The CRC-32 of each part the parser reads is checked wherever the zip
  keeps it: in the part's header or, as LibreOffice and streaming zip
  writers give it, in a data descriptor after the part. Parts are stored or deflated, as every xlsx writer saves them:
  a part the parser reads that is compressed another way fails, as does a
  zip whose entries are encrypted with a password. Broken XML gives the
  rows that can be read from it.
- XML is read without its DTD: XML's five entities and character references
  are decoded, and any other entity stays as written. Parts are read as
  UTF-8 or UTF-16, by their byte order mark or, without one, by how their
  first bytes spell `<?`, as XML has it.
- Destroying the stream stops the parsing and removes the temporary files.

## Untrusted files

An xlsx file is a zip, and a small zip can inflate to gigabytes: a "zip
bomb" a few kilobytes long can keep the parser busy for minutes and fill
the temporary directory with a sheet it keeps for later. When the files
come from users, set `maxUncompressedBytes` to the most a real file of
yours inflates to, with room to spare:

```ts
import { parseExcelRows } from "excel-row-stream";

await parseExcelRows({
  file: "./upload.xlsx",
  matchSheet: /^Orders$/,
  // a 50 MB spreadsheet inflates to about 500 MB of XML
  maxUncompressedBytes: 512 * 1024 * 1024,
  onRow(row) {
    console.log(row.values);
  },
});
```

The stream then fails with a `RangeError` as soon as the parts inflate past
the limit, and removes its temporary files. Limit the size of the upload
itself, and the time a parse may take, in your server as well: the limit
bounds the work a file can cause, not the size of the file.

## Performance

On an Apple M4 Max with Node 26, the parser reads about 400,000 rows of 10
numbers or shared strings a second. Just over half to three-fifths of that
time goes to unzipping the workbook and finding the tags in its XML; the
parser copies only the attributes and text it uses. A date or time takes
about a fifth of a microsecond more to format than a General number, a
number in any other format up to a microsecond more, and a value that
repeats in a sheet is formatted once. To measure workbooks shaped like
yours, `npm run bench` in a clone of the repository times a set of shapes,
and `scripts/bench.mjs` shows how to add one.

## Compose

Three transform streams to put after the parser.

### createRowToRowWithColumnsStream({ sanitizeColumnName })

Takes the first row it receives as the header, and turns each following row
into a `RowWithColumns`, `{ index, columns }`, keyed by the header's names.
`sanitizeColumnName` is optional and maps each name. Values past the end of
the header are dropped, and with duplicate names the last column wins. Use
it with `dropEmptyRows: true`, so that an empty row above the header isn't
taken as the header.

```ts
import { createReadStream } from "node:fs";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  createExcelParserStream,
  createRowToRowWithColumnsStream,
  type RowWithColumns,
} from "excel-row-stream";

await pipeline(
  createReadStream("./orders.xlsx"),
  createExcelParserStream({ matchSheet: /^Orders$/, dropEmptyRows: true }),
  createRowToRowWithColumnsStream({
    sanitizeColumnName: (name) => name.toLowerCase().replace(/\W/g, "_"),
  }),
  new Writable({
    objectMode: true,
    write(row: RowWithColumns, _encoding, callback) {
      console.log(row.index, row.columns);
      callback();
    },
  }),
);
```

### createRowToRowAsObjectStream()

Drops the `index`: emits each row's `values`, or its `columns` after
`createRowToRowWithColumnsStream`.

```ts
import { createReadStream } from "node:fs";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  createExcelParserStream,
  createRowToRowAsObjectStream,
  createRowToRowWithColumnsStream,
  type RowAsObject,
} from "excel-row-stream";

await pipeline(
  createReadStream("./orders.xlsx"),
  createExcelParserStream({ matchSheet: /^Orders$/, dropEmptyRows: true }),
  createRowToRowWithColumnsStream(),
  createRowToRowAsObjectStream(),
  new Writable({
    objectMode: true,
    write(order: RowAsObject, _encoding, callback) {
      console.log(order);
      callback();
    },
  }),
);
```

### createThrowIfEmptyStream({ message })

Passes rows through, and fails with `new Error(message)` if there were none.

```ts
import { createReadStream } from "node:fs";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  createExcelParserStream,
  createThrowIfEmptyStream,
  type RowWithValues,
} from "excel-row-stream";

await pipeline(
  createReadStream("./orders.xlsx"),
  createExcelParserStream({ matchSheet: /^Orders$/, dropEmptyRows: true }),
  createThrowIfEmptyStream({ message: "The Orders sheet is empty" }),
  new Writable({
    objectMode: true,
    write(row: RowWithValues, _encoding, callback) {
      saveOrder(row.values).then(() => {
        callback();
      }, callback);
    },
  }),
);
```

## Types

The package exports the types of its rows and options: `RowWithValues`,
`RowWithColumns`, `RowAsObject`, `WorkbookStreamOptions`,
`ParseExcelRowsOptions`, `CreateRowToRowWithColumnsStreamOptions` and
`CreateThrowIfEmptyStreamOptions`.

## License

[MIT](LICENSE)
