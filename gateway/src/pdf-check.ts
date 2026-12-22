import { inflateSync } from "node:zlib";

import { AttachmentExportRefusal } from "./export-refusal.js";

const MAX_OBJECT_STREAM_WORK = 32 * 1024 * 1024;
const MAX_NESTING = 64;
const ACTIVE_NAMES = new Set([
  "EmbeddedFile",
  "EmbeddedFiles",
  "Encrypt",
  "FileAttachment",
  "GoToE",
  "GoToR",
  "ImportData",
  "JavaScript",
  "Launch",
  "Rendition",
  "RichMedia",
  "SubmitForm",
  "XFA",
]);

/** Keys whose value decides what an object is. An indirect value could be read differently elsewhere. */
const DIRECT_KEYS = new Set(["/FS", "/S", "/Subtype", "/Type"]);
/** Keys kept in nested dictionaries too, because they decide whether an action runs without a click. */
const ACTION_KEYS = new Set(["/FS", "/Next", "/OpenAction", "/S"]);
const URI_ACTION = "URI action";
const PAGE_ACTION = "page action";
/** Bytes that some readers skip as white space and others keep as part of a name or number. */
const AMBIGUOUS_BYTES = /[\x01-\x08\x0b\x0e-\x1f\x7f\x80\xff]/;

/** Only a top-level dictionary keeps its entries. Nested values are checked and dropped, to bound memory. */
type PdfValue = string | Map<string, string>;

/** Facts from every object in the file, including those in object streams. */
interface DocumentActions {
  hasIndirectOpenAction: boolean;
  hasStandaloneUriAction: boolean;
}

function active(): never {
  throw new AttachmentExportRefusal("active_content");
}

function decodeName(raw: string): string {
  return raw.replace(/#([0-9a-f]{2})/gi, (_match, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
}

/** Searches all bytes, whatever they belong to. This backs up the parser below, which reads only objects. */
function refuseActiveNames(text: string): void {
  for (const match of text.matchAll(/\/([^\0\t\n\f\r ()<>[\]{}/%]+)/g)) {
    if (ACTIVE_NAMES.has(decodeName(match[1]!))) active();
  }
}

/**
 * Parses PDF values and refuses active names. PDF readers repair malformed syntax in different ways, so anything
 * malformed is refused. The total work is bounded, because callers may parse overlapping ranges.
 */
class PdfParser {
  offset = 0;
  #work: number;

  constructor(
    readonly text: string,
    readonly actions: DocumentActions,
  ) {
    this.#work = text.length * 8 + 4096;
  }

  #charge(start: number): void {
    this.#work -= this.offset - start + 1;
    if (this.#work < 0) active();
  }

  /** Moves past white space and comments. */
  skipSpace(): void {
    const start = this.offset;
    const skip = /(?:[\0\t\n\f\r ]+|%[^\r\n]*)/y;
    for (skip.lastIndex = start; skip.test(this.text); ) this.offset = skip.lastIndex;
    this.#charge(start);
  }

  /** Returns names with their slash, strings as "(", and an empty string at the end. */
  token(): string {
    const { text } = this;
    this.skipSpace();
    const start = this.offset;
    let value: string;
    if (text[this.offset] === "(") {
      this.#skipString();
      value = "(";
    } else {
      const token = /<<|>>|<[\da-fA-F\0\t\n\f\r ]*>|\/?[^\0\t\n\f\r ()<>[\]{}/%]+|[^]|$/y;
      token.lastIndex = this.offset;
      value = token.exec(text)![0];
      this.offset += value.length;
    }
    this.#charge(start);
    if (AMBIGUOUS_BYTES.test(value)) active();
    if (value[0] !== "/") return value[0] === "<" && value !== "<<" ? (value.length > 1 ? "(" : active()) : value;
    if (/#(?![\da-f]{2})|#00/i.test(value)) active();
    const name = decodeName(value.slice(1));
    if (ACTIVE_NAMES.has(name) || name === "EF") active();
    return `/${name}`;
  }

  #skipString(): void {
    const special = /[()\\]/g;
    special.lastIndex = this.offset;
    let depth = 0;
    for (let match = special.exec(this.text); match; match = special.exec(this.text)) {
      if (match[0] === "\\") special.lastIndex += 1;
      else depth += match[0] === "(" ? 1 : -1;
      if (depth === 0) {
        this.offset = special.lastIndex;
        return;
      }
    }
    active();
  }

  value(token = this.token(), depth = 0): PdfValue {
    if (depth > MAX_NESTING) active();
    if (token === "<<") {
      const entries = new Map<string, string>();
      for (let key = this.token(); key !== ">>"; key = this.token()) {
        if (key[0] !== "/" || entries.has(key)) active();
        const value = this.value(undefined, depth + 1);
        if (typeof value !== "string" || (DIRECT_KEYS.has(key) && value === "reference")) active();
        // Only /A, which waits for a click, may hold a URI action. /AA runs actions on page and other events.
        if (key === "/AA" || (value === URI_ACTION && key !== "/A")) active();
        if (depth === 0 || ACTION_KEYS.has(key)) entries.set(key, value);
      }
      return this.#checkActions(entries, depth);
    }
    if (token === "[") {
      let only = "";
      let count = 0;
      for (let item = this.token(); item !== "]"; item = this.token()) {
        const value = this.value(item, depth + 1);
        only = typeof value === "string" && value !== URI_ACTION ? value : active();
        count += 1;
      }
      return count === 1 ? `[${only}]` : "array";
    }
    if (token === "(" || token[0] === "/" || token === "true" || token === "false" || token === "null") return token;
    if (!/^[+-]*(?:\d[\d.-]*|\.\d+)$/.test(token)) active();
    const after = this.offset;
    if (/^\d+$/.test(token) && /^\d+$/.test(this.token()) && this.token() === "R") return "reference";
    this.offset = after;
    return token;
  }

  /** Refuses actions that could open a web address without a click, and describes a nested dictionary. */
  #checkActions(entries: Map<string, string>, depth: number): PdfValue {
    const type = entries.get("/S");
    // A chained action runs after the first one. External data at a URL loads by itself.
    if ((type !== undefined && entries.has("/Next")) || entries.get("/FS") === "/URL") active();
    const open = entries.get("/OpenAction");
    if (open === "dictionary") active();
    if (open === "reference") this.actions.hasIndirectOpenAction = true;
    if (depth > 0) return type === "/URI" ? URI_ACTION : type === "/GoTo" || type === "/Named" ? PAGE_ACTION : "dictionary";
    if (type === "/URI") this.actions.hasStandaloneUriAction = true;
    return entries;
  }
}

function integer(value: string | undefined): number {
  return value !== undefined && /^\d{1,8}$/.test(value) ? Number(value) : active();
}

/**
 * Parses every object in an object stream and returns the work done. The compressed data must fill /Length exactly
 * and objects must not overlap, because some readers stop at those boundaries and others read past them.
 */
function checkObjectStream(data: Buffer, dictionary: Map<string, string>, budget: number, actions: DocumentActions): number {
  const count = integer(dictionary.get("/N"));
  const first = integer(dictionary.get("/First"));
  const length = integer(dictionary.get("/Length"));
  if (
    !["/FlateDecode", "[/FlateDecode]"].includes(dictionary.get("/Filter") ?? "") ||
    !/^\r?\n?endstream/.test(data.toString("latin1", length, length + 11)) ||
    ["/DecodeParms", "/DP", "/F", "/FFilter"].some((key) => dictionary.has(key))
  ) {
    active();
  }
  let result: { buffer: Buffer; engine: { bytesWritten: number } };
  try {
    result = inflateSync(data.subarray(0, length), { maxOutputLength: budget, info: true }) as unknown as typeof result;
  } catch {
    active();
  }
  // One end-of-line is sometimes counted in /Length.
  if (!/^\r?\n?$/.test(data.toString("latin1", result.engine.bytesWritten, length))) active();
  const text = result.buffer.toString("latin1");
  refuseActiveNames(text);
  const parser = new PdfParser(text, actions);
  let header = 0;
  let previousEnd = first;
  for (let index = 0; index < count; index += 1) {
    parser.offset = header;
    integer(parser.token());
    const offset = first + integer(parser.token());
    header = parser.offset;
    if (header > first || offset < previousEnd || offset >= text.length) active();
    // The gap before each object must be blank, so the previous object ends where every reader ends it.
    if (/[^\0\t\n\f\r ]/.test(text.slice(previousEnd, offset))) active();
    parser.offset = offset;
    parser.value();
    previousEnd = parser.offset;
  }
  return result.buffer.length + result.engine.bytesWritten + 1024;
}

/**
 * Refuses encrypted PDFs, those naming active features, and those that can open a web address without a click,
 * including inside compressed object streams. Links that wait for a click are allowed. Readers can
 * find an object at any offset, so every "obj" and "trailer" is followed, even one inside a comment or other data.
 * This is a screen, not a full PDF parser: an accepted PDF is still untrusted.
 */
export function checkPdf(content: Buffer): void {
  const text = content.toString("latin1");
  if (!/^%PDF-[12]\.\d[\r\n ]/.test(text) || !/%%EOF[\0\t\n\f\r ]*$/.test(text.slice(-1024))) {
    throw new AttachmentExportRefusal("invalid_content");
  }
  refuseActiveNames(text);

  const actions = { hasIndirectOpenAction: false, hasStandaloneUriAction: false };
  const parser = new PdfParser(text, actions);
  let budget = MAX_OBJECT_STREAM_WORK;
  for (const match of text.matchAll(/(?<!end)obj|trailer/g)) {
    // Image data can contain these letters by chance, so a match needs an object header, a line start, or a
    // dictionary or array after it before it commits to strict parsing.
    const before = text.slice(Math.max(0, match.index - 64), match.index);
    const isHeader = match[0] === "obj" && /\d[\0\t-\r \x80\xff]+\d+[\0\t-\r \x80\xff]*$|[\r\n][\0\t-\r \x80\xff]*$/.test(before);
    parser.offset = match.index + match[0].length;
    parser.skipSpace();
    if (!isHeader && text[parser.offset] !== "[" && !text.startsWith("<<", parser.offset)) continue;
    const dictionary = parser.value();
    const next = parser.token();
    if (next !== "stream") {
      if (!/^(?:endobj|xref|startxref|trailer|\d+|)$/.test(next)) active();
      continue;
    }
    if (typeof dictionary === "string") active();
    const type = dictionary.get("/Type");
    if (type !== undefined && type[0] !== "/") active();
    // Readers need /First to use an object stream, so one with a false or missing /Type is still checked.
    if (type !== "/ObjStm" && !dictionary.has("/First")) continue;
    const lineEnd = /\r?\n/y;
    lineEnd.lastIndex = parser.offset;
    if (!lineEnd.test(text)) active();
    budget -= checkObjectStream(content.subarray(lineEnd.lastIndex), dictionary, budget, actions);
    if (budget <= 0) active();
  }
  // Readers can disagree about which object a reference names, so any standalone URI action could be the target.
  if (actions.hasIndirectOpenAction && actions.hasStandaloneUriAction) active();
}
