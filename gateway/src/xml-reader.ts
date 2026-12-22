import { AttachmentExportRefusal } from "./export-refusal.js";

const MAX_ATTRIBUTES = 1_000;
const MAX_DEPTH = 512;
const MAX_NAMESPACES_IN_SCOPE = 200;
const MAX_NAMESPACE_DECLARATIONS = 50_000;

function invalid(): never {
  throw new AttachmentExportRefusal("invalid_content");
}

export interface XmlAttribute {
  /** Namespace URI, or an empty string for an attribute without a prefix. */
  namespace: string;
  name: string;
  value: string;
}

export interface XmlElement {
  namespace: string;
  name: string;
  rawAttributes: string;
  parent: XmlElement | undefined;
  attributes(): XmlAttribute[];
}

export type XmlToken =
  | { kind: "open" | "close"; element: XmlElement }
  | { kind: "text"; value: () => string };

function decodeEntities(value: string): string {
  const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
  return value.replace(/&(?:#(\d{1,7});|#x([0-9a-f]{1,6});|([a-z]{1,8});)?/gi, (_match, decimal, hex, name) => {
    if (name) return named[name] ?? invalid();
    const point = Number.parseInt(decimal ?? hex, decimal ? 10 : 16);
    return point <= 0x10ffff ? String.fromCodePoint(point) : invalid();
  });
}

function splitName(name: string): [prefix: string, local: string] {
  const parts = name.split(":");
  if (parts.length > 2 || parts.some((part) => !part)) invalid();
  return parts.length === 2 ? [parts[0]!, parts[1]!] : ["", name];
}

function parseAttributes(raw: string): Array<[name: string, value: string]> {
  const result = new Map<string, string>();
  const attribute = /\s+([^\s="'<>/&]+)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/y;
  let end = 0;
  for (let match = attribute.exec(raw); match; match = attribute.exec(raw)) {
    end = attribute.lastIndex;
    if (result.has(match[1]!) || result.size >= MAX_ATTRIBUTES) invalid();
    result.set(match[1]!, decodeEntities(match[2] ?? match[3] ?? ""));
  }
  if (raw.slice(end).trim()) invalid();
  return [...result];
}

/**
 * Yields XML tokens one at a time with namespaces resolved and nesting checked. An empty element yields an open and
 * a close token. Comments and processing instructions are skipped. Document type declarations are refused, so no
 * custom entities exist.
 */
export function* readXml(text: string): Generator<XmlToken> {
  const skipTo = (marker: string, from: number): number => {
    const index = text.indexOf(marker, from);
    return index < 0 ? invalid() : index;
  };
  const stack: Array<{ rawName: string; element: XmlElement; namespaces: Map<string, string> }> = [];
  const root = new Map([["xml", "http://www.w3.org/XML/1998/namespace"]]);
  let declarations = 0;
  let offset = 0;
  while (offset < text.length) {
    if (text[offset] !== "<") {
      const start = offset;
      const next = text.indexOf("<", offset);
      const end = next < 0 ? text.length : next;
      yield { kind: "text", value: () => decodeEntities(text.slice(start, end)) };
      offset = end;
      continue;
    }
    if (text.startsWith("<!--", offset)) {
      offset = skipTo("-->", offset + 4) + 3;
      continue;
    }
    if (text.startsWith("<![CDATA[", offset)) {
      const start = offset + 9;
      const end = skipTo("]]>", start);
      yield { kind: "text", value: () => text.slice(start, end) };
      offset = end + 3;
      continue;
    }
    if (text[offset + 1] === "?") {
      offset = skipTo("?>", offset + 2) + 2;
      continue;
    }

    let end = offset + 1;
    for (; text[end] !== ">"; end += 1) {
      const character = text[end];
      if (character === undefined || character === "<") invalid();
      if (character === '"' || character === "'") end = skipTo(character, end + 1);
    }
    const closing = text[offset + 1] === "/";
    const tag = /[^\s<>/="'!&]+/y;
    tag.lastIndex = offset + (closing ? 2 : 1);
    const rawName = tag.exec(text)?.[0] ?? invalid();
    offset = end + 1;
    if (closing) {
      const opened = stack.pop();
      if (opened?.rawName !== rawName || text.slice(tag.lastIndex, end).trim()) invalid();
      yield { kind: "close", element: opened.element };
      continue;
    }

    const empty = text[end - 1] === "/";
    const rawAttributes = text.slice(tag.lastIndex, empty ? end - 1 : end);
    let namespaces = stack.at(-1)?.namespaces ?? root;
    if (rawAttributes.includes("xmlns")) {
      namespaces = new Map(namespaces);
      for (const [name, value] of parseAttributes(rawAttributes)) {
        if (name !== "xmlns" && !name.startsWith("xmlns:")) continue;
        declarations += 1;
        namespaces.set(name === "xmlns" ? "" : splitName(name)[1], value);
      }
      if (declarations > MAX_NAMESPACE_DECLARATIONS || namespaces.size > MAX_NAMESPACES_IN_SCOPE) invalid();
    }
    const scope = namespaces;
    const [prefix, name] = splitName(rawName);
    const element: XmlElement = {
      namespace: scope.get(prefix) ?? (prefix ? invalid() : ""),
      name,
      rawAttributes,
      parent: stack.at(-1)?.element,
      attributes: () =>
        parseAttributes(rawAttributes)
          .filter(([raw]) => raw !== "xmlns" && !raw.startsWith("xmlns:"))
          .map(([raw, value]) => {
            const [attributePrefix, local] = splitName(raw);
            const namespace = attributePrefix ? (scope.get(attributePrefix) ?? invalid()) : "";
            return { namespace, name: local, value };
          }),
    };
    yield { kind: "open", element };
    if (empty) {
      yield { kind: "close", element };
    } else {
      stack.push({ rawName, element, namespaces });
      if (stack.length > MAX_DEPTH) invalid();
    }
  }
  if (stack.length > 0) invalid();
}
