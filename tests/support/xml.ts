import { Parser } from "htmlparser2";
import { XmlParser, type XmlHandler } from "../../lib/xml.js";

/** What the XML parser reports, as data to compare. */

export type XmlEvent =
  | ["open", string, Record<string, string>]
  | ["text", string]
  | ["close", string];

/** `x:row` → `row`, as the parser reports names. */
export function localName(name: string): string {
  const colon = name.indexOf(":");
  return colon === -1 ? name : name.slice(colon + 1);
}

/** Joins text that comes in pieces. */
function pushText(events: XmlEvent[], text: string): void {
  const last = events.at(-1);
  if (last?.[0] === "text") {
    last[1] += text;
  } else if (text !== "") {
    events.push(["text", text]);
  }
}

/**
 * Collects events, with every attribute; the text of the elements that
 * `wantsText` says yes to, every element by default.
 */
export function eventCollector(
  wantsText: (name: string) => boolean = () => true,
): { handler: XmlHandler; events: XmlEvent[] } {
  const events: XmlEvent[] = [];
  const handler: XmlHandler = {
    onopentag(name, attributes) {
      events.push(["open", name, attributes.toObject()]);
      return wantsText(name);
    },
    ontext(text) {
      pushText(events, text);
    },
    onclosetag(name) {
      events.push(["close", name]);
    },
  };
  return { handler, events };
}

/** Every event, with text outside elements too. */
export function scan(chunks: readonly string[]): XmlEvent[] {
  const { handler, events } = eventCollector();
  const parser = new XmlParser(handler, { allText: true });
  for (const chunk of chunks) {
    parser.scan(chunk);
  }
  parser.scanEnd();
  return events;
}

/** The events of the text inside elements whose names `wantsText` takes. */
export function scanText(
  chunks: readonly string[],
  wantsText: (name: string) => boolean,
): XmlEvent[] {
  const { handler, events } = eventCollector(wantsText);
  const parser = new XmlParser(handler);
  for (const chunk of chunks) {
    parser.scan(chunk);
  }
  parser.scanEnd();
  return events;
}

/**
 * What `scanText` should give, from every event: text is kept while an
 * element that wants it is open.
 */
export function keepText(
  events: readonly XmlEvent[],
  wantsText: (name: string) => boolean,
): XmlEvent[] {
  const kept: XmlEvent[] = [];
  const open: boolean[] = [];
  let wanted = 0;
  for (const event of events) {
    switch (event[0]) {
      case "open": {
        const wants = wantsText(event[1]);
        open.push(wants);
        wanted += wants ? 1 : 0;
        kept.push(event);
        break;
      }

      case "close":
        wanted -= open.pop() === true ? 1 : 0;
        kept.push(event);
        break;

      default:
        if (wanted > 0) {
          pushText(kept, event[1]);
        }
    }
  }
  return kept;
}

/** htmlparser2's events, with local names as the parser reports them. */
export function scanWithHtmlparser2(text: string): XmlEvent[] {
  const events: XmlEvent[] = [];
  const parser = new Parser(
    {
      onopentag(name, attributes) {
        events.push(["open", localName(name), { ...attributes }]);
      },
      ontext(text) {
        pushText(events, text);
      },
      onclosetag(name) {
        events.push(["close", localName(name)]);
      },
    },
    { xmlMode: true, decodeEntities: true },
  );
  // htmlparser2 keeps line breaks as they are: read them as XML does first
  parser.write(text.replace(/\r\n?/g, "\n"));
  parser.end();
  return events;
}
