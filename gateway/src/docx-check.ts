import { crc32, inflateRawSync } from "node:zlib";

import { AttachmentExportRefusal } from "./export-refusal.js";
import { readXml, type XmlElement } from "./xml-reader.js";

const MAX_ENTRIES = 2_000;
const MAX_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
const MAX_PACKAGING_PART_BYTES = 1024 * 1024;
const MAX_TAGS = 2_000_000;
const MAX_FIELD_CODE = 1024 * 1024;
const MAX_FIELD_NESTING = 64;
const WORD_NAMESPACES = new Set([
  "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
  "http://purl.oclc.org/ooxml/wordprocessingml/main",
]);
const PACKAGING_NAMESPACES = new Set([
  "http://schemas.openxmlformats.org/package/2006/content-types",
  "http://schemas.openxmlformats.org/package/2006/relationships",
]);
const MAIN_DOCUMENT = "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml";
const RELATIONSHIPS = "application/vnd.openxmlformats-package.relationships+xml";
const XML_TYPE = /^(?:application|text)\/xml$|^application\/[\w.+-]+\+xml$/;
const WEB_LINK = /^(?:https?:|mailto:|tel:)/i;
/** Relationships that carry document text, formatting, pictures, charts, or metadata. All others are refused. */
const RELATIONSHIP_TYPES = new Set(
  `officeDocument core-properties extended-properties custom-properties thumbnail styles stylesWithEffects settings
  webSettings fontTable theme themeOverride numbering footnotes endnotes comments commentsExtended commentsIds
  commentsExtensible people header footer hyperlink image customXml customXmlProps glossaryDocument chart
  chartUserShapes chartStyle chartColorStyle diagramData diagramLayout diagramQuickStyle diagramColors
  diagramDrawing classificationlabels intelligence documenttasks`.split(/\s+/),
);
/** Fields that only compute or display text. DDE, INCLUDE*, LINK, MACROBUTTON, QUOTE, and unknown fields are refused. */
const FIELD_TYPES = new Set(
  `= ADDIN ADVANCE AUTHOR AUTONUM AUTONUMLGL AUTONUMOUT BIBLIOGRAPHY CITATION COMMENTS CREATEDATE DATE DOCPROPERTY
  DOCVARIABLE EDITTIME EQ FILENAME FILESIZE FORMCHECKBOX FORMDROPDOWN FORMTEXT HYPERLINK IF INDEX KEYWORDS
  LASTSAVEDBY LISTNUM MERGEFIELD NOTEREF NUMCHARS NUMPAGES NUMWORDS PAGE PAGEREF PRINTDATE REF REVNUM SAVEDATE
  SECTION SECTIONPAGES SEQ STYLEREF SUBJECT SYMBOL TC TEMPLATE TIME TITLE TOC USERADDRESS USERINITIALS USERNAME
  XE`.split(/\s+/),
);
/** HYPERLINK switches that take an argument. LibreOffice can treat any other argument as the link target. */
const SWITCH_ARGUMENTS = new Map([
  ["l", /^[^\\/:#]*$/],
  ["o", /^(?!\s*(?:[a-z][a-z\d+.-]*:[\\/]|\\\\|\/))/i],
  ["t", /^\w*$/],
  ["*", /^(?:mergeformat|charformat|caps|firstcap|lower|upper)$/i],
]);
const ACTIVE_TYPE = /macro|vba|activex|oleobject|control|keymap|toolbar/i;

function invalid(): never {
  throw new AttachmentExportRefusal("invalid_content");
}

function active(): never {
  throw new AttachmentExportRefusal("active_content");
}

const startsWith = (hex: string) => (data: Buffer) => data.subarray(0, hex.length / 2).toString("hex") === hex;
const IMAGE_CHECKS = new Map<string, (data: Buffer) => boolean>([
  ["image/png", startsWith("89504e470d0a1a0a")],
  ["image/jpeg", startsWith("ffd8ff")],
  ["image/jpg", startsWith("ffd8ff")],
  ["image/gif", startsWith("47494638")],
  ["image/bmp", (data) => data.length >= 14 && startsWith("424d")(data) && data.readUInt32LE(2) === data.length],
  ["image/tiff", (data) => startsWith("49492a00")(data) || startsWith("4d4d002a")(data)],
  ["image/x-emf", (data) => startsWith("01000000")(data) && data.toString("latin1", 40, 44) === " EMF"],
  ["image/x-wmf", (data) => startsWith("d7cdc69a")(data) || startsWith("01000900")(data)],
]);

/** Allows timestamps, ownership, the Java marker, and Office's zero padding. Other extra fields could hide data. */
function checkExtraFields(extra: Buffer): void {
  for (let offset = 0; offset < extra.length; ) {
    if (offset + 4 > extra.length) invalid();
    const id = extra.readUInt16LE(offset);
    const data = extra.subarray(offset + 4, offset + 4 + extra.readUInt16LE(offset + 2));
    offset += 4 + extra.readUInt16LE(offset + 2);
    if (offset > extra.length) invalid();
    if (id === 0xa220 && data.length >= 4 && data.readUInt16LE(0) === 0xa028) {
      if (data.subarray(4).some((byte) => byte !== 0)) invalid();
    } else if (!(id === 0xcafe && data.length === 0) && !([0x000a, 0x5455, 0x7875].includes(id) && data.length <= 32)) {
      invalid();
    }
  }
}

/**
 * Reads a ZIP whose entries fill the file exactly: no gaps, prefix, comment, encryption, ZIP64, or disagreement
 * between local and central headers. Output is bounded before and during decompression.
 */
function readZip(content: Buffer): Map<string, Buffer> {
  const end = content.length - 22;
  if (end < 0 || content.readUInt32LE(end) !== 0x06054b50) invalid();
  const count = content.readUInt16LE(end + 10);
  const directorySize = content.readUInt32LE(end + 12);
  const directoryStart = content.readUInt32LE(end + 16);
  if (
    content.readUInt32LE(end + 4) !== 0 ||
    content.readUInt16LE(end + 8) !== count ||
    content.readUInt16LE(end + 20) !== 0 ||
    count === 0 ||
    count > MAX_ENTRIES ||
    directoryStart + directorySize !== end
  ) {
    invalid();
  }

  const entries = [];
  const seen = new Set<string>();
  let total = 0;
  let cursor = directoryStart;
  for (let index = 0; index < count; index += 1) {
    if (cursor + 46 > end || content.readUInt32LE(cursor) !== 0x02014b50) invalid();
    const nameLength = content.readUInt16LE(cursor + 28);
    const next = cursor + 46 + nameLength + content.readUInt16LE(cursor + 30) + content.readUInt16LE(cursor + 32);
    if (next > end || content.readUInt16LE(cursor + 32) !== 0) invalid();
    checkExtraFields(content.subarray(cursor + 46 + nameLength, next));
    const name = content.toString("latin1", cursor + 46, cursor + 46 + nameLength);
    const entry = {
      name,
      flags: content.readUInt16LE(cursor + 8),
      method: content.readUInt16LE(cursor + 10),
      crc: content.readUInt32LE(cursor + 16),
      packedSize: content.readUInt32LE(cursor + 20),
      size: content.readUInt32LE(cursor + 24),
      offset: content.readUInt32LE(cursor + 42),
    };
    const key = name.toLowerCase();
    total += entry.size;
    if (
      !/^[\x21-\x7e ]+$/.test(name) ||
      /\\|:|^\/|\/\/|(?:^|\/)\.\.?(?:\/|$)/.test(name) ||
      seen.has(key) ||
      // Only the compression hints, data descriptor, and UTF-8 name flags are allowed.
      (entry.flags & ~0x080e) !== 0 ||
      (entry.method !== 0 && entry.method !== 8) ||
      total > MAX_UNCOMPRESSED_BYTES
    ) {
      invalid();
    }
    seen.add(key);
    entries.push(entry);
    cursor = next;
  }
  if (cursor !== end) invalid();

  entries.sort((left, right) => left.offset - right.offset);
  const parts = new Map<string, Buffer>();
  let position = 0;
  for (const entry of entries) {
    if (
      entry.offset !== position ||
      position + 30 > directoryStart ||
      content.readUInt32LE(position) !== 0x04034b50 ||
      content.readUInt16LE(position + 6) !== entry.flags ||
      content.readUInt16LE(position + 8) !== entry.method
    ) {
      invalid();
    }
    const nameEnd = position + 30 + content.readUInt16LE(position + 26);
    const dataStart = nameEnd + content.readUInt16LE(position + 28);
    const dataEnd = dataStart + entry.packedSize;
    if (dataEnd > directoryStart || content.toString("latin1", position + 30, nameEnd) !== entry.name) invalid();
    checkExtraFields(content.subarray(nameEnd, dataStart));
    const descriptor = (entry.flags & 8) !== 0;
    for (const [field, value] of [[14, entry.crc], [18, entry.packedSize], [22, entry.size]] as const) {
      const local = content.readUInt32LE(position + field);
      if (local !== value && !(descriptor && local === 0)) invalid();
    }
    position = dataEnd;
    if (descriptor) {
      if (position + 4 <= directoryStart && content.readUInt32LE(position) === 0x08074b50) position += 4;
      if (
        position + 12 > directoryStart ||
        content.readUInt32LE(position) !== entry.crc ||
        content.readUInt32LE(position + 4) !== entry.packedSize ||
        content.readUInt32LE(position + 8) !== entry.size
      ) {
        invalid();
      }
      position += 12;
    }
    const data = unpack(content.subarray(dataStart, dataEnd), entry.method, entry.size);
    if (data.length !== entry.size || crc32(data) !== entry.crc) invalid();
    if (entry.name.endsWith("/")) {
      if (data.length !== 0) invalid();
    } else {
      parts.set(entry.name, data);
    }
  }
  if (position !== directoryStart) invalid();
  return parts;
}

function unpack(packed: Buffer, method: number, size: number): Buffer {
  if (method === 0) return packed;
  let result: { buffer: Buffer; engine: { bytesWritten: number } };
  try {
    result = inflateRawSync(packed, { maxOutputLength: Math.max(size, 1), info: true }) as unknown as typeof result;
  } catch {
    invalid();
  }
  // Compressed data must end where the entry does, leaving no room for hidden bytes.
  if (result.engine.bytesWritten !== packed.length) invalid();
  return result.buffer;
}

function decodeXml(data: Buffer): string {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    invalid();
  }
  if (!/^\s*</.test(text) || text.includes("\0") || /<!(?:DOCTYPE|ENTITY)/i.test(text)) invalid();
  const encoding = /^\s*<\?xml[^>]*?encoding\s*=\s*["']([^"']*)["']/i.exec(text)?.[1];
  if (encoding !== undefined && encoding.toLowerCase() !== "utf-8") invalid();
  return text;
}

interface PackagingTag {
  name: string;
  get(attribute: string): string | undefined;
}

/** Reads the small, flat parts that hold content types and relationships. */
function readPackagingPart(data: Buffer): PackagingTag[] {
  if (data.length > MAX_PACKAGING_PART_BYTES) invalid();
  const tags: PackagingTag[] = [];
  for (const token of readXml(decodeXml(data))) {
    if (token.kind === "text" && token.value().trim()) invalid();
    if (token.kind !== "open") continue;
    const { namespace, name } = token.element;
    if (!["Types", "Default", "Override", "Relationships", "Relationship"].includes(name)) invalid();
    if (!PACKAGING_NAMESPACES.has(namespace)) invalid();
    const attributes = token.element.attributes();
    if (attributes.some((attribute) => attribute.namespace)) invalid();
    tags.push({ name, get: (wanted) => attributes.find((attribute) => attribute.name === wanted)?.value });
  }
  return tags;
}

function readRelationships(data: Buffer): Array<{ type: string; target: string }> {
  return readPackagingPart(data).filter((tag) => tag.name === "Relationship").map((tag) => {
    const type = (tag.get("Type") ?? invalid()).split("/").at(-1)!;
    const target = tag.get("Target") ?? invalid();
    if (!RELATIONSHIP_TYPES.has(type)) active();
    const isInternal = (tag.get("TargetMode") ?? "Internal") === "Internal";
    if (type === "hyperlink" ? !WEB_LINK.test(target) && !target.startsWith("#") : !isInternal) active();
    if (type !== "hyperlink" && /[:\\]|^\/\//.test(target)) active();
    return { type, target };
  });
}

function checkField(code: string): void {
  const type = /^\s*(=|[a-z]{1,32}(?=[\s\\"]|$))/i.exec(code)?.[1]?.toUpperCase();
  if (!type || !FIELD_TYPES.has(type)) active();
  if (type === "HYPERLINK") checkHyperlink(code.trimStart().slice(type.length));
}

/** Requires every target in a HYPERLINK field to be a web link. A field may instead name only a bookmark. */
function checkHyperlink(code: string): void {
  let switchName = "";
  let hasDestination = false;
  for (const [token, flag, quoted] of code.matchAll(/\\([a-z*#@!])|"([^"]*)"|[^\s"\\]+/gi)) {
    if (flag !== undefined) {
      switchName = flag.toLowerCase();
      continue;
    }
    const argument = quoted ?? token;
    const allowed = SWITCH_ARGUMENTS.get(switchName) ?? WEB_LINK;
    if (!allowed.test(argument)) active();
    if (allowed === WEB_LINK || switchName === "l") hasDestination = true;
    switchName = "";
  }
  if (!hasDestination) active();
}

interface Field {
  code: string;
  /**
   * Parent of the run that starts the field. Runs with the rest of the code must be its siblings, so a reader
   * cannot skip one piece, for example inside a misplaced or unknown element, and still read the others.
   */
  container: XmlElement;
  deleted?: boolean;
  /** The code already contains a complete field type. */
  typed: boolean;
  done: boolean;
}

/** Returns the parent of the Word run that directly holds this element. */
function runContainer(element: XmlElement): XmlElement {
  const run = element.parent;
  if (run?.name !== "r" || !WORD_NAMESPACES.has(run.namespace)) active();
  return run.parent ?? active();
}

/** Checks fields and direct references in one XML part, and returns the number of tags it read. */
function checkXmlPart(text: string, maxTags: number): number {
  const fields: Field[] = [];
  let reading: "code" | "text" | undefined;
  let tags = 0;
  for (const token of readXml(text)) {
    if (token.kind === "text") {
      if (!reading) continue;
      const field = fields.at(-1);
      if (reading === "text") {
        // Text between a field's start and its result could be read as part of the code.
        if (field && !field.done && token.value().trim()) active();
        continue;
      }
      if (!field || field.done) active();
      const value = token.value();
      field.code += field.code ? value : value.trimStart();
      if (field.code.length > MAX_FIELD_CODE) active();
      continue;
    }

    const { element } = token;
    const { name } = element;
    const isWord = WORD_NAMESPACES.has(element.namespace);
    if (token.kind === "close") {
      reading = undefined;
      continue;
    }
    tags += 1;
    if (tags > maxTags) invalid();
    if (reading) invalid();
    if (name === "mailMerge" || name === "script") active();

    const isCode = name === "instrText" || name === "delInstrText";
    const isFieldMark = name === "fldChar" || name === "fldSimple";
    if ((isCode || isFieldMark) && !isWord) active();
    const field = fields.at(-1);
    if (isCode) {
      const deleted = name === "delInstrText";
      if (!field || field.done || field.container !== runContainer(element) || (field.deleted ?? deleted) !== deleted) active();
      field.deleted = deleted;
      reading = "code";
    } else if (isWord && (name === "t" || name === "delText")) {
      reading = "text";
    }

    if (!isFieldMark && !/instr|src|href/.test(element.rawAttributes)) continue;
    let mark: string | undefined;
    for (const attribute of element.attributes()) {
      const { name: attributeName, value } = attribute;
      if (attributeName === "instr" || attributeName === "fldCharType") {
        if (!WORD_NAMESPACES.has(attribute.namespace) || mark !== undefined) active();
        mark = value;
        if (attributeName === "instr") checkField(value);
      } else if ((attributeName === "src" || attributeName === "althref") && value) {
        active();
      } else if (attributeName === "href" && /[:\\]|^\/\//.test(value) && !WEB_LINK.test(value)) {
        active();
      }
    }
    if (name !== "fldChar") continue;
    const container = runContainer(element);
    if (mark === "begin") {
      // A nested field must not be able to supply the type of the field around it.
      if (field && !field.done && !field.typed) {
        field.typed = /^(?:=|[a-z]{1,32}[\s\\"])/i.test(field.code);
        if (!field.typed) active();
      }
      fields.push({ code: "", container, typed: false, done: false });
      if (fields.length > MAX_FIELD_NESTING) active();
    } else if (field && (field.done || field.container === container) && (mark === "separate" || mark === "end")) {
      if (!field.done) checkField(field.code);
      field.done = true;
      if (mark === "end") fields.pop();
    } else {
      active();
    }
  }
  if (fields.length > 0) active();
  return tags;
}

/**
 * Accepts a macro-free Word document. Every part must have an allowed content type and matching data, and every
 * relationship and field must be on an allow list, so macros, OLE objects, ActiveX controls, embedded packages,
 * external content, and unknown binaries are refused.
 */
export function checkDocx(content: Buffer): void {
  const parts = readZip(content);
  const typesPart = parts.get("[Content_Types].xml") ?? invalid();
  const defaults = new Map<string, string>();
  const overrides = new Map<string, string>();
  for (const tag of readPackagingPart(typesPart)) {
    if (tag.name !== "Default" && tag.name !== "Override") continue;
    const [types, key] =
      tag.name === "Default" ? [defaults, tag.get("Extension")] : [overrides, tag.get("PartName")];
    const type = tag.get("ContentType");
    if (!key || !type || types.has(key.toLowerCase())) invalid();
    if (ACTIVE_TYPE.test(type)) active();
    types.set(key.toLowerCase(), type);
  }

  const mainParts: string[] = [];
  let documentTargets: string[] = [];
  let remainingTags = MAX_TAGS;
  for (const [name, data] of parts) {
    if (data === typesPart) continue;
    const key = `/${name.toLowerCase()}`;
    const type = overrides.get(key) ?? defaults.get(key.slice(key.lastIndexOf(".") + 1)) ?? active();
    if (type === MAIN_DOCUMENT) mainParts.push(name);
    if (key.endsWith(".rels") !== (type === RELATIONSHIPS)) invalid();
    const checkImage = IMAGE_CHECKS.get(type);
    if (checkImage) {
      if (!checkImage(data)) active();
    } else if (type === RELATIONSHIPS) {
      const relationships = readRelationships(data);
      if (name !== "_rels/.rels") continue;
      documentTargets = relationships
        .filter((relationship) => relationship.type === "officeDocument")
        .map((relationship) => relationship.target.replace(/^\.?\//, ""));
    } else if (XML_TYPE.test(type)) {
      remainingTags -= checkXmlPart(decodeXml(data), remainingTags);
    } else {
      active();
    }
  }
  if (mainParts.length !== 1 || documentTargets.length !== 1 || documentTargets[0] !== mainParts[0]) invalid();
}
