import { Readable } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { describe, expect, test } from "vitest";
import {
  decodeXml,
  Gate,
  parseXml,
  XmlParser,
  type XmlHandler,
} from "../lib/xml.js";
import {
  eventCollector,
  keepText,
  scan,
  scanText,
  scanWithHtmlparser2,
  type XmlEvent,
} from "./support/xml.js";
import { encodeText } from "./support/xlsx.js";

const open = (
  name: string,
  attributes: Record<string, string> = {},
): XmlEvent => ["open", name, attributes];
const close = (name: string): XmlEvent => ["close", name];
const text = (value: string): XmlEvent => ["text", value];

/** The input in one chunk, one UTF-16 unit at a time, and in halves. */
function chunkings(input: string): string[][] {
  const half = Math.floor(input.length / 2);
  return [[input], input.split(""), [input.slice(0, half), input.slice(half)]];
}

/** The same events however the input is cut. */
function expectScan(input: string, expected: readonly XmlEvent[]): void {
  for (const chunks of chunkings(input)) {
    expect(scan(chunks)).toStrictEqual(expected);
  }
}

describe("XmlParser reads what htmlparser2 reads", () => {
  const cases: [string, XmlEvent[]][] = [
    // elements
    ["<a>t</a>", [open("a"), text("t"), close("a")]],
    // names are reported without their prefix, and closed with it
    ["<x:row/>", [open("row"), close("row")]],
    ["<a:b:c/>", [open("b:c"), close("b:c")]],
    [
      "<x:row><c/></row>t</x:row>",
      [open("row"), open("c"), close("c"), text("t"), close("row")],
    ],
    ["<a\n/>t", [open("a"), close("a"), text("t")]],
    ["<a / >t", [open("a"), close("a"), text("t")]],
    ["<a/b>t", [open("a", { b: "" }), text("t"), close("a")]],
    // a close tag closes the innermost of its name, and all inside it
    [
      "<a><b><c></b>t</a>",
      [
        open("a"),
        open("b"),
        open("c"),
        close("c"),
        close("b"),
        text("t"),
      ].concat([close("a")]),
    ],
    ["<a><a></a>t", [open("a"), open("a"), close("a"), text("t"), close("a")]],
    ["</b><a>t", [open("a"), text("t"), close("a")]],
    ["<a></ a>t", [open("a"), close("a"), text("t")]],
    ["<a></a b>t", [open("a"), close("a"), text("t")]],
    ["<a></a/b>t", [open("a"), close("a"), text("t")]],
    ["</>t", [text("</>t")]],
    ["</ \n>t", [text("</ \n>t")]],
    // a `<` before whitespace or `>` is text
    ["a < b <> c", [text("a < b <> c")]],
    // attributes
    [
      `<c r="A1" t='s' s=1>`,
      [open("c", { r: "A1", t: "s", s: "1" }), close("c")],
    ],
    ["<a b = \"1\"\tc\n=\n'2'>", [open("a", { b: "1", c: "2" }), close("a")]],
    ["<a b>t", [open("a", { b: "" }), text("t"), close("a")]],
    ["<a b= >t", [open("a", { b: "" }), text("t"), close("a")]],
    ["<a b c>", [open("a", { b: "", c: "" }), close("a")]],
    ["<a b=c/>t", [open("a", { b: "c/" }), text("t"), close("a")]],
    [`<a b="1"c='2'>`, [open("a", { b: "1", c: "2" }), close("a")]],
    [`<a b=" > ">`, [open("a", { b: " > " }), close("a")]],
    [`<a b="&lt;&#x41;">`, [open("a", { b: "<A" }), close("a")]],
    // a name can start with `=`
    [`<a ="v">`, [open("a", { '="v"': "" }), close("a")]],
    ["<a =x=1>", [open("a", { "=x": "1" }), close("a")]],
    // the first of a name counts, and `__proto__` is skipped
    [
      `<a x="1" x="2" __proto__="p" toString="s">`,
      [open("a", { x: "1", toString: "s" }), close("a")],
    ],
    // text and references
    ["a&amp;b&lt;&gt;&quot;&apos;", [text(`a&b<>"'`)]],
    ["&#65;&#x41;&#X41;&#00065;", [text("AAAA")]],
    ["&#0;&#xD800;&#x110000;", [text("���")]],
    ["&AMP;&nbsp;&amp&#;&#x;", [text("&AMP;&nbsp;&amp&#;&#x;")]],
    ["&amp;lt;", [text("&lt;")]],
    // CDATA is text as it is
    ["<![CDATA[<a>&amp;]]>t", [text("<a>&amp;t")]],
    ["<![CDATA[a]]]>t", [text("a]t")]],
    ["<![CDATA[]]>", []],
    ["<![CDATA[x]", [text("x]")]],
    // comments end at `-->` or `--!>`
    ["<!-- a > b -->t", [text("t")]],
    ["<!---->t", [text("t")]],
    ["<!-->t-->u", [text("u")]],
    ["<!--a--!>t", [text("t")]],
    ["<!--a--!->t-->u", [text("u")]],
    ["<!--a--->t", [text("t")]],
    // instructions end at `?>`
    [`<?xml version="1.0"?>t`, [text("t")]],
    ["<?x>?>t", [text("t")]],
    // declarations end at `>`, but the character after `<!` is theirs
    ["<!DOCTYPE x>t", [text("t")]],
    ["<!DOCTYPE x [<!ENTITY e 'v'>]>&e;", [text("]>&e;")]],
    ["<!>t>u", [text("u")]],
    ["<!->t>u", [text("u")]],
    ["<!-x>t", [text("t")]],
    ["<![CDATX>t", [text("t")]],
    ["<![>t", [text("t")]],
  ];

  test.each(cases)("%j", (input, expected) => {
    expectScan(input, expected);
    expect(scanWithHtmlparser2(input)).toStrictEqual(expected);
  });
});

describe("XmlParser reads tags written the usual way, or one step from it", () => {
  // the parser reads `<name a="value">`, `/>` and the close tag of the
  // innermost element by a path of its own; each of these strays from it
  // at one point, and must read as htmlparser2 reads it, cut anywhere
  const usual = [
    '<x><c r="A1" s="1" t="s"><v>1</v></c></x>',
    '<x><c r="A1"s="1"/></x>',
    '<x:c r="A1" x:t="s"></x:c>',
    '<a:b:c a:b:c="1"></a:b:c>',
    '<x>\n\t<c\tr="A1"\n s="1"\f/></x>',
    '<x><c r="a>b" s="1"></c></x>',
    '<x><c r="A1" r="A2"></c></x>',
  ];
  const strays = [
    // values not in double quotes, or not right after `=`
    '<x><c r=A1 s="1"></c></x>',
    "<x><c r='A1' s=\"1\"></c></x>",
    '<x><c r ="A1" s="1"></c></x>',
    '<x><c r= "A1" s="1"></c></x>',
    '<x><c r="A1" s></c></x>',
    '<x><c s r="A1"></c></x>',
    '<x><c r="A1" s=></c></x>',
    "<x><c r=></c></x>",
    // quotes where a usual tag has none
    '<x><c r=A1" s="1"></c></x>',
    '<x><c s "1" r="A1"></c></x>',
    '<x><c s>"1"</c></x>',
    '<x><c s/"1"></c></x>',
    // names that start with `=`, or hold a control character
    '<x><c =r="A1" s="1"></c></x>',
    '<x><c\u0001r="A1"></c\u0001r></x>',
    '<x><c r\u0001="A1" s="1"></c></x>',
    // a `/` that doesn't end the tag
    '<x><c r="A1" / ></x>',
    '<x><c r="A1"/ s="1"></c></x>',
    '<x><c/ r="A1"></c></x>',
    // close tags that aren't the innermost element's, as it opened
    "<x><c></c ></x>",
    "<x><c></ c></x>",
    "<x><c></cc></c></x>",
    "<x:c><c></x:c>",
    "<x><c></x>",
    "<x><c></>t</c></x>",
  ];

  test.each([...usual, ...strays])("%j", (input) => {
    const expected = scanWithHtmlparser2(input);
    for (let at = 0; at <= input.length; at++) {
      expect(scan([input.slice(0, at), input.slice(at)])).toStrictEqual(
        expected,
      );
    }
  });

  test("records the attributes of a usual tag", () => {
    expect(scan(['<x:c r="A&amp;1" x:t="" s="1"/>'])).toStrictEqual([
      open("c", { r: "A&1", "x:t": "", s: "1" }),
      close("c"),
    ]);
  });
});

describe("XmlParser reads line breaks as XML does", () => {
  // found in workbooks LibreOffice saved: text kept a "\r" before each "\n"
  const cases: [string, XmlEvent[]][] = [
    ["<t>a\r\nb</t>", [open("t"), text("a\nb"), close("t")]],
    ["<t>a\rb</t>", [open("t"), text("a\nb"), close("t")]],
    ["<t>\r\r\n\n\r</t>", [open("t"), text("\n\n\n\n"), close("t")]],
    // a reference is the character itself
    ["<t>a&#13;\nb&#xD;</t>", [open("t"), text("a\r\nb\r"), close("t")]],
    ["<t>_x000D_\r\n</t>", [open("t"), text("_x000D_\n"), close("t")]],
    ["<![CDATA[a\r\nb\r]]>", [text("a\nb\n")]],
    [
      `<c a="x\r\ny\r" b='&#13;'/>`,
      [open("c", { a: "x\ny\n", b: "\r" }), close("c")],
    ],
    // between attributes and in skipped markup, a line break is whitespace
    [
      "<c\r\na='1'\r/><!--\r\n-->t\r",
      [open("c", { a: "1" }), close("c"), text("t\n")],
    ],
  ];

  test.each(cases)("%j", (input, expected) => {
    expectScan(input, expected);
    expect(scanWithHtmlparser2(input)).toStrictEqual(expected);
  });

  test("a \\r ending a chunk is joined with the \\n that starts the next", () => {
    expect(scan(["<t>a\r", "\nb</t>"])).toStrictEqual([
      open("t"),
      text("a\nb"),
      close("t"),
    ]);
    expect(scan(["<t>a\r", "", "\nb</t>"])).toStrictEqual([
      open("t"),
      text("a\nb"),
      close("t"),
    ]);
    expect(scan(["<t>a\r", "b\n</t>"])).toStrictEqual([
      open("t"),
      text("a\nb\n"),
      close("t"),
    ]);
    expect(scan(["<t a='\r", "\n'>"])).toStrictEqual([
      open("t", { a: "\n" }),
      close("t"),
    ]);
  });
});

describe("XmlParser at the end of the input", () => {
  // htmlparser2 reports the cut-off markup as text
  const cases: [string, XmlEvent[]][] = [
    ["<v>12<", [open("v"), text("12"), close("v")]],
    ["<v>12</v", [open("v"), text("12"), close("v")]],
    [`a<b c="d`, [text("a")]],
    ["a<b c", [text("a")]],
    ["a<!-- x", [text("a")]],
    ["a<!-", [text("a")]],
    ["a<![CDA", [text("a")]],
    ["a<?x", [text("a")]],
    ["a<!DOCTYPE", [text("a")]],
  ];

  test.each(cases)("%j", (input, expected) => {
    expectScan(input, expected);
  });

  test("closes every open element", () => {
    expectScan("<a><b><c>t", [
      open("a"),
      open("b"),
      open("c"),
      text("t"),
      close("c"),
      close("b"),
      close("a"),
    ]);
  });

  test("reports a reference the end cuts off as text", () => {
    expectScan("a&am", [text("a&am")]);
    expectScan("a&#x4", [text("a&#x4")]);
  });

  test("scanEnd() takes a last chunk", () => {
    const { handler, events } = eventCollector();
    const parser = new XmlParser(handler);
    parser.scan("<a>t");
    parser.scanEnd("</a>");
    expect(events).toStrictEqual([open("a"), text("t"), close("a")]);
  });
});

describe("XmlParser with a partial handler", () => {
  /**
   * The handler, which throws if onclosetag, which it lacks, is asked for
   * too often: a parser that loops on a missing onclosetag fails rather
   * than hangs.
   */
  function guarded(handler: XmlHandler): XmlHandler {
    let reads = 0;
    return new Proxy(handler, {
      get(target, property, receiver) {
        if (property === "onclosetag" && ++reads > 100) {
          throw new Error("onclosetag is asked for over and over");
        }
        return Reflect.get(target, property, receiver) as unknown;
      },
    });
  }

  test("closes elements without onclosetag", () => {
    const opened: string[] = [];
    const parser = new XmlParser(
      guarded({
        onopentag(name) {
          opened.push(name);
          return true;
        },
      }),
    );
    parser.scan("<a><b><c></b><d>t");
    parser.scanEnd();
    expect(opened).toStrictEqual(["a", "b", "c", "d"]);
  });

  test("an empty handler", () => {
    const parser = new XmlParser(guarded({}), { allText: true });
    parser.scan("<a b='1'>t<![CDATA[c]]><b/><c></a><d>");
    expect(() => {
      parser.scanEnd();
    }).not.toThrow();
  });
});

describe("XmlParser reports only what the handler reads", () => {
  test("an attribute when it is asked for, the first of its name", () => {
    const seen: unknown[] = [];
    const parser = new XmlParser({
      onopentag(name, attributes) {
        seen.push([
          name,
          attributes.get("r"),
          attributes.get("x"),
          attributes.get("e"),
          attributes.get("R"),
          attributes.names(),
          attributes.toObject(),
        ]);
      },
    });
    parser.scan(`<x:c r="A1" x='&lt;' r="B2" e x:r="p" __proto__="q"/>`);
    parser.scanEnd();
    expect(seen).toStrictEqual([
      [
        "c",
        "A1",
        "<",
        "",
        undefined,
        ["r", "x", "r", "e", "x:r", "__proto__"],
        { r: "A1", x: "<", e: "", "x:r": "p" },
      ],
    ]);
  });

  const wantsV = (name: string): boolean => name === "v";

  test.each<[string, XmlEvent[]]>([
    [
      "<c><f>SUM(A1)</f><v>3</v></c>",
      [
        open("c"),
        open("f"),
        close("f"),
        open("v"),
        text("3"),
        close("v"),
        close("c"),
      ],
    ],
    // inside it at any depth, until it closes
    [
      "<v>1<b>2</b>3</v>4",
      [
        open("v"),
        text("1"),
        open("b"),
        text("2"),
        close("b"),
        text("3"),
        close("v"),
      ],
    ],
    [
      "<c><v>1<b>2</c>3",
      [
        open("c"),
        open("v"),
        text("1"),
        open("b"),
        text("2"),
        close("b"),
        close("v"),
        close("c"),
      ],
    ],
    [
      "<v><v>1</v>2</v>3",
      [open("v"), open("v"), text("1"), close("v"), text("2"), close("v")],
    ],
    // references, CDATA, and markup that is text
    [
      "<v/>t<v>&amp;<![CDATA[<]]>< </></v>&lt;",
      [open("v"), close("v"), open("v"), text("&<< </>"), close("v")],
    ],
    ["a&amp<a>&lt;<![CDATA[x]]></a>< </>", [open("a"), close("a")]],
    ["<v>a&am", [open("v"), text("a&am"), close("v")]],
    ["<a>a&am", [open("a"), close("a")]],
    ["<v><![CDATA[x", [open("v"), text("x"), close("v")]],
    ["<a><![CDATA[x", [open("a"), close("a")]],
  ])("text of %j", (input, expected) => {
    expect(keepText(scan([input]), wantsV)).toStrictEqual(expected);
    for (const chunks of chunkings(input)) {
      expect(scanText(chunks, wantsV)).toStrictEqual(expected);
    }
  });
});

describe("XmlParser as a stream", () => {
  test("reads UTF-8 cut inside a character", async () => {
    const bytes = Buffer.from("<v>€😀</v>");
    const { handler, events } = eventCollector();
    await parseXml(
      Readable.from([...bytes].map((byte) => Buffer.from([byte]))),
      handler,
    );
    expect(events).toStrictEqual([open("v"), text("€😀"), close("v")]);
  });

  /** The events of the bytes, a byte at a time and in one chunk. */
  async function eventsOf(bytes: Buffer): Promise<XmlEvent[][]> {
    const results: XmlEvent[][] = [];
    for (const pieces of [
      [...bytes].map((byte) => Buffer.from([byte])),
      [bytes],
    ]) {
      const { handler, events } = eventCollector();
      await parseXml(Readable.from(pieces), handler);
      results.push(events);
    }
    return results;
  }

  const DOCUMENT = '<?xml version="1.0"?><v a="é">€😀</v>';
  const EVENTS = [open("v", { a: "é" }), text("€😀"), close("v")];

  test.each([
    ["UTF-8 with a byte order mark", "utf8-bom"],
    ["UTF-16LE with a byte order mark", "utf16le-bom"],
    ["UTF-16BE with a byte order mark", "utf16be-bom"],
    // without one, the `<?` they start with tells them apart
    ["UTF-16LE", "utf16le"],
    ["UTF-16BE", "utf16be"],
  ] as const)("reads %s, cut anywhere", async (_name, encoding) => {
    for (const events of await eventsOf(encodeText(DOCUMENT, encoding))) {
      expect(events).toStrictEqual(EVENTS);
    }
  });

  test("keeps a U+FEFF after the byte order mark as text", async () => {
    const xml = "\uFEFF<v>x</v>";
    for (const encoding of ["utf8-bom", "utf16le-bom"] as const) {
      const { handler, events } = eventCollector();
      await parseXml(Readable.from([encodeText(xml, encoding)]), handler, {
        allText: true,
      });
      expect(events).toStrictEqual([
        text("\uFEFF"),
        open("v"),
        text("x"),
        close("v"),
      ]);
    }
  });

  test.each([
    ["nothing", ""],
    ["a lone <", "<"],
    ["the start of UTF-16 <?", "<\0"],
  ])("reads %s, too short to tell, as UTF-8", async (_name, input) => {
    for (const events of await eventsOf(Buffer.from(input, "latin1"))) {
      expect(events).toStrictEqual([]);
    }
  });

  test("fails with what its handler throws, as it reads or at the end", async () => {
    const fail = (): never => {
      throw new Error("handler");
    };
    await expect(
      parseXml(Readable.from(["<a>"]), { onopentag: fail }),
    ).rejects.toThrow("handler");
    await expect(
      parseXml(Readable.from(["<a>"]), { onclosetag: fail }),
    ).rejects.toThrow("handler");
  });

  test("holds the next write until its gate opens", async () => {
    const gate = new Gate();
    const opened: string[] = [];
    const parsing = parseXml(
      Readable.from(["<a/>", "<b/>"]),
      {
        onopentag(name) {
          opened.push(name);
          gate.close();
        },
      },
      { gate },
    );
    await setImmediate();
    expect(opened).toStrictEqual(["a"]);
    gate.open();
    await setImmediate();
    expect(opened).toStrictEqual(["a", "b"]);
    gate.open();
    await parsing;
  });
});

describe("decodeXml", () => {
  test.each([
    ["", ""],
    ["plain", "plain"],
    ["&lt;&gt;&amp;&quot;&apos;", `<>&"'`],
    ["&#65;&#x41;&#X41;&#0000065;&#x00041;", "AAAAA"],
    ["&#x1F600;&#128512;", "😀😀"],
    ["&#x10FFFF;", "\u{10FFFF}"],
    ["&#0;&#x0;", "��"],
    ["&#xD800;&#xDFFF;&#55296;", "���"],
    ["&#x110000;&#99999999999999999999;", "��"],
    ["&AMP;&Lt;&nbsp;&copy;", "&AMP;&Lt;&nbsp;&copy;"],
    [
      "&amp &#65 &#x41 &#; &#x; &#xG; &#-1;",
      "&amp &#65 &#x41 &#; &#x; &#xG; &#-1;",
    ],
    ["&amp;amp;", "&amp;"],
    ["&&amp;;", "&&;"],
  ])("%j", (input, expected) => {
    expect(decodeXml(input)).toBe(expected);
  });
});

describe("XmlParser is linear in its input", () => {
  const size = 1_000_000;
  const many = "x".repeat(size);

  /** Scans in 3-unit chunks, with a bound far below a quadratic time. */
  function scanTimed(input: string): XmlEvent[] {
    const chunks: string[] = [];
    for (let i = 0; i < input.length; i += 3) {
      chunks.push(input.slice(i, i + 3));
    }
    const start = performance.now();
    const events = scan(chunks);
    expect(performance.now() - start).toBeLessThan(10_000);
    return events;
  }

  test.each([
    ["a quoted value", `<a b="${many}">`, [open("a", { b: many }), close("a")]],
    [
      "an unquoted value",
      `<a b=${many}>`,
      [open("a", { b: many }), close("a")],
    ],
    ["a name", `<${many}>`, [open(many), close(many)]],
    ["a close tag", `<a></${many}>`, [open("a"), close("a")]],
    [
      "attributes",
      `<a${" b".repeat(size / 2)}>`,
      [open("a", { b: "" }), close("a")],
    ],
    ["text", many, [text(many)]],
    ["a comment", `<!--${"- ".repeat(size / 2)}-->t`, [text("t")]],
    ["an instruction", `<?${"? ".repeat(size / 2)}?>t`, [text("t")]],
    ["a declaration", `<!${many}>t`, [text("t")]],
    [
      "a CDATA section",
      `<![CDATA[${"]".repeat(size)}]]>`,
      [text("]".repeat(size))],
    ],
    ["a reference", `&#${"0".repeat(size)}65;`, [text("A")]],
    [
      "a reference that isn't one",
      `&${"a".repeat(size)}`,
      [text(`&${"a".repeat(size)}`)],
    ],
    [
      "elements",
      "<a/>".repeat(size / 4),
      Array.from({ length: size / 4 }, () => [open("a"), close("a")]).flat(),
    ],
  ])("%s", (_name, input, expected) => {
    expect(scanTimed(input)).toStrictEqual(expected);
  });
});
