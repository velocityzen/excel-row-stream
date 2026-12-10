# 3.1.0

excel-row-stream 3.1 reads the zip itself, with Node's own zlib, instead of through unzipper. Workbooks with an embedded document now read, every part the parser reads has its checksum checked, and numfmt is the only runtime dependency left.

## 🐛 Fixes

- **Workbooks with an embedded document read.** LibreOffice, Google Sheets and Excel Online save each part with a data descriptor after it. If such a workbook held an embedded document saved the same way, such as a Word file, the parse stopped early. It failed with "unexpected end of file" or "it isn't an xlsx file". These workbooks now give all their rows.
- **The checksum of every part the parser reads is checked.** Parts written with a data descriptor went unchecked, so a corrupt part could give wrong rows. Their CRC-32 is now checked like every other part's, and a corrupt part fails the stream.

## ⚠️ Changed error messages

Errors about the zip now come from the new reader, and say what's wrong and where. If your code matches unzipper's messages, update it:

- A cut-off file fails with "The zip is cut short: it ends after N bytes" instead of `FILE_ENDED`. When the cut falls inside a part, the message names the part.
- Bytes in the middle of a zip that aren't a zip record fail with "The zip is corrupt: at byte N it holds no zip record", followed by the bytes, instead of `invalid signature: 0x…`.
- An empty file fails with "The file is empty, so it isn't an xlsx file".
- A part that doesn't inflate fails with "_part_ is corrupt:" followed by zlib's message, naming the part.

## 🔧 Improvements

- **One runtime dependency.** unzipper is gone, and the 15 packages it brought with it.
- **Clearer errors for zips that can't be read.** A zip whose entries are encrypted with a password fails with an error that says so. So does a part the parser needs that's compressed with a method other than deflate.
