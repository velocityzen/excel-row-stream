import { Writable, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { StringDecoder } from "node:string_decoder";
import { toError } from "./helpers.js";

/**
 * The attributes of the tag being read, valid only while `onopentag` runs.
 * Nothing is sliced or decoded until it is asked for.
 */
export interface XmlAttributes {
  /** The decoded value of the first attribute named `name`, if any. */
  get(name: string): string | undefined;
  /** The name of every attribute, in order, repeats included. */
  names(): string[];
  /** @internal The first attribute of each name, but `__proto__`: for tests. */
  toObject(): Record<string, string>;
}

export interface XmlHandler {
  /**
   * The start of an element, by its local name: `row` for `<x:row>`.
   * Return `true` to be given the text inside it, at any depth.
   */
  onopentag?: (name: string, attributes: XmlAttributes) => boolean | undefined;
  /** Text inside an element that asked for it. It can come in pieces. */
  ontext?: (text: string) => void;
  /** The end of an element, by its local name. */
  onclosetag?: (name: string) => void;
}

/**
 * Holds the XML parser's next write while the consumer of its output is
 * full: `close` when `push()` returns false, `open` from `read()`.
 */
export class Gate {
  #open = true;
  #waiting: (() => void) | undefined;

  close(): void {
    this.#open = false;
  }

  open(): void {
    this.#open = true;
    const resume = this.#waiting;
    this.#waiting = undefined;
    resume?.();
  }

  wait(resume: () => void): void {
    if (this.#open) {
      resume();
    } else {
      this.#waiting = resume;
    }
  }
}

/** Turns a part's bytes into text, chunk by chunk. */
interface Decoder {
  write(bytes: Buffer): string;
  end(): string;
}

function utf8Decoder(): Decoder {
  const decoder = new StringDecoder("utf8");
  return { write: (bytes) => decoder.write(bytes), end: () => decoder.end() };
}

function utf16Decoder(encoding: "utf-16le" | "utf-16be"): Decoder {
  const decoder = new TextDecoder(encoding, { ignoreBOM: true });
  return {
    write: (bytes) => decoder.decode(bytes, { stream: true }),
    end: () => decoder.decode(),
  };
}

interface Encoding {
  /** the bytes a part in this encoding starts with */
  start: readonly number[];
  decoder: () => Decoder;
  /** how many of those bytes are a byte order mark, not text */
  bom: number;
}

/**
 * How a part's first bytes say it is encoded, as XML's appendix F reads
 * them: a byte order mark, or `<?` in UTF-16 without one. ECMA-376 allows
 * UTF-8 and UTF-16; any other start is UTF-8.
 */
const ENCODINGS: readonly Encoding[] = [
  { start: [0xef, 0xbb, 0xbf], decoder: utf8Decoder, bom: 3 },
  { start: [0xff, 0xfe], decoder: () => utf16Decoder("utf-16le"), bom: 2 },
  { start: [0xfe, 0xff], decoder: () => utf16Decoder("utf-16be"), bom: 2 },
  {
    start: [0x3c, 0x00, 0x3f, 0x00],
    decoder: () => utf16Decoder("utf-16le"),
    bom: 0,
  },
  {
    start: [0x00, 0x3c, 0x00, 0x3f],
    decoder: () => utf16Decoder("utf-16be"),
    bom: 0,
  },
];

const UTF8: Encoding = { start: [], decoder: utf8Decoder, bom: 0 };

/**
 * The encoding the first bytes show, or undefined while they could still
 * start more than one: at the end of the input, UTF-8.
 */
function detectEncoding(head: Uint8Array, end: boolean): Encoding | undefined {
  let undecided = false;
  for (const encoding of ENCODINGS) {
    const { start } = encoding;
    const length = Math.min(head.length, start.length);
    let same = true;
    for (let i = 0; i < length; i++) {
      if (head[i] !== start[i]) {
        same = false;
        break;
      }
    }
    if (!same) {
      continue;
    }
    if (length === start.length) {
      return encoding;
    }
    undecided = true;
  }
  return undecided && !end ? undefined : UTF8;
}

const TAB = 9;
const LF = 10;
const FF = 12;
const CR = 13;
const SPACE = 32;
const BANG = 33;
const DOUBLE_QUOTE = 34;
const HASH = 35;
const COLON = 58;
const AMPERSAND = 38;
const DASH = 45;
const SINGLE_QUOTE = 39;
const SLASH = 47;
const EQUALS = 61;
const GREATER = 62;
const QUESTION = 63;
const LEFT_BRACKET = 91;

function isWhitespace(c: number): boolean {
  return c === SPACE || c === LF || c === TAB || c === CR || c === FF;
}

/** A tag name ends at whitespace, `/` or `>`. */
function endsTagName(c: number): boolean {
  return c === GREATER || c === SLASH || isWhitespace(c);
}

/** An attribute name ends at whitespace, `=`, `/` or `>`. */
function endsAttributeName(c: number): boolean {
  return c === EQUALS || c === GREATER || c === SLASH || isWhitespace(c);
}

/** An unquoted value ends at whitespace or `>`: a `/` is part of it. */
function endsUnquotedValue(c: number): boolean {
  return c === GREATER || isWhitespace(c);
}

/** A character that can continue a reference: `#`, a digit or a letter. */
function isReferenceChar(c: number): boolean {
  return (
    c === HASH ||
    (c >= 48 && c <= 57) ||
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122)
  );
}

const REFERENCE =
  /&(?:#(?:[xX]([0-9A-Fa-f]+)|([0-9]+))|(lt|gt|amp|quot|apos));/g;

const ENTITIES: Record<string, string> = {
  lt: "<",
  gt: ">",
  amp: "&",
  quot: '"',
  apos: "'",
};

function replaceReference(
  _reference: string,
  hex: string | undefined,
  decimal: string | undefined,
  entity: string | undefined,
): string {
  if (entity !== undefined) {
    return ENTITIES[entity] ?? "";
  }

  const code =
    hex === undefined
      ? Number.parseInt(decimal ?? "", 10)
      : Number.parseInt(hex, 16);
  return code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)
    ? "�"
    : String.fromCodePoint(code);
}

/**
 * XML's five entities and character references; any other entity is left
 * as it is, and so is a reference without its `;`. A reference to NUL, a
 * surrogate or past U+10FFFF is U+FFFD.
 */
export function decodeXml(text: string): string {
  return text.includes("&") ? text.replace(REFERENCE, replaceReference) : text;
}

/**
 * Where each attribute of a tag is in its text: four numbers apiece, the
 * start and end of its name and of its value. A value that starts at -1 is
 * empty. The numbers are kept from tag to tag, so a tag allocates nothing.
 */
class TagAttributes implements XmlAttributes {
  #text = "";
  #count = 0;
  readonly #at: number[] = [];

  reset(text: string): void {
    this.#text = text;
    this.#count = 0;
  }

  addName(start: number, end: number): void {
    const at = this.#count++ * 4;
    const ranges = this.#at;
    ranges[at] = start;
    ranges[at + 1] = end;
    ranges[at + 2] = -1;
    ranges[at + 3] = -1;
  }

  /** The value of the attribute named last. */
  setValue(start: number, end: number): void {
    const at = (this.#count - 1) * 4;
    this.#at[at + 2] = start;
    this.#at[at + 3] = end;
  }

  get(name: string): string | undefined {
    const text = this.#text;
    const ranges = this.#at;
    const end = this.#count * 4;
    for (let at = 0; at < end; at += 4) {
      const start = ranges[at] ?? 0;
      if (
        (ranges[at + 1] ?? 0) - start === name.length &&
        text.startsWith(name, start)
      ) {
        return this.#value(at);
      }
    }
    return undefined;
  }

  names(): string[] {
    const names: string[] = [];
    for (let at = 0; at < this.#count * 4; at += 4) {
      names.push(this.#text.slice(this.#at[at], this.#at[at + 1]));
    }
    return names;
  }

  toObject(): Record<string, string> {
    const attributes: Record<string, string> = {};
    for (let at = 0; at < this.#count * 4; at += 4) {
      const name = this.#text.slice(this.#at[at], this.#at[at + 1]);
      if (name !== "__proto__" && !Object.hasOwn(attributes, name)) {
        attributes[name] = this.#value(at);
      }
    }
    return attributes;
  }

  #value(at: number): string {
    const start = this.#at[at + 2] ?? -1;
    return start === -1
      ? ""
      : decodeXml(this.#text.slice(start, this.#at[at + 3]));
  }
}

// where the scan of a tag stands, so it can go on in the next chunk
const TAG_NAME = 0;
const BEFORE_ATTRIBUTE = 1;
const ATTRIBUTE_NAME = 2;
const AFTER_ATTRIBUTE_NAME = 3;
const BEFORE_VALUE = 4;
const DOUBLE_QUOTED = 5;
const SINGLE_QUOTED = 6;
const UNQUOTED = 7;
const SELF_CLOSING = 8;
const CLOSE_TAG = 9;

// sections, which end at a sequence of characters
const COMMENT = 0;
const CDATA = 1;
const INSTRUCTION = 2;
const DECLARATION = 3;

/** How many characters at the end of a chunk can begin a section's end. */
const SECTION_TAIL = [3, 2, 1, 0];

/** The index after the end of a section from `from`, or -1. */
function sectionEnd(kind: number, text: string, from: number): number {
  switch (kind) {
    case COMMENT: {
      const dashes = text.indexOf("-->", from);
      const bang = text.indexOf("--!>", from);
      if (bang !== -1 && (dashes === -1 || bang < dashes)) {
        return bang + 4;
      }
      return dashes === -1 ? -1 : dashes + 3;
    }

    case CDATA: {
      const end = text.indexOf("]]>", from);
      return end === -1 ? -1 : end + 3;
    }

    case INSTRUCTION: {
      const end = text.indexOf("?>", from);
      return end === -1 ? -1 : end + 2;
    }

    default: {
      const end = text.indexOf(">", from);
      return end === -1 ? -1 : end + 1;
    }
  }
}

const CDATA_START = "CDATA[";

const LINE_BREAKS = /\r\n?/g;

// what the text carried over from the last chunk is
const NONE = 0;
/** the start of markup too short to tell what it is: `<`, `<!-`, `<![CDA` */
const PREFIX = 1;
/** a tag without its `>` */
const TAG = 2;
/** the end of a comment, CDATA section, declaration or instruction */
const SECTION = 3;
/** a reference at the end of text, without its `;` */
const REFERENCE_START = 4;

export interface XmlParserOptions {
  /** Holds each write until the consumer of the handler's output can take more. */
  gate?: Gate;
  /**
   * @internal Report all text, outside elements too, as if every element
   * asked for it: for tests that compare the parser with other XML parsers.
   */
  allText?: boolean;
}

/**
 * A streaming XML parser for the parts of an xlsx file: write it UTF-8, or
 * strings with `scan`. It reports to its handler only what the handler
 * reads: an element's local name, the attributes the handler asks for, and
 * the text of the elements whose text it asks for. Other text, and every
 * attribute not asked for, is skipped without being sliced or decoded.
 *
 * It reads tags, attributes and text as htmlparser2 does in XML mode:
 *
 * - Line breaks are read as XML says, before anything else: `\r\n` and a
 *   `\r` alone are `\n`. A `&#13;` reference is still `\r`. htmlparser2
 *   keeps them as they are.
 * - Text and attribute values are decoded with `decodeXml`.
 * - CDATA sections are text. Comments (to `-->` or `--!>`), processing
 *   instructions (to `?>`) and declarations (to `>`), `<!DOCTYPE>` among
 *   them, are skipped: nothing is read from a DTD. As in htmlparser2, the
 *   character after `<!`, or after `<!-` but for a second `-`, is part of
 *   the declaration, even a `>`.
 * - A `<` that can't start a tag, followed by whitespace or `>`, is text.
 * - Of attributes with the same name, the first counts.
 * - A close tag closes the innermost open element of its name, and every
 *   element inside it. A close tag of no open element is ignored.
 * - The end of the input closes every open element. Markup that the end of
 *   the input cuts off is not reported, but the text of an unclosed CDATA
 *   section is.
 *
 * Its work is linear in the input, however it is cut into chunks. Tags
 * written as Excel writes them, `<name a="value">`, `/>` and the close tag
 * of the innermost element as it opened, are read by a shorter path; any
 * other tag, or one a chunk cuts off, is read again from its start by the
 * full one, which reads the same.
 */
export class XmlParser extends Writable {
  readonly #handler: XmlHandler;
  readonly #gate: Gate | undefined;
  // the decoder, once the first bytes have shown the encoding; until then,
  // those bytes
  #decoder: Decoder | undefined;
  #head: Buffer = Buffer.alloc(0);
  readonly #attributes = new TagAttributes();

  // the open elements, innermost last: the names their close tags must
  // have, the names they are reported by, and whether they asked for text
  readonly #names: string[] = [];
  readonly #localNames: string[] = [];
  readonly #wantText: boolean[] = [];
  /** How many open elements asked for text: text is reported while > 0. */
  #textDepth: number;

  #pending = NONE;
  #carry = "";
  // the last chunk ended with "\r": a "\n" starting this one is the same
  // line break
  #afterCarriageReturn = false;
  #tagState = TAG_NAME;
  #section = COMMENT;

  // the tag being read
  #name = "";
  #localName = "";
  #selfClosing = false;

  constructor(handler: XmlHandler, { gate, allText }: XmlParserOptions = {}) {
    super({ decodeStrings: false });
    this.#handler = handler;
    this.#gate = gate;
    this.#textDepth = allText === true ? 1 : 0;
  }

  override _write(
    chunk: Buffer | string,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    try {
      this.scan(typeof chunk === "string" ? chunk : this.#decode(chunk));
    } catch (error) {
      callback(toError(error));
      return;
    }

    if (this.#gate) {
      this.#gate.wait(() => {
        callback();
      });
    } else {
      callback();
    }
  }

  override _final(callback: (error?: Error | null) => void): void {
    try {
      const rest = this.#decode(Buffer.alloc(0), true);
      this.scanEnd(rest + (this.#decoder?.end() ?? ""));
    } catch (error) {
      callback(toError(error));
      return;
    }
    callback();
  }

  /** The text of the next bytes, once the first bytes show the encoding. */
  #decode(bytes: Buffer, end = false): string {
    if (this.#decoder !== undefined) {
      return bytes.length === 0 ? "" : this.#decoder.write(bytes);
    }

    const head =
      this.#head.length === 0 ? bytes : Buffer.concat([this.#head, bytes]);
    const encoding = detectEncoding(head, end);
    if (encoding === undefined) {
      this.#head = head;
      return "";
    }

    this.#head = Buffer.alloc(0);
    this.#decoder = encoding.decoder();
    return this.#decoder.write(head.subarray(encoding.bom));
  }

  /** Parses the next piece of the text. */
  scan(input: string): void {
    let chunk = input;
    if (this.#afterCarriageReturn && chunk !== "") {
      this.#afterCarriageReturn = false;
      if (chunk.charCodeAt(0) === LF) {
        chunk = chunk.slice(1);
      }
    }
    if (chunk.includes("\r")) {
      this.#afterCarriageReturn = chunk.endsWith("\r");
      chunk = chunk.replace(LINE_BREAKS, "\n");
    }

    let text = chunk;
    let from = 0;

    switch (this.#pending) {
      case NONE:
        break;

      case TAG: {
        // only the new chunk is scanned for the tag's end
        const end = this.#scanTag(chunk, 0, false);
        if (end === -1) {
          this.#carry += chunk;
          return;
        }

        const tag = this.#carry + chunk.slice(0, end + 1);
        this.#clearPending();
        this.#completeTag(tag);
        from = end + 1;
        break;
      }

      case REFERENCE_START: {
        let end = 0;
        while (end < chunk.length && isReferenceChar(chunk.charCodeAt(end))) {
          end++;
        }
        if (end === chunk.length) {
          this.#carry += chunk;
          return;
        }

        text = this.#carry + chunk;
        this.#clearPending();
        break;
      }

      case SECTION: {
        text = this.#carry + chunk;
        this.#clearPending();
        from = this.#skipSection(text, 0, this.#section);
        if (from === -1) {
          return;
        }
        break;
      }

      default:
        text = this.#carry + chunk;
        this.#clearPending();
    }

    this.#scan(text, from);
  }

  /** Parses the last piece of the text, and closes every open element. */
  scanEnd(chunk = ""): void {
    if (chunk !== "") {
      this.scan(chunk);
    }

    // a reference is only kept while text is reported
    if (this.#pending === REFERENCE_START) {
      this.#text(this.#carry);
    } else if (this.#pending === SECTION && this.#section === CDATA) {
      this.#rawText(this.#carry, 0, this.#carry.length);
    }
    this.#clearPending();
    this.#afterCarriageReturn = false;

    this.#closeTo(0);
  }

  /** Closes the open elements, innermost first, until `depth` are left. */
  #closeTo(depth: number): void {
    const names = this.#names;
    while (names.length > depth) {
      // popped before the call: with no handler, its arguments aren't evaluated
      names.pop();
      const name = this.#localNames.pop() ?? "";
      if (this.#wantText.pop() === true) {
        this.#textDepth--;
      }
      this.#handler.onclosetag?.(name);
    }
  }

  #clearPending(): void {
    this.#pending = NONE;
    this.#carry = "";
  }

  /** Keeps the text from `from` for the next chunk; returns -1. */
  #wait(text: string, from: number, pending: number): -1 {
    this.#pending = pending;
    this.#carry = text.slice(from);
    return -1;
  }

  #text(raw: string): void {
    if (raw !== "") {
      this.#handler.ontext?.(decodeXml(raw));
    }
  }

  /** Text from `from` to `to`, reported as it is if text is wanted. */
  #rawText(text: string, from: number, to: number): void {
    if (this.#textDepth > 0 && to > from) {
      this.#handler.ontext?.(text.slice(from, to));
    }
  }

  #scan(text: string, from: number): void {
    const length = text.length;
    let i = from;
    while (i < length) {
      const lt = text.indexOf("<", i);
      if (lt === -1) {
        if (this.#textDepth > 0) {
          this.#textToEnd(text, i);
        }
        return;
      }

      if (lt > i && this.#textDepth > 0) {
        this.#text(text.slice(i, lt));
      }

      i = this.#markup(text, lt);
      if (i === -1) {
        return;
      }
    }
  }

  /** Text to the end of the chunk, but for a reference the end cuts off. */
  #textToEnd(text: string, from: number): void {
    let end = text.length;
    while (end > from && isReferenceChar(text.charCodeAt(end - 1))) {
      end--;
    }

    if (end > from && text.charCodeAt(end - 1) === AMPERSAND) {
      this.#text(text.slice(from, end - 1));
      this.#wait(text, end - 1, REFERENCE_START);
    } else {
      this.#text(text.slice(from));
    }
  }

  /** Reads the markup at `lt`; returns the index after it, or -1. */
  #markup(text: string, lt: number): number {
    if (lt + 1 === text.length) {
      return this.#wait(text, lt, PREFIX);
    }

    const c = text.charCodeAt(lt + 1);
    if (c === SLASH) {
      // most close tags close the innermost element, written as it opened
      const last = this.#names.length - 1;
      const innermost = this.#names[last];
      if (innermost !== undefined) {
        const end = lt + 2 + innermost.length;
        if (
          text.charCodeAt(end) === GREATER &&
          text.startsWith(innermost, lt + 2)
        ) {
          this.#closeTo(last);
          return end + 1;
        }
      }

      const gt = text.indexOf(">", lt + 2);
      if (gt === -1) {
        this.#tagState = CLOSE_TAG;
        return this.#wait(text, lt, TAG);
      }

      this.#closeTag(text, lt + 2, gt);
      return gt + 1;
    }

    if (c === BANG) {
      return this.#declaration(text, lt);
    }

    if (c === QUESTION) {
      return this.#skipSection(text, lt + 2, INSTRUCTION);
    }

    if (c === GREATER || isWhitespace(c)) {
      this.#rawText(text, lt, lt + 1);
      return lt + 1;
    }

    let gt = this.#simpleTag(text, lt + 1);
    if (gt === -1) {
      this.#tagState = TAG_NAME;
      this.#attributes.reset(text);
      gt = this.#scanTag(text, lt + 1, true);
      if (gt === -1) {
        return this.#wait(text, lt, TAG);
      }
    }

    this.#openTag();
    return gt + 1;
  }

  /**
   * Reads the open tag whose name starts at `from` if it is written the
   * usual way: a name, then names with values in double quotes after
   * whitespace or a quote, then `>` or `/>`. Returns the index of its `>`,
   * or -1 for a tag written any other way, or that the text cuts off,
   * which `#scanTag` reads from the start again. It records what
   * `#scanTag` records. A control character in a name, which isn't
   * whitespace, sends the tag to `#scanTag` too: it ends the attribute
   * name loop before any name.
   */
  // eslint-disable-next-line complexity -- the hot path: one loop over a tag's characters
  #simpleTag(text: string, from: number): number {
    const length = text.length;
    let i = from;
    let c = 0;
    let colon = -1;
    for (; i < length; i++) {
      c = text.charCodeAt(i);
      if (c <= SPACE || c === GREATER || c === SLASH) {
        break;
      }
      if (c === COLON && colon === -1) {
        colon = i;
      }
    }
    if (i === length) {
      return -1;
    }
    const name = text.slice(from, i);
    this.#name = name;
    this.#localName = colon === -1 ? name : text.slice(colon + 1, i);

    const attributes = this.#attributes;
    attributes.reset(text);
    for (;;) {
      while (i < length && isWhitespace((c = text.charCodeAt(i)))) {
        i++;
      }
      if (i === length) {
        return -1;
      }
      if (c === GREATER) {
        this.#selfClosing = false;
        return i;
      }
      if (c === SLASH) {
        if (i + 1 < length && text.charCodeAt(i + 1) === GREATER) {
          this.#selfClosing = true;
          return i + 1;
        }
        return -1;
      }

      const start = i;
      for (; i < length; i++) {
        c = text.charCodeAt(i);
        if (c <= SPACE || c === EQUALS || c === GREATER || c === SLASH) {
          break;
        }
      }
      if (
        c !== EQUALS ||
        i === start ||
        i + 1 === length ||
        text.charCodeAt(i + 1) !== DOUBLE_QUOTE
      ) {
        return -1;
      }
      const close = text.indexOf('"', i + 2);
      if (close === -1) {
        return -1;
      }
      attributes.addName(start, i);
      attributes.setValue(i + 2, close);
      i = close + 1;
    }
  }

  /** `<!` at `lt`: a comment, a CDATA section or a declaration. */
  #declaration(text: string, lt: number): number {
    const length = text.length;
    if (lt + 2 === length) {
      return this.#wait(text, lt, PREFIX);
    }

    const c = text.charCodeAt(lt + 2);
    if (c === DASH) {
      if (lt + 3 === length) {
        return this.#wait(text, lt, PREFIX);
      }
      return text.charCodeAt(lt + 3) === DASH
        ? this.#skipSection(text, lt + 4, COMMENT)
        : this.#skipSection(text, lt + 4, DECLARATION);
    }

    if (c === LEFT_BRACKET) {
      // a declaration from the first character that isn't `CDATA[`
      for (let k = 0; k < CDATA_START.length; k++) {
        const at = lt + 3 + k;
        if (at === length) {
          return this.#wait(text, lt, PREFIX);
        }
        if (text.charCodeAt(at) !== CDATA_START.charCodeAt(k)) {
          return this.#skipSection(text, at, DECLARATION);
        }
      }
      return this.#skipSection(text, lt + 9, CDATA);
    }

    return this.#skipSection(text, lt + 3, DECLARATION);
  }

  /** Skips a section from `from`, reporting the text of a CDATA section. */
  #skipSection(text: string, from: number, kind: number): number {
    const end = sectionEnd(kind, text, from);
    if (end !== -1) {
      if (kind === CDATA) {
        this.#rawText(text, from, end - 3);
      }
      return end;
    }

    // the end of the chunk may begin the section's end
    const keep = Math.max(from, text.length - (SECTION_TAIL[kind] ?? 0));
    if (kind === CDATA) {
      this.#rawText(text, from, keep);
    }
    this.#section = kind;
    return this.#wait(text, keep, SECTION);
  }

  /** A whole tag, `<` to `>`, read over more than one chunk. */
  #completeTag(tag: string): void {
    if (tag.charCodeAt(1) === SLASH) {
      this.#closeTag(tag, 2, tag.length - 1);
      return;
    }

    this.#tagState = TAG_NAME;
    this.#attributes.reset(tag);
    this.#scanTag(tag, 1, true);
    this.#openTag();
  }

  #openTag(): void {
    const localName = this.#localName;
    const wantsText =
      this.#handler.onopentag?.(localName, this.#attributes) === true;
    if (this.#selfClosing) {
      this.#handler.onclosetag?.(localName);
      return;
    }

    this.#names.push(this.#name);
    this.#localNames.push(localName);
    this.#wantText.push(wantsText);
    if (wantsText) {
      this.#textDepth++;
    }
  }

  /**
   * The close tag whose name starts at `from`, after any whitespace, and
   * ends at whitespace, `/` or `>`; `gt` is its `>`. As in htmlparser2, a
   * close tag without a name, `</>`, is text.
   */
  #closeTag(text: string, from: number, gt: number): void {
    // most close tags close the innermost element, written as it opened
    const names = this.#names;
    const last = names.length - 1;
    const innermost = names[last];
    if (innermost?.length === gt - from && text.startsWith(innermost, from)) {
      this.#closeTo(last);
      return;
    }

    let start = from;
    while (start < gt && isWhitespace(text.charCodeAt(start))) {
      start++;
    }
    if (start === gt) {
      this.#rawText(text, from - 2, gt + 1);
      return;
    }

    let end = start;
    while (end < gt) {
      const c = text.charCodeAt(end);
      if (c === SLASH || isWhitespace(c)) {
        break;
      }
      end++;
    }

    const index = names.lastIndexOf(text.slice(start, end));
    if (index !== -1) {
      this.#closeTo(index);
    }
  }

  /**
   * Scans a tag from `from` in the state `#tagState`; returns the index of
   * its `>`, or -1 when the text ends first, keeping the state. With
   * `record`, it reads the name of an open tag, which must start at `from`,
   * and where its attributes are. Names are read in loops of their own:
   * most of a tag is names and quoted values.
   */
  // eslint-disable-next-line complexity -- the hot path: one loop over a tag's characters
  #scanTag(text: string, from: number, record: boolean): number {
    const length = text.length;
    let state = this.#tagState;
    // where the attribute name or value being read starts
    let mark = from;
    let i = from;

    while (i < length) {
      switch (state) {
        case TAG_NAME:
          while (i < length && !endsTagName(text.charCodeAt(i))) {
            i++;
          }
          if (i < length) {
            if (record) {
              this.#setName(text.slice(from, i));
            }
            state = BEFORE_ATTRIBUTE;
          }
          break;

        case BEFORE_ATTRIBUTE: {
          const c = text.charCodeAt(i);
          if (c === GREATER) {
            this.#selfClosing = false;
            return i;
          }
          if (c === SLASH) {
            state = SELF_CLOSING;
          } else if (!isWhitespace(c)) {
            mark = i;
            state = ATTRIBUTE_NAME;
          }
          i++;
          break;
        }

        case ATTRIBUTE_NAME:
          while (i < length && !endsAttributeName(text.charCodeAt(i))) {
            i++;
          }
          if (i < length) {
            if (record) {
              this.#attributes.addName(mark, i);
            }
            state = AFTER_ATTRIBUTE_NAME;
          }
          break;

        case AFTER_ATTRIBUTE_NAME: {
          // an attribute without `=` keeps the empty value it was added with
          const c = text.charCodeAt(i);
          if (c === GREATER || c === SLASH) {
            state = BEFORE_ATTRIBUTE;
            break;
          }
          if (c === EQUALS) {
            state = BEFORE_VALUE;
          } else if (!isWhitespace(c)) {
            mark = i;
            state = ATTRIBUTE_NAME;
          }
          i++;
          break;
        }

        case BEFORE_VALUE: {
          const c = text.charCodeAt(i);
          if (c === DOUBLE_QUOTE) {
            mark = i + 1;
            state = DOUBLE_QUOTED;
          } else if (c === SINGLE_QUOTE) {
            mark = i + 1;
            state = SINGLE_QUOTED;
          } else if (!isWhitespace(c)) {
            mark = i;
            state = UNQUOTED;
            break;
          }
          i++;
          break;
        }

        case DOUBLE_QUOTED:
        case SINGLE_QUOTED: {
          const close = text.indexOf(state === DOUBLE_QUOTED ? '"' : "'", i);
          if (close === -1) {
            i = length;
            break;
          }
          if (record) {
            this.#attributes.setValue(mark, close);
          }
          state = BEFORE_ATTRIBUTE;
          i = close + 1;
          break;
        }

        case UNQUOTED:
          while (i < length && !endsUnquotedValue(text.charCodeAt(i))) {
            i++;
          }
          if (i < length) {
            if (record) {
              this.#attributes.setValue(mark, i);
            }
            state = BEFORE_ATTRIBUTE;
          }
          break;

        case SELF_CLOSING: {
          const c = text.charCodeAt(i);
          if (c === GREATER) {
            this.#selfClosing = true;
            return i;
          }
          if (isWhitespace(c)) {
            i++;
          } else {
            state = BEFORE_ATTRIBUTE;
          }
          break;
        }

        default: {
          // CLOSE_TAG
          const gt = text.indexOf(">", i);
          if (gt !== -1) {
            return gt;
          }
          i = length;
        }
      }
    }

    this.#tagState = state;
    return -1;
  }

  /** `x:row` is closed by `</x:row>`, and reported as `row`. */
  #setName(name: string): void {
    this.#name = name;
    const colon = name.indexOf(":");
    this.#localName = colon === -1 ? name : name.slice(colon + 1);
  }
}

export interface ParseXmlOptions extends XmlParserOptions {
  signal?: AbortSignal;
}

export async function parseXml(
  source: Readable,
  handler: XmlHandler,
  { signal, ...options }: ParseXmlOptions = {},
): Promise<void> {
  await pipeline(source, new XmlParser(handler, options), { signal });
}
