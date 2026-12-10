# 3.0.0

excel-row-stream 3.0 rewrites the parser. You get correct rows, and memory stays steady however large the file is. Every file now ends one of two ways: with its rows, or with an error that says what's wrong.

Every export of 2.0.0 keeps its name and type, so most code compiles unchanged. Some rows contain different values, though, so read the [upgrade guide](https://github.com/velocityzen/excel-row-stream/blob/main/UPGRADING.md) before you upgrade.

## ⚠️ Breaking changes

- **Node.js 22.12 or later.** The package now has an `exports` map with ESM and CommonJS builds, so import everything from `excel-row-stream` itself, not from a path inside it.
- **`row.index` is the row's number in the sheet.** It's the number Excel shows, not a count of the rows emitted so far. Sheets without skipped rows give the same numbers as before.
- **Cells keep their type.**
  - Booleans are `true` and `false` instead of `1` and `0`.
  - ISO date cells give the date as stored.
  - Text in a numeric cell comes back as text. So does a number written in hex, binary or octal, or as `Infinity`.
- **Formatting follows Excel more closely.** Numbers are formatted with numfmt instead of ssf. Built-in date formats show four-digit years, and General numbers in LibreOffice files are numbers, not strings.
- **Line breaks in text are `\n`**, never `\r\n`.
- **`createRowToRowWithColumnsStream` takes its header from the first row it receives**, whatever that row's number.
- **`alwaysAddSecondsToCustomTimeFormat` adds seconds to every time in a format.** That includes uppercase formats such as LibreOffice's `HH:MM`, and every section of the format.
- **A wrong option throws at once.** When the stream is created, a wrong option throws a `TypeError` that names it. Before, you got an unclear error once the first sheet arrived.
- **Broken files fail instead of giving wrong rows.** These now fail with an `Error`:
  - files that used to hang or crash;
  - files that aren't workbooks at all;
  - a shared string cell in a workbook that has no shared strings.

## 🔒 Security

- **A limit on unpacked size.** The new `maxUncompressedBytes` option caps how many bytes a file may unpack to. That way a small upload can't fill your disk or memory. See "Untrusted files" in the README.
- **Corrupt files are caught.** A part whose CRC-32 checksum doesn't match fails, instead of giving wrong rows.

## ✨ New features

- **UTF-16 workbooks.** Parts saved in UTF-16, with or without a byte order mark, are read just like UTF-8 ones.
- **Clear errors for the wrong kind of file.**
  - A CSV, PDF or any other file that isn't a zip fails with "The file isn't a zip, so it isn't an xlsx file", followed by its first bytes.
  - An old `.xls` file or a password-protected workbook gets a message that says so.

## 🔧 Improvements

- **Steady memory.** The file is read only as fast as your code takes rows. A new XML parser, made for spreadsheet files, reads only the parts of each sheet it needs.
- **Fewer temporary files.** Some sheets arrive before the parts they need, as in files from streaming writers like exceljs. They're held in memory up to 8 MiB, and only larger ones go to a temporary file.
- **Fewer dependencies.** fp-ts, tmp, htmlparser2 and ssf are gone, so numfmt and unzipper are the only runtime dependencies.
- **Quicker date formatting.** Each date and time format is compiled once. The 256 used most recently stay cached.

## 🐛 Fixes

- These no longer make the parse hang: a zero-byte chunk, bytes after the end of the file, a cut-off file, broken XML.
- No rows are lost when several sheets are read back from temporary files.
- Rich text, phonetic guides and `_x000D_` escapes give the whole text of the cell.
