# Upgrading from 2.x to 3.0

3.0.0 keeps every export of 2.0.0, with the same names and types, so most
code compiles unchanged. What changed is what some rows contain:

- `row.index` is the row's number in the sheet, not a count of the rows
  emitted so far;
- boolean cells are `true` and `false`, not `1` and `0`, and ISO date cells
  are the date rather than its year;
- numbers in the General format are numbers in workbooks saved by
  LibreOffice too, rather than strings;
- built-in date formats show four-digit years, and other formatted numbers
  follow Excel more closely: numfmt formats them in place of ssf;
- line breaks in text are `\n`, never `\r\n`;
- `createRowToRowWithColumnsStream` takes its header from the first row it
  receives, whatever its number;
- text in a numeric cell is returned as text, and so is a number written
  in hex, binary or octal, or as `Infinity`;
- `alwaysAddSecondsToCustomTimeFormat` adds seconds to every time in a
  format, in any case and every section;
- options are checked when the stream is made, and a wrong one throws a
  `TypeError`;
- files that used to hang or crash now fail with an `Error`, and some that
  lost rows now give them all. So do files that aren't workbooks, which
  gave no rows;
- Node.js 22.12 is the minimum, and the package has an `exports` map.

Each section below says what changed, how to spot affected code and what to
write instead.

## Node.js 22.12 and the exports map

3.0.0 needs Node.js 22.12 or later: Node.js 20 reached its end of life in
April 2026, and CI tests 22, 24 and 26. The package now has an `exports` map
with ESM and CommonJS builds, so only the package root can be imported.

**Spot it:** imports from a path inside the package, such as
`excel-row-stream/build/lib/types`.

**Instead:** import everything from `excel-row-stream`. Every type is
exported from the root, now including `ParseExcelRowsOptions`.

## `row.index` is the row's number in the sheet

In 2.x, `index` counted the rows emitted, from 1. Excel doesn't store rows
that were never used, so in a sheet with data in rows 1 and 5, 2.x gave
indexes 1 and 2. 3.0.0 gives 1 and 5, the numbers Excel shows. In a sheet
with no gaps, which is most of them, nothing changes.

**Spot it:** code that uses `index` as a position, such as an offset into an
array, or that checks `index === 1` to find the header.

**Instead:** count the rows yourself when you need a position, and keep
`index` for messages that point the user at a row:

```ts
import { parseExcelRows } from "excel-row-stream";

let position = 0;
await parseExcelRows({
  file: "./orders.xlsx",
  matchSheet: /^Orders$/,
  dropEmptyRows: true,
  onRow(row) {
    position++;
    if (position === 1) {
      return; // the header
    }

    if (typeof row.values[0] !== "string") {
      throw new Error(`Row ${row.index}: the order id is missing`);
    }
  },
});
```

## Booleans, ISO dates and text in numeric cells

2.x sent every cell that wasn't text through number formatting, which ended
in `parseFloat`. 3.0.0 reads each cell type:

| Cell                                      | 2.x        | 3.0.0                   |
| ----------------------------------------- | ---------- | ----------------------- |
| `<c t="b"><v>1</v></c>`                   | `1`        | `true`                  |
| `<c t="b"><v>0</v></c>`                   | `0`        | `false`                 |
| `<c t="d"><v>2023-05-01T00:00:00</v></c>` | `2023`     | `"2023-05-01T00:00:00"` |
| `<c><v>12abc</v></c>`                     | `12`       | `"12abc"`               |
| `<c><v>0x1F</v></c>`                      | `0`        | `"0x1F"`                |
| `<c><v>Infinity</v></c>`                  | `Infinity` | `"Infinity"`            |

Excel writes `t="d"` and numeric cells with text in them rarely, if ever;
booleans are common.

**Spot it:** code that compares a cell from a TRUE/FALSE column with `1` or
`0`, or converts it with `Boolean()` or `!!`.

**Instead:** compare with `true`: `row.values[3] === true`.

## General numbers from LibreOffice are numbers

LibreOffice saves the General format as a custom format, with the code
`General` under its own id, where Excel uses the built-in format 0. 2.x
formatted those cells as text, so a General number in a workbook saved by
LibreOffice came back as a string, such as `"20064"`, and the same number
saved by Excel as `20064`. 3.0.0 returns a number for both.

**Spot it:** code that reads numbers from LibreOffice workbooks as strings,
such as `Number(row.values[2])` or `row.values[2].padStart(5, "0")`.

**Instead:** expect a `number`. To keep leading zeros, as in postal codes,
format the column as Text in the workbook, so its cells are strings.

## Number formats follow Excel

Numbers in a format other than General are formatted by
[numfmt](https://github.com/borgar/numfmt) in place of ssf. Its built-in
formats are Excel's as it shows them today, so the built-in date formats
have four-digit years: format 14, Excel's default date, gives `"9/27/1986"`
where 2.x gave `"9/27/86"`, and format 22 gives `"9/27/1986 13:30"`.
Formats 37 to 40 leave room for a closing parenthesis after a positive
number, as Excel does.

Other formats change where ssf was wrong or couldn't read them:

- dates with dots, such as `dd.mm.yyyy`, which LibreOffice writes, gave the
  serial number, such as `43990`, and now give `"08.06.2020"`;
- thousands separators with optional decimals or more than one comma, such
  as `#,##0.###` or `#,###,##0`, and bare currency signs, such as
  `£#,##0.00`, gave the number, and are now formatted;
- `000.00` pads with zeros, `"012.30"`, a condition that doesn't hold, as
  in `[<10]0" Wow"`, no longer applies, and numbers show 15 significant
  digits;
- a date Excel can't show, before 1900 or after 9999, gives the number
  rather than an empty string, and so does a number whose format id names
  no format, rather than its text.

**Spot it:** code that parses date strings with two-digit years, such as
`m/d/yy` patterns in date-fns or dayjs, or that compares formatted values
with ones saved from 2.x.

**Instead:** parse four-digit years, such as `M/d/yyyy`. To get dates in a
form that doesn't depend on the format, give the column a custom format
such as `yyyy-mm-dd` in the workbook.

## Line breaks in text are `\n`

XML reads a line break written as `\r\n`, or as a `\r` alone, as `\n`, and
so does the parser now. 2.x kept them as written, so text from workbooks
that LibreOffice or Access saved with Windows line breaks had `\r\n` where
the same text saved by Excel had `\n`. A carriage return that the file
escapes, as `_x000D_` or `&#13;`, is still `\r`.

**Spot it:** code that splits or trims text on `\r\n`.

**Instead:** split on `\n`.

## The header is the first row received

`createRowToRowWithColumnsStream` took its header from the row with
`index === 1`. With `dropEmptyRows`, a first row with only formatting was
never emitted, and the next row crashed the stream with a `TypeError`. The
header is now the first row the stream receives, so it no longer depends on
row numbers. Other changes to this stream:

- a header named `__proto__` or `constructor` is an ordinary key;
- values past the end of the header are dropped, rather than kept under the
  key `"undefined"`;
- with duplicate names the last column wins, as it did, and that is now
  documented.

**Spot it:** a header that isn't the sheet's first row with values, for
example a title row above it. Without `dropEmptyRows`, an empty first row
now becomes the header, with names such as `"null"`.

**Instead:** use `dropEmptyRows: true`, and drop the rows above the header
before this stream.

## Seconds in custom time formats

With `alwaysAddSecondsToCustomTimeFormat`, on by default, 2.x changed the
first `h:mm` of a custom format, in lowercase, to `hh:mm:ss`. 3.0.0 changes
every time of hours and minutes, in any case and in every section, and
leaves text in quotes and escaped characters alone:

| Custom format   | 2.x               | 3.0.0               |
| --------------- | ----------------- | ------------------- |
| `HH:MM`         | `HH:MM`           | `hh:mm:ss`          |
| `[$-409]H:MM;@` | `[$-409]H:MM;@`   | `[$-409]hh:mm:ss;@` |
| `h:mm;h:mm`     | `hh:mm:ss;h:mm`   | `hh:mm:ss;hh:mm:ss` |
| `"h:mm "h:mm`   | `"hh:mm:ss "h:mm` | `"h:mm "hh:mm:ss`   |

**Spot it:** code that parses times from such columns as `HH:mm`.

**Instead:** parse `HH:mm:ss`, or pass
`alwaysAddSecondsToCustomTimeFormat: false` to get the times as Excel shows
them.

## Options are checked

2.x took any options and failed later, if at all: a string for
`matchSheet` failed with `matchSheet.test is not a function` once the first
sheet arrived, and `dropEmptyRows: "false"` dropped empty rows. 3.0.0
checks the options when the stream is made, and throws a `TypeError` that
names the wrong one; `parseExcelRows` rejects with it before it opens the
file.

**Spot it:** options built from configuration or user input, such as a
sheet name read from a form.

**Instead:** make the `RegExp` yourself, escaping the name, and pass real
booleans.

## Files that hung, crashed or lost rows

These now give the right rows or fail with an `Error`. Code that worked
around them can go.

- A truncated file never settled. It now fails with an error that says
  the zip is cut short, and after how many bytes.
- A zip holding a part twice, such as two copies of a sheet whose names
  differ only in case, gave the rows of both copies. It now fails: readers
  disagree on which copy counts.
- A file that isn't a zip failed with unzipper's `invalid signature`, and
  now with an error that says it isn't a zip, and shows its first bytes. A
  password-protected workbook or an `.xls` file failed with
  `invalid signature: 0xe011cfd0`, and now with an error that says it is an
  OLE2 file. An empty zip, or a zip that holds no workbook, such as a
  `.docx`, gave no rows and no error, and now fails.
- A chunk of no bytes, which some sources write, made the parse hang for
  good. It is now skipped.
- A shared string cell in a workbook without its shared strings part gave
  `""`, losing the text without an error. It now fails, naming the cell.
- A part written in UTF-16 gave no rows. Parts are now read as UTF-8 or
  UTF-16, by their byte order mark or their first bytes.
- A part whose data was corrupt but still inflated gave rows from the
  corrupt XML. A part whose data doesn't match its CRC-32, in its header or
  in a data descriptor after it, now fails the stream.
- Bytes after the end of the zip made the parse hang. They are now
  ignored.
- With more than one matched sheet, the rows of a sheet parsed from a
  temporary file could be lost without an error: one of the test files gave
  48 of its 96 rows. If you parse several sheets in one stream, expect more
  rows.
- A workbook without `styles.xml`, or a cell whose style is past the end of
  the styles, failed with a `TypeError`. Its numbers are now in the General
  format.
- Rich text shared strings lost their first run, phonetic guides replaced
  the text they annotate, and rich inline strings kept only their last run.
  All three now give the whole text. Excel's `_x000D_` escapes are decoded.
- A cell reference such as `ZZZZZZ1` spent a second of CPU and then failed,
  and a cell without a reference crashed. A cell without a reference now
  goes after the previous one, and a reference past column `XFD` or row
  1,048,576 fails with a `RangeError` at once.
- A `matchSheet` with the `g` or `y` flag skipped some of the matching
  sheets. Flags are now ignored.
- A sheet whose target in the workbook's relationships is absolute was
  matched against the name `"undefined"`, and a sheet part not named
  `sheetN.xml` was ignored.

**Spot it:** a `try`/`catch` or a timeout around the parse that exists for
one of the above, or a check that compares a sheet's row count with what
2.x returned.

## Temporary files

2.x wrote every sheet that came before the shared strings to a temporary
file, matched or not, with the `tmp` package, and kept parsing after the
stream was destroyed. 3.0.0 skips sheets that `matchSheet` rejects when it
already knows their names, and keeps the rest in memory while they take up
to 8 MiB together. A sheet past that goes to one private directory under
`os.tmpdir()`, named `excel-row-stream-` and a random suffix, which is
removed when the stream ends or is destroyed.

A zip that inflates to far more than it is, a "zip bomb", could fill that
directory. The new `maxUncompressedBytes` option fails the stream once the
parts inflate past it; see the README's "Untrusted files".

**Spot it:** code that cleans up `tmp-*` files after a parse.

**Instead:** nothing; the directory is removed in every case.
