import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { Readable } from "node:stream";
import { describe, expect, test } from "vitest";
import { parseXml } from "../../lib/xml.js";
import {
  eventCollector,
  keepText,
  localName,
  scan,
  scanText,
  scanWithHtmlparser2,
  type XmlEvent,
} from "../support/xml.js";
import {
  anyInput,
  CLOSE_ALL,
  cut,
  drawCuts,
  expectedEvents,
  writeXml,
  xmlDocuments,
  type XmlNode,
} from "./xml.js";

/** The local names of the elements in the nodes, as the parser reports them. */
function elementNames(nodes: readonly XmlNode[]): string[] {
  return nodes.flatMap((node) =>
    node.kind === "element"
      ? [localName(node.name), ...elementNames(node.children)]
      : [],
  );
}

/** Every close closes the innermost open element, and every open closes. */
function expectNested(events: readonly XmlEvent[]): void {
  const open: string[] = [];
  for (const event of events) {
    if (event[0] === "open") {
      open.push(event[1]);
    } else if (event[0] === "close") {
      expect(event[1]).toBe(open.pop());
    }
  }
  expect(open).toStrictEqual([]);
}

describe("XmlParser", () => {
  test("reports a document as it was written, in any chunks", () => {
    hegel.test((tc) => {
      const nodes = tc.draw(xmlDocuments(true), "document");
      const xml = writeXml(tc, nodes);
      tc.note(`xml: ${JSON.stringify(xml)}`);
      const chunks = cut(xml, drawCuts(tc, xml.length));

      expect(scan(chunks)).toStrictEqual(expectedEvents(nodes));
    });
  });

  test("reads UTF-8 cut anywhere, through parseXml", async () => {
    await hegel.testAsync(async (tc) => {
      const nodes = tc.draw(xmlDocuments(false), "document");
      const bytes = Buffer.from(writeXml(tc, nodes));
      const chunks = cut(bytes, drawCuts(tc, bytes.length));

      const { handler, events } = eventCollector();
      await parseXml(Readable.from(chunks), handler, { allText: true });
      expect(events).toStrictEqual(expectedEvents(nodes));
    });
  });

  test("gives a handler the text of the elements that ask for it", () => {
    hegel.test((tc) => {
      const nodes = tc.draw(xmlDocuments(true), "document");
      const xml = writeXml(tc, nodes);
      tc.note(`xml: ${JSON.stringify(xml)}`);
      const chunks = cut(xml, drawCuts(tc, xml.length));
      const names = [...new Set(elementNames(nodes))];
      const wanted = new Set(
        names.filter((name) => tc.draw(gs.booleans(), `text of ${name}`)),
      );
      const wantsText = (name: string): boolean => wanted.has(name);

      expect(scanText(chunks, wantsText)).toStrictEqual(
        keepText(expectedEvents(nodes), wantsText),
      );
    });
  });

  test("reports any input the same way, however it is cut", () => {
    hegel.test((tc) => {
      const input = tc.draw(anyInput, "input");
      const chunks = cut(input, drawCuts(tc, input.length));

      const events = scan([input]);
      expect(scan(chunks)).toStrictEqual(events);
      expectNested(events);
    });
  });

  test("reports what htmlparser2 reports, for any input", () => {
    hegel.test((tc) => {
      // the end of input is where they differ: htmlparser2 reports text
      // for some markup the end cuts off, and closes a tag it never opened
      const input = tc.draw(anyInput, "input") + CLOSE_ALL;
      const chunks = cut(input, drawCuts(tc, input.length));

      expect(scan(chunks)).toStrictEqual(scanWithHtmlparser2(input));
    });
  });
});
