import { unzipSync, strFromU8 } from "fflate";
import { Parser, type Handler } from "htmlparser2";

export interface RawCell {
  type: string;
  /** a shared string's text, or the text of `<v>` or of an inline string */
  text: string | undefined;
}

export interface RawWorkbook {
  date1904: boolean;
  /** the sheet's cells, by reference */
  cells: Map<string, RawCell>;
}

type RawHandler = Partial<Pick<Handler, "onopentag" | "ontext" | "onclosetag">>;

/** htmlparser2 reads the parts, so the oracle shares no code with the parser. */
function scanXml(text: string, handler: RawHandler): void {
  new Parser(handler, { xmlMode: true, decodeEntities: true }).end(text);
}

/**
 * A workbook's sheet as it is stored, without the parser: an oracle for the
 * parser's number formats, which need the numbers they format.
 */
export function readRawWorkbook(
  bytes: Uint8Array,
  sheetName: string,
): RawWorkbook {
  const files = unzipSync(bytes);
  const part = (path: string): string => {
    const file = files[path];
    return file === undefined ? "" : strFromU8(file);
  };

  let date1904 = false;
  let sheetId: string | undefined;
  scanXml(part("xl/workbook.xml"), {
    onopentag(name, attributes) {
      if (name === "workbookPr") {
        date1904 = ["1", "true"].includes(attributes.date1904 ?? "");
      } else if (name === "sheet" && attributes.name === sheetName) {
        sheetId = attributes["r:id"];
      }
    },
  });

  let sheetPath = "";
  scanXml(part("xl/_rels/workbook.xml.rels"), {
    onopentag(name, attributes) {
      if (name === "Relationship" && attributes.Id === sheetId) {
        sheetPath = `xl/${attributes.Target ?? ""}`;
      }
    },
  });
  if (sheetPath === "") {
    throw new Error(`No sheet ${sheetName}`);
  }

  // the text runs of each string item, but not its phonetic ones
  const strings: string[] = [];
  let item = "";
  let inText = false;
  let inPhonetic = false;
  scanXml(part("xl/sharedStrings.xml"), {
    onopentag(name) {
      if (name === "si") {
        item = "";
      } else if (name === "rPh") {
        inPhonetic = true;
      } else if (name === "t" && !inPhonetic) {
        inText = true;
      }
    },
    ontext(text) {
      if (inText) {
        item += text;
      }
    },
    onclosetag(name) {
      if (name === "si") {
        strings.push(item);
      } else if (name === "rPh") {
        inPhonetic = false;
      } else if (name === "t") {
        inText = false;
      }
    },
  });

  const cells = new Map<string, RawCell>();
  let reference = "";
  let type = "n";
  let text: string | undefined;
  let inValue = false;
  scanXml(part(sheetPath), {
    onopentag(name, attributes) {
      if (name === "c") {
        reference = attributes.r ?? "";
        type = attributes.t ?? "n";
        text = undefined;
      } else if (name === "v" || name === "t") {
        inValue = true;
        text = "";
      }
    },
    ontext(value) {
      if (inValue) {
        text = (text ?? "") + value;
      }
    },
    onclosetag(name) {
      if (name === "v" || name === "t") {
        inValue = false;
      } else if (name === "c") {
        cells.set(reference, {
          type,
          text:
            type === "s" && text !== undefined
              ? strings[Number.parseInt(text, 10)]
              : text,
        });
      }
    },
  });

  return { date1904, cells };
}
