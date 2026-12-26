import { crc32 } from "node:zlib";

export type AttachmentExportRefusalReason =
  | "busy"
  | "check_failed"
  | "infected"
  | "invalid_content"
  | "not_enabled"
  | "scan_failed"
  | "too_large"
  | "type_mismatch"
  | "type_not_allowed"
  | "unavailable";

/** The reason goes to the operator's audit log. Agents read the same for every refusal, except that `busy` is temporary. */
export class AttachmentExportRefusal extends Error {
  readonly reason: AttachmentExportRefusalReason;

  constructor(reason: AttachmentExportRefusalReason) {
    super("attachment export was refused");
    this.reason = reason;
  }
}

const MAX_IMAGE_SIDE = 32_767;
/** Memory that a viewer needs for the decoded pixels. This fits a 100-megapixel phone photo. */
const MAX_DECODED_BYTES = 450_000_000;
const MAX_JPEG_SCANS = 100;
/** A viewer may go over every pixel once for each scan. */
const MAX_JPEG_SCAN_PIXELS = 2_000_000_000;
const MAX_COMPRESSED_METADATA = 16;
/** Marks of formats that other programs find by searching inside a file, and common web markup. */
const FOREIGN_FORMATS = /PK\x05\x06|Rar!\x1a\x07|7z\xbc\xaf\x27\x1c|%!PS|startxref|conectix|%[Pp][Dd][Ff]/;
const MARKUP = /<(?:script|html|\?php|!doctype|(?:svg|body|iframe|object|embed)[\s/>])/i;
/**
 * The same for compressed pixels, which look like noise. There, a mark of four bytes occurs by chance in about one of a
 * hundred pictures of 5 MB. These are long enough that it happens in fewer than one of a hundred thousand.
 */
const FOREIGN_FORMATS_IN_PIXELS = /Rar!\x1a\x07|7z\xbc\xaf\x27\x1c|%!PS-A|startxref|conectix|%[Pp][Dd][Ff][-\s]\d\.\d/;
const MARKUP_IN_PIXELS = /<(?:script|\?php\s[\t\n\v\f\r -~]{2}|!doctype|(?:html|body)[\s/>][\t\n\v\f\r -~]{4}|svg[\s/>][\t\n\v\f\r -~]{8}|(?:iframe|object|embed)[\s/>])/i;
/** Some readers accept a PDF that starts here. */
const LAST_PDF_START = 1_024;
/** A mark can begin or end in the pixels. */
const MARK_OVERLAP = 16;
/** Marks that count only at one place. */
const FOREIGN_FORMATS_AT = [[257, "ustar"], [32_769, "CD001"]] as const;
const COMPRESSED_METADATA = new Set(["iCCP", "iTXt", "zTXt"]);
const PNG_METADATA = new Set(
  "PLTE bKGD cHRM cICP cLLi caBX caNv eXIf gAMA hIST iCCP iDOT iTXt mDCv oFFs pHYs sBIT sPLT sRGB tEXt tIME tRNS vpAg zTXt".split(" "),
);
/** Bit depths that PNG allows for each colour type. */
const PNG_BIT_DEPTHS = new Map([
  [0, [1, 2, 4, 8, 16]],
  [2, [8, 16]],
  [3, [1, 2, 4, 8]],
  [4, [8, 16]],
  [6, [8, 16]],
]);

export interface ExportableAttachment {
  contentType: string;
  /** Set for CSV only: a cell may run as a formula when a spreadsheet program opens the file. */
  spreadsheetFormulaRisk?: boolean;
}

export interface AttachmentToCheck {
  filename: string;
  contentType: string;
  content: Buffer;
}

interface ExportType {
  contentType: string;
  aliases?: string[];
  check(content: Buffer): Omit<ExportableAttachment, "contentType"> | void;
}

/** Windows declares a CSV file as Excel when Excel is installed. The content decides, so a real Excel file is refused. */
const CSV_ALIASES = [
  "application/vnd.ms-excel", "application/csv", "application/x-csv", "text/x-csv", "text/comma-separated-values",
  "text/x-comma-separated-values",
];
const JPEG: ExportType = { contentType: "image/jpeg", aliases: ["image/jpg"], check: checkJpeg };
const EXPORT_TYPES = new Map<string, ExportType>([
  ["png", { contentType: "image/png", check: checkPng }],
  ["jpg", JPEG],
  ["jpeg", JPEG],
  ["csv", { contentType: "text/csv", aliases: CSV_ALIASES, check: checkCsv }],
]);

function invalid(): never {
  throw new AttachmentExportRefusal("invalid_content");
}

/** Accepts content only when its extension, declared MIME type, and structure all name the same allowed type. */
export function checkExportableAttachment(input: AttachmentToCheck): ExportableAttachment {
  const extension = /\.([a-z]+)$/i.exec(input.filename)?.[1]?.toLowerCase();
  const type = EXPORT_TYPES.get(extension ?? "");
  if (!type) throw new AttachmentExportRefusal("type_not_allowed");
  const declared = input.contentType.split(";")[0]!.trim().toLowerCase();
  if (declared !== type.contentType && !type.aliases?.includes(declared)) {
    throw new AttachmentExportRefusal("type_mismatch");
  }
  const details = type.check(input.content);
  return { contentType: type.contentType, ...details };
}

/** Refuses a file with the marks of another common format, which another program could open instead. */
function refuseSecondFormat(text: string): void {
  if (FOREIGN_FORMATS.test(text)) invalid();
  if (FOREIGN_FORMATS_AT.some(([offset, mark]) => text.startsWith(mark, offset))) invalid();
}

/**
 * Does the same for an image, and refuses web markup, which a misconfigured web server or browser could run. Short marks
 * count everywhere but in the compressed pixels, given as the start and end of each part.
 */
function refuseSecondFormatInImage(content: Buffer, pixels: [start: number, end: number][]): void {
  const text = content.toString("latin1");
  if (FOREIGN_FORMATS_IN_PIXELS.test(text) || MARKUP_IN_PIXELS.test(text)) invalid();
  // A ZIP archive that holds a file has a directory entry and an end record, wherever they are.
  if (text.includes("PK\x01\x02") && text.includes("PK\x05\x06")) invalid();
  if (FOREIGN_FORMATS_AT.some(([offset, mark]) => text.startsWith(mark, offset))) invalid();
  const others = [text.slice(0, LAST_PDF_START + MARK_OVERLAP)];
  let offset = 0;
  for (const [start, end] of [...pixels, [text.length, text.length] as const]) {
    others.push(text.slice(Math.max(0, offset - MARK_OVERLAP), start + MARK_OVERLAP));
    offset = end;
  }
  // The byte between the parts is in no mark.
  const rest = others.join("\0");
  if (FOREIGN_FORMATS.test(rest) || MARKUP.test(rest)) invalid();
}

/** Bounds the memory that a viewer needs. Many expand every pixel to four samples, whatever the file holds. */
function checkDimensions(width: number, height: number, bytesPerPixel: number): void {
  if (width < 1 || height < 1 || width > MAX_IMAGE_SIDE || height > MAX_IMAGE_SIDE) invalid();
  if (width * height * bytesPerPixel > MAX_DECODED_BYTES) invalid();
}

function checkPng(content: Buffer): void {
  if (!content.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) invalid();
  let offset = 8;
  let previous = "";
  /** From the first chunk of pixel data to the last. */
  let pixels: [start: number, end: number] | undefined;
  let compressed = 0;
  for (;;) {
    if (offset + 12 > content.length) invalid();
    const length = content.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (end > content.length) invalid();
    const type = content.toString("latin1", offset + 4, offset + 8);
    const data = content.subarray(offset + 8, end - 4);
    if (crc32(content.subarray(offset + 4, end - 4)) !== content.readUInt32BE(end - 4)) invalid();
    if (offset === 8) {
      if (type !== "IHDR" || length !== 13) invalid();
      checkDimensions(data.readUInt32BE(0), data.readUInt32BE(4), data[8] === 16 ? 8 : 4);
      if (!PNG_BIT_DEPTHS.get(data[9]!)?.includes(data[8]!) || data[10] !== 0 || data[11] !== 0 || data[12]! > 1) invalid();
    } else if (type === "IDAT") {
      // Pixel data must be one unbroken run.
      if (pixels && previous !== "IDAT") invalid();
      pixels = [pixels?.[0] ?? offset, end];
    } else if (type === "IEND") {
      if (length !== 0 || !pixels || end !== content.length) invalid();
      return refuseSecondFormatInImage(content, [pixels]);
    } else if (!PNG_METADATA.has(type)) {
      invalid();
    } else if (COMPRESSED_METADATA.has(type)) {
      // Each one can unpack to several megabytes in a viewer.
      compressed += 1;
      if (compressed > MAX_COMPRESSED_METADATA) invalid();
    }
    previous = type;
    offset = end;
  }
}

function checkJpeg(content: Buffer): void {
  if (content.length < 4 || content.readUInt16BE(0) !== 0xffd8) invalid();
  let offset = 2;
  let pixels = 0;
  const scans: [start: number, end: number][] = [];
  for (;;) {
    if (content[offset] !== 0xff) invalid();
    while (content[offset] === 0xff) offset += 1;
    const marker = content[offset];
    offset += 1;
    if (marker === 0xd9) break;
    if (marker === undefined || offset + 2 > content.length) invalid();
    const length = content.readUInt16BE(offset);
    if (length < 2 || offset + length > content.length) invalid();
    const data = content.subarray(offset + 2, offset + length);
    offset += length;
    if (marker >= 0xc0 && marker <= 0xc2) {
      // Baseline, extended, or progressive frame: precision, height, width, and three bytes per component.
      const components = data[5];
      if (pixels > 0 || !components || components > 4 || data.length !== 6 + 3 * components) invalid();
      checkDimensions(data.readUInt16BE(3), data.readUInt16BE(1), 4);
      pixels = data.readUInt16BE(3) * data.readUInt16BE(1);
    } else if (marker === 0xda) {
      const end = skipJpegScan(content, offset);
      scans.push([offset, end]);
      if (pixels === 0 || scans.length > MAX_JPEG_SCANS || pixels * scans.length > MAX_JPEG_SCAN_PIXELS) invalid();
      offset = end;
    } else if (![0xc4, 0xdb, 0xdd, 0xfe].includes(marker) && (marker < 0xe0 || marker > 0xef)) {
      // Only tables, restart intervals, comments, and application data may surround the image.
      invalid();
    }
  }
  if (scans.length === 0 || offset !== content.length) invalid();
  refuseSecondFormatInImage(content, scans);
}

/** Entropy-coded data runs to the next marker other than a stuffed 0xff byte, fill, or a restart marker. */
function skipJpegScan(content: Buffer, start: number): number {
  let offset = start;
  for (;;) {
    offset = content.indexOf(0xff, offset);
    if (offset < 0 || offset + 1 >= content.length) invalid();
    const next = content[offset + 1]!;
    if (next === 0xff) offset += 1;
    else if (next === 0 || (next >= 0xd0 && next <= 0xd7)) offset += 2;
    else return offset;
  }
}

/** Returns true when every row has the same number of columns, at least two, and quoting is well formed. */
function isRectangular(text: string, delimiter: string): boolean {
  let expected = 0;
  let columns = 1;
  let offset = 0;
  while (offset < text.length) {
    if (text[offset] === '"') {
      for (;;) {
        offset = text.indexOf('"', offset + 1);
        if (offset < 0) return false;
        if (text[offset + 1] !== '"') break;
        offset += 1;
      }
      offset += 1;
    } else {
      while (offset < text.length && text[offset] !== delimiter && text[offset] !== "\n" && text[offset] !== "\r") {
        if (text[offset] === '"') return false;
        offset += 1;
      }
    }
    if (text[offset] === delimiter) {
      columns += 1;
      offset += 1;
      if (offset < text.length) continue;
    } else if (offset < text.length) {
      if (text[offset] === "\r") offset += 1;
      if (text[offset] !== "\n") return false;
      offset += 1;
    }
    expected ||= columns;
    if (columns !== expected || columns < 2) return false;
    columns = 1;
  }
  return expected >= 2;
}

/** A cell may start with spaces or characters that nobody can see. */
const CELL_PADDING = /[\p{White_Space}\p{Default_Ignorable_Code_Point}]/u;
/** What may follow the sign of a harmless cell: only dashes, or a plain number. */
const PLAIN_NUMBER = /(?:-*|[\d.]+(?:e[+-]?\d+)?%?) *(?:$|[,;|\t\r\n])/iy;
const QUOTED_PLAIN_NUMBER = /(?:-*|[\d.,]+(?:e[+-]?\d+)?%?) *"(?!")/iy;

// What a character can be. A table of numbers keeps the scan short, because it holds the gateway's only thread.
const PADDING = 1, STARTS_CELL = 2, QUOTE = 4, FORMULA = 8, SIGN = 16, DIGIT = 32, OPERATOR = 64, IN_SUM = 128, EXPONENT = 256;
const KINDS = new Uint16Array(128);
const mark = (characters: string, kind: number) => {
  for (const character of characters) KINDS[character.charCodeAt(0)]! |= kind;
};
mark(" \v\f", PADDING);
mark(',;|\t\r\n"', STARTS_CELL);
mark('"', QUOTE);
mark("=@", FORMULA);
mark("+-", SIGN);
mark("0123456789.", DIGIT);
mark("+-*/^&<>=:(", OPERATOR);
/** What a sum of plain numbers can contain, including decimal commas. */
mark("0123456789.,%+-*/^&<>=:()", IN_SUM);
mark("eE", EXPONENT);

function kindOf(code: number): number {
  if (code < 128) return KINDS[code]!;
  if (code === 0xff1d || code === 0xff20) return FORMULA;
  if (code === 0xff0b || code === 0xff0d) return SIGN;
  return CELL_PADDING.test(String.fromCodePoint(code)) ? PADDING : 0;
}

/** Finds a cell that starts like a formula. It reads the text once, so a large cell cannot make it slow. */
function hasFormulaStart(text: string): boolean {
  /** The character before the current cell, until the cell's first visible character. Zero inside a cell. */
  let start = 10;
  /** The kind of the last visible character of a signed number. In many countries a comma continues that number. */
  let sum = 0;
  /** Where a harmless quoted number ends. Tracking starts there, not at its sign. */
  let quotedNumberEnd = 0;
  let quoted = false;
  for (let offset = 0; offset < text.length;) {
    const code = text.codePointAt(offset)!;
    offset += code > 0xffff ? 2 : 1;
    const kind = kindOf(code);
    if (offset === quotedNumberEnd) sum = DIGIT | IN_SUM;
    if (kind & PADDING) continue;
    // A tab ends a cell only where tabs separate them. Elsewhere it is a space inside the cell, so the number goes on.
    if (sum !== 0 && code !== 9) {
      if (kind & IN_SUM) sum = kind;
      // An exponent, or the end of a quoted number, which some programs join to the text after it.
      else if (sum & DIGIT && kind & (EXPONENT | QUOTE)) sum = IN_SUM;
      // Something other than a number follows an operator, such as a function or another cell.
      else if (sum & OPERATOR && (!(kind & STARTS_CELL) || kind & QUOTE)) return true;
      else sum = 0;
    }
    if (kind & QUOTE) quoted = !quoted;
    if (kind & STARTS_CELL) {
      start = code;
    } else if (start !== 0) {
      if (kind & FORMULA) return true;
      if (kind & SIGN) {
        // A line break inside a quoted cell does not end the number.
        const wholeCell = quoted && (start === 34 || start === 9 || start === 13 || start === 10);
        const harmless = wholeCell ? QUOTED_PLAIN_NUMBER : PLAIN_NUMBER;
        harmless.lastIndex = offset;
        if (!harmless.test(text)) return true;
        if (wholeCell) quotedNumberEnd = harmless.lastIndex;
        else sum = OPERATOR | IN_SUM;
      }
      start = 0;
    }
  }
  return false;
}

/**
 * Tells whether a spreadsheet program could run part of the text as a formula. Every common delimiter counts, because
 * the program chooses its own. This can report a harmless cell, but it changes nothing.
 */
function hasFormulaRisk(text: string): boolean {
  // A "sep=" line sets the delimiter, so it could turn any text into a formula.
  if (/^\s*"?sep=/i.test(text) || hasFormulaStart(text)) return true;
  for (const [, encoded] of text.matchAll(/\+([A-Za-z0-9+/]{2,})/g)) {
    // A program that reads the file as UTF-7 sees other characters here.
    const bytes = Buffer.from(encoded!, "base64");
    for (let index = 0; index + 1 < bytes.length; index += 2) {
      if (bytes[index] === 0 && '=@+-,;|\t\r\n"'.includes(String.fromCharCode(bytes[index + 1]!))) return true;
    }
  }
  return false;
}

/** Leaves out empty lines at the end, which many programs write. */
function withoutTrailingLines(text: string): string {
  let end = text.length;
  while (end > 0 && (text[end - 1] === "\n" || text[end - 1] === "\r")) end -= 1;
  return text.slice(0, end);
}

function checkCsv(content: Buffer): Omit<ExportableAttachment, "contentType"> {
  refuseSecondFormat(content.toString("latin1"));
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(content);
  } catch {
    invalid();
  }
  if (/[\0-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(text) || /^\s*(?:#!|<)/.test(text)) invalid();
  // Direction overrides make a cell read differently from its data.
  if (/[\u202a-\u202e\u2066-\u2069]/.test(text)) invalid();
  // Spreadsheet programs open a file with these records as a SYLK document, whatever its extension.
  if (/^\s*ID;P/i.test(text) && /^(?:B|C|E|F|NN|NE|O|P|W)(?:;|$)/im.test(text)) invalid();
  const table = withoutTrailingLines(text);
  if (![",", ";", "\t"].some((delimiter) => isRectangular(table, delimiter))) invalid();
  return { spreadsheetFormulaRisk: hasFormulaRisk(text) };
}
