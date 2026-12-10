import type { TestCase } from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { localName, type XmlEvent } from "../support/xml.js";

/**
 * An XML model for the parser's property tests: documents of elements,
 * text, CDATA, comments, processing instructions and declarations, written
 * every way the parser's grammar allows, and the events it should report.
 */

// ---------------------------------------------------------------- chunks

/** Splits text, or bytes, at the given offsets. */
export function cut<T extends string | Uint8Array>(
  whole: T,
  offsets: readonly number[],
): T[] {
  const sorted = [...new Set(offsets)].sort((a, b) => a - b);
  const pieces: T[] = [];
  let start = 0;
  for (const offset of sorted) {
    pieces.push(whole.slice(start, offset) as T);
    start = offset;
  }
  pieces.push(whole.slice(start) as T);
  return pieces;
}

/** Offsets to cut `length` units at: anywhere, or every `n` units. */
export function drawCuts(tc: TestCase, length: number): number[] {
  if (length === 0) {
    return [];
  }

  if (tc.draw(gs.booleans(), "evenly")) {
    const every = tc.draw(gs.integers({ minValue: 1, maxValue: length }));
    return Array.from(
      { length: Math.floor(length / every) },
      (_, i) => (i + 1) * every,
    );
  }

  return tc.draw(
    gs.arrays(gs.integers({ minValue: 0, maxValue: length }), {
      maxSize: Math.min(length, 400),
    }),
    "cuts",
  );
}

// ---------------------------------------------------------------- text

const WHITESPACE = " \t\n\r\f";

/** Characters that mean something to the scanner. */
const MARKUP = `<>/!?-[]=&#;"'_:xX${WHITESPACE}`;

const loneSurrogates = gs
  .integers({ minValue: 0xd800, maxValue: 0xdfff })
  .map((code) => String.fromCharCode(code));

/**
 * Text of any characters: anything Unicode has, markup characters, lone
 * surrogates (unless `surrogates` is false, for text that becomes UTF-8),
 * NUL, C1 controls, noncharacters and astral characters.
 */
export function anyText(
  options: { surrogates?: boolean; maxSize?: number; exclude?: string } = {},
): gs.PrintableGenerator<string> {
  const { surrogates = true, maxSize = 40, exclude = "" } = options;
  const markup = Array.from(MARKUP)
    .filter((c) => !exclude.includes(c))
    .join("");
  const characters = gs.oneOf(
    gs.characters({ excludeCategories: ["Cs"], excludeCharacters: exclude }),
    gs.sampledFrom([
      ...Array.from(markup),
      "\0",
      "\u0085",
      "￾",
      "￿",
      "é",
      "😀",
    ]),
    ...(surrogates ? [loneSurrogates] : []),
  );
  return gs.oneOf(
    gs.text({
      maxSize,
      excludeCategories: ["Cs"],
      ...(exclude === "" ? {} : { excludeCharacters: exclude }),
    }),
    gs.arrays(characters, { maxSize }).map((list) => list.join("")),
  );
}

/** Names repeat: elements nest in ones of the same name. */
const NAME_POOL = ["row", "c", "v", "x:row", "a", "is", "t"];

/** Element names: any characters but whitespace, `/` and `>`. */
export function elementNames(
  surrogates: boolean,
): gs.PrintableGenerator<string> {
  return gs.oneOf(
    gs.sampledFrom(NAME_POOL),
    anyText({ surrogates, maxSize: 12, exclude: `${WHITESPACE}/>` })
      // a name can't be empty, or start `<!` or `<?`
      .map((name) =>
        name === "" || name.startsWith("!") || name.startsWith("?")
          ? `n${name}`
          : name,
      ),
  );
}

/**
 * Attribute names: any characters but whitespace, `=`, `/` and `>`, and a
 * name can start with `=`. A name is never empty.
 */
const ATTRIBUTE_POOL = [
  "r",
  "t",
  "s",
  "x:r",
  "=",
  "=x",
  "__proto__",
  "toString",
  "constructor",
  "hasOwnProperty",
];

export function attributeNames(
  surrogates: boolean,
): gs.PrintableGenerator<string> {
  return gs.oneOf(
    gs.sampledFrom(ATTRIBUTE_POOL),
    gs
      .tuples(
        gs.oneOf(gs.just(""), gs.just("=")),
        anyText({ surrogates, maxSize: 10, exclude: `${WHITESPACE}=/>` }),
      )
      .map(([first, rest]) => first + rest || "a"),
  );
}

// ---------------------------------------------------------------- model

export interface Attribute {
  name: string;
  value: string;
}

export type XmlNode =
  | {
      kind: "element";
      name: string;
      attributes: Attribute[];
      children: XmlNode[];
    }
  | {
      kind: "text" | "cdata" | "comment" | "instruction" | "declaration";
      text: string;
    };

export function xmlNodes(surrogates: boolean): gs.PrintableGenerator<XmlNode> {
  const text = anyText({ surrogates });
  const attributes = gs.arrays(
    gs.record({ name: attributeNames(surrogates), value: text }),
    { maxSize: 5 },
  );
  const leaf = gs.oneOf<XmlNode>(
    gs.record({ kind: gs.just("text" as const), text }),
    gs.record({ kind: gs.just("cdata" as const), text }),
    gs.record({ kind: gs.just("comment" as const), text }),
    gs.record({ kind: gs.just("instruction" as const), text }),
    gs.record({ kind: gs.just("declaration" as const), text }),
    gs.record({
      kind: gs.just("element" as const),
      name: elementNames(surrogates),
      attributes,
      children: gs.just([]),
    }),
  );
  return gs.recursive<XmlNode>(
    leaf,
    (children) =>
      gs.record({
        kind: gs.just("element" as const),
        name: elementNames(surrogates),
        attributes,
        children: gs.arrays(children, { maxSize: 5 }),
      }),
    { maxLeaves: 40 },
  );
}

export function xmlDocuments(
  surrogates: boolean,
): gs.PrintableGenerator<XmlNode[]> {
  return gs.arrays(xmlNodes(surrogates), { maxSize: 4 });
}

/** The events the parser reports for the nodes, with all text, joined. */
export function expectedEvents(nodes: readonly XmlNode[]): XmlEvent[] {
  const events: XmlEvent[] = [];
  const pushText = (text: string): void => {
    const last = events.at(-1);
    if (last?.[0] === "text") {
      last[1] += text;
    } else if (text !== "") {
      events.push(["text", text]);
    }
  };
  const visit = (node: XmlNode): void => {
    switch (node.kind) {
      case "element": {
        const attributes: Record<string, string> = {};
        for (const { name, value } of node.attributes) {
          if (name !== "__proto__" && !Object.hasOwn(attributes, name)) {
            attributes[name] = value;
          }
        }
        events.push(["open", localName(node.name), attributes]);
        node.children.forEach(visit);
        events.push(["close", localName(node.name)]);
        break;
      }

      case "text":
        pushText(node.text);
        break;

      case "cdata":
        // written as it is: its line breaks are read as `\n`
        pushText(node.text.replace(/\r\n?/g, "\n"));
        break;

      default:
        // comments, instructions and declarations aren't reported
        break;
    }
  };
  nodes.forEach(visit);
  return events;
}

// ---------------------------------------------------------------- writer

const ENTITIES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&apos;",
};

type Context = "text" | "double" | "single" | "unquoted";

interface CharStyle {
  /** per character: 0–3 raw, 4 named entity, 5–7 a numeric reference */
  choices: number[];
  /** the leading zeros of numeric references */
  zeros: number;
}

function reference(code: number, form: number, zeros: number): string {
  const pad = "0".repeat(zeros);
  switch (form % 3) {
    case 0:
      return `&#${pad}${code.toString(10)};`;
    case 1:
      return `&#x${pad}${code.toString(16)};`;
    default:
      return `&#X${pad}${code.toString(16).toUpperCase()};`;
  }
}

function mustEscape(
  char: string,
  context: Context,
  next: string | undefined,
  first: boolean,
): boolean {
  switch (char) {
    case "&":
      return true;
    case "<":
      // text: a `<` before whitespace or `>` can't start a tag. Not before
      // a `\r`, which has to be a reference
      return (
        context === "text" &&
        (next === undefined ||
          next === "\r" ||
          !(WHITESPACE.includes(next) || next === ">"))
      );
    case "\r":
      // XML reads a `\r` as a line break, `\n`
      return true;
    case '"':
      return context === "double" || (context === "unquoted" && first);
    case "'":
      return context === "single" || (context === "unquoted" && first);
    case ">":
      return context === "unquoted";
    default:
      return context === "unquoted" && WHITESPACE.includes(char);
  }
}

/**
 * A `\n` as it is, or as the `\r\n` or `\r` that XML reads as one. A `\r`
 * alone only before another character, and not before a `\n`: it would
 * join the two.
 */
function lineBreak(choice: number, next: string | undefined): string {
  if (choice === 1) {
    return "\r\n";
  }
  if (choice === 2 && next !== undefined && next !== "\n") {
    return "\r";
  }
  return "\n";
}

/** Writes text or an attribute value, escaping what it must, and more. */
function encode(text: string, context: Context, style: CharStyle): string {
  // by code point: a reference stands for a whole one
  const chars = Array.from(text);
  let out = "";
  // in text, after a raw `<`, the whitespace or `>` that keeps it text
  let raw = false;
  chars.forEach((char, i) => {
    const code = char.codePointAt(0) ?? 0;
    // a reference to NUL or a surrogate reads as U+FFFD
    const referable = code !== 0 && !(code >= 0xd800 && code <= 0xdfff);
    const must = mustEscape(char, context, chars[i + 1], i === 0);
    const choice = style.choices[i % Math.max(1, style.choices.length)] ?? 0;

    const keepRaw = raw;
    raw = false;
    if (keepRaw || !referable || (!must && choice < 4)) {
      out += char === "\n" ? lineBreak(choice, chars[i + 1]) : char;
      raw = context === "text" && char === "<";
    } else if (choice === 4 || (must && choice < 4)) {
      out += ENTITIES[char] ?? reference(code, choice, style.zeros);
    } else {
      out += reference(code, choice, style.zeros);
    }
  });
  return out;
}

function drawStyle(tc: TestCase, length: number): CharStyle {
  const zeros = tc.draw(
    gs.oneOf(
      gs.just(0),
      gs.integers({ minValue: 0, maxValue: 3 }),
      gs.integers({ minValue: 0, maxValue: 80 }),
    ),
    "zeros",
  );
  const choices = tc.draw(
    gs.oneOf(
      gs.just([0]),
      gs.sampledFrom([[4], [5], [6], [7]]),
      gs.arrays(gs.integers({ minValue: 0, maxValue: 7 }), {
        minSize: Math.min(length, 1),
        maxSize: Math.max(length, 1),
      }),
    ),
    "choices",
  );
  return { choices, zeros };
}

function whitespace(tc: TestCase, min: number): string {
  return tc
    .draw(
      gs.arrays(gs.sampledFrom(Array.from(WHITESPACE)), {
        minSize: min,
        maxSize: 3,
      }),
    )
    .join("");
}

type AttributeForm = "double" | "single" | "unquoted" | "valueless" | "equals";

/**
 * Writes an open tag, drawing how. A usual tag is written as Excel writes
 * one, `<name a="value" b="value">` or `/>`, but for some attributes
 * written one step from that, or any other way: the parser reads usual
 * tags by a path of its own, and must read the same from one that strays
 * from them partway.
 */
function writeTag(
  tc: TestCase,
  name: string,
  attributes: readonly Attribute[],
  selfClosing: boolean,
  usual: boolean,
): string {
  let tag = `<${name}`;
  let previous: AttributeForm | undefined;

  attributes.forEach(({ name: attribute, value }, i) => {
    if (usual) {
      // after a valueless attribute and whitespace, a name that starts
      // with `=` would be its value
      const separator =
        previous === "valueless" && attribute.startsWith("=") ? "/" : " ";
      const style = drawStyle(tc, value.length);
      // usual, or one step from it: each way the parser's path for usual
      // tags gives up on one
      const ways = ["usual", "usual", "usual", "usual", "usual", "single"];
      ways.push(value === "" ? "valueless" : "unquoted", " =", "= ", "any");
      const way = tc.draw(gs.sampledFrom(ways), "way");
      if (way !== "any") {
        let written: string;
        if (way === "unquoted") {
          written = `=${encode(value, "unquoted", style)}`;
          previous = "unquoted";
        } else if (way === "valueless") {
          written = "";
          previous = "valueless";
        } else if (way === "single") {
          written = `='${encode(value, "single", style)}'`;
          previous = "single";
        } else {
          const equals = way === "usual" ? "=" : way;
          written = `${equals}"${encode(value, "double", style)}"`;
          previous = "double";
        }
        tag += `${separator}${attribute}${written}`;
        return;
      }
    }

    const last = i === attributes.length - 1;
    const forms: AttributeForm[] = ["double", "single"];
    if (value !== "") {
      forms.push("unquoted");
    }
    if (value === "") {
      forms.push("valueless");
    }
    // `name=` then `>`; before `/>`, the `/` would be the value
    if (value === "" && last && !selfClosing) {
      forms.push("equals");
    }
    const form = tc.draw(gs.sampledFrom(forms), "form");

    // after a tag name or a valueless attribute, a `/` or whitespace;
    // after an unquoted value, whitespace; after a quoted value, nothing
    // at all will do. But after a valueless attribute and whitespace, a
    // name that starts with `=` would be its value.
    const separators =
      previous === "double" || previous === "single"
        ? ["", " ", "/", whitespace(tc, 1)]
        : previous === "unquoted"
          ? [whitespace(tc, 1)]
          : previous === "valueless" && attribute.startsWith("=")
            ? ["/", `/${whitespace(tc, 1)}`]
            : [whitespace(tc, 1), "/", `/${whitespace(tc, 1)}`];
    const separator = tc.draw(gs.sampledFrom(separators));

    const equals = `${whitespace(tc, 0)}=${whitespace(tc, 0)}`;
    let written: string;
    switch (form) {
      case "double":
        written = `${equals}"${encode(value, "double", drawStyle(tc, value.length))}"`;
        break;
      case "single":
        written = `${equals}'${encode(value, "single", drawStyle(tc, value.length))}'`;
        break;
      case "unquoted":
        written = `${equals}${encode(value, "unquoted", drawStyle(tc, value.length))}`;
        break;
      case "valueless":
        written = "";
        break;
      case "equals":
        written = `${whitespace(tc, 0)}=`;
        break;
    }

    tag += `${separator}${attribute}${written}`;
    previous = form;
  });

  if (selfClosing) {
    if (usual) {
      return `${tag}${previous === "unquoted" ? " " : ""}/>`;
    }
    const before =
      previous === "unquoted" ? whitespace(tc, 1) : whitespace(tc, 0);
    return `${tag}${before}/${whitespace(tc, 0)}>`;
  }
  if (usual) {
    return `${tag}>`;
  }
  const before = previous === "equals" ? "" : whitespace(tc, 0);
  return `${tag}${before}>`;
}

function writeNode(tc: TestCase, node: XmlNode): string {
  switch (node.kind) {
    case "element": {
      const usual = tc.draw(gs.booleans(), "usual");
      if (
        node.children.length === 0 &&
        tc.draw(gs.booleans(), "self-closing")
      ) {
        return writeTag(tc, node.name, node.attributes, true, usual);
      }
      const open = writeTag(tc, node.name, node.attributes, false, usual);
      const children = node.children.map((child) => writeNode(tc, child));
      const close = usual
        ? `</${node.name}>`
        : `</${whitespace(tc, 0)}${node.name}${whitespace(tc, 0)}>`;
      return `${open}${children.join("")}${close}`;
    }

    case "text":
      return encode(node.text, "text", drawStyle(tc, node.text.length));

    case "cdata":
      // `]]>` ends a section: it is split across two
      return `<![CDATA[${node.text.replaceAll("]]>", "]]]]><![CDATA[>")}]]>`;

    case "comment":
      // a `>` after a space can't end it with `-->` or `--!>`
      return `<!--${node.text.replaceAll(">", " >")}-->`;

    case "instruction":
      // nor with `?>`
      return `<?${node.text.replaceAll(">", " >")}?>`;

    case "declaration":
      return writeDeclaration(node.text);
  }
}

/**
 * `<!` and the text, which ends at its first `>`. The character after
 * `<!` is part of it, even a `>`; so is the one after `<!-`, which can't be
 * another `-`, as that starts a comment. After `<![`, the text can't be
 * `CDATA[`, which starts a CDATA section.
 */
function writeDeclaration(text: string): string {
  const first = text.charAt(0) || "D";
  const rest = text.slice(1);
  if (first === "-") {
    const second = rest.startsWith("-") || rest === "" ? "x" : rest.charAt(0);
    return `<!-${second}${rest.slice(1).replaceAll(">", "")}>`;
  }
  if (first === "[") {
    const body = rest.replaceAll(">", "");
    return body.startsWith(CDATA_START) ? `<![_${body}>` : `<![${body}>`;
  }
  return `<!${first}${rest.replaceAll(">", "")}>`;
}

const CDATA_START = "CDATA[";

/** Writes the nodes, drawing how. */
export function writeXml(tc: TestCase, nodes: readonly XmlNode[]): string {
  return nodes.map((node) => writeNode(tc, node)).join("");
}

// ---------------------------------------------------------------- anything

const PIECES = [
  "<",
  "?>",
  "--!>",
  "<!->",
  "<!>",
  "<![",
  "<![CDATA",
  ">",
  "/",
  "</",
  "/>",
  "<!",
  "<?",
  "<!--",
  "-->",
  "--",
  "-",
  "<![CDATA[",
  "]]>",
  "]",
  "[",
  "=",
  '"',
  "'",
  "&",
  "#",
  ";",
  "&amp;",
  "&lt",
  "&#",
  "&#x",
  "&#x41;",
  "&#65;",
  "&#0;",
  "&#xD800;",
  "&#x110000;",
  "&#X1F600;",
  "&nbsp;",
  "&AMP;",
  "<!DOCTYPE x [<!ENTITY e 'v'>]>",
  ...Array.from(WHITESPACE),
  "a",
  "row",
  "c",
  "x:r",
  "__proto__",
  "é",
  "😀",
  "\0",
];

// pieces of a worksheet, as Excel and others write them
const SHEET_PIECES = [
  '<row r="1" spans="1:3" x14ac:dyDescent="0.2">',
  "<row>",
  '<c r="A1" s="1" t="s">',
  '<c r="B1" t="inlineStr">',
  '<c r="C1"/>',
  "<c>",
  '<x:c r="A1">',
  "<v>",
  "1",
  "4.5E-3",
  "a &amp; b",
  "</v>",
  "</c>",
  "</x:c>",
  "</row>",
  '<f t="shared" ref="A1:A9" si="0">',
  "SUM(A1)",
  "</f>",
  '<f t="shared" si="0"/>',
  "<is>",
  '<t xml:space="preserve">',
  "</t>",
  "</is>",
  "<sheetData>",
  "</sheetData>",
];

/**
 * Any input: any characters, markup pieces in any order, documents and
 * pieces of worksheets with pieces cut out or put in.
 */
export const anyInput: gs.PrintableGenerator<string> = gs.oneOf(
  anyText({ maxSize: 300 }),
  gs
    .arrays(gs.oneOf(gs.sampledFrom(PIECES), anyText({ maxSize: 3 })), {
      maxSize: 200,
    })
    .map((pieces) => pieces.join("")),
  gs.composite((tc) => {
    let text = tc.draw(
      gs.oneOf(
        gs.composite((tc) => writeXml(tc, tc.draw(xmlDocuments(true)))),
        gs
          .arrays(gs.sampledFrom(SHEET_PIECES), { maxSize: 60 })
          .map((pieces) => pieces.join("")),
      ),
    );
    const edits = tc.draw(gs.integers({ minValue: 0, maxValue: 4 }));
    for (let i = 0; i < edits; i++) {
      const at = tc.draw(gs.integers({ minValue: 0, maxValue: text.length }));
      const end = tc.draw(gs.integers({ minValue: at, maxValue: text.length }));
      const insert = tc.draw(
        gs.oneOf(gs.just(""), gs.sampledFrom(PIECES), anyText({ maxSize: 8 })),
      );
      text = text.slice(0, at) + insert + text.slice(end);
    }
    return text;
  }),
);

/**
 * Ends whatever markup is open, in the scanner and in htmlparser2: quoted
 * values, tags, comments, CDATA sections, instructions and declarations.
 */
export const CLOSE_ALL = `"'"'-->]]>?>`;
