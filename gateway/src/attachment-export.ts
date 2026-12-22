import { crc32 } from "node:zlib";

import { checkDocx } from "./docx-check.js";
import { AttachmentExportRefusal } from "./export-refusal.js";
import { checkPdf } from "./pdf-check.js";

export { AttachmentExportRefusal } from "./export-refusal.js";

const MAX_ZIP_TAIL_BYTES = 22 + 0xffff;

export interface ExportableAttachment {
  contentType: string;
  /** Set for CSV only: a cell may run as a formula when a spreadsheet program opens the file. */
  spreadsheetFormulaRisk?: boolean;
}

interface AttachmentToCheck {
  filename: string;
  contentType: string;
  content: Buffer;
}

interface ExportType {
  contentType: string;
  aliases?: string[];
  check(content: Buffer): Omit<ExportableAttachment, "contentType"> | void;
}

const JPEG: ExportType = { contentType: "image/jpeg", aliases: ["image/jpg"], check: checkJpeg };
const EXPORT_TYPES = new Map<string, ExportType>([
  ["pdf", { contentType: "application/pdf", check: checkPdf }],
  ["png", { contentType: "image/png", check: checkPng }],
  ["jpg", JPEG],
  ["jpeg", JPEG],
  ["csv", { contentType: "text/csv", check: checkCsv }],
  [
    "docx",
    { contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", check: checkDocx },
  ],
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
  if (extension !== "docx") refuseTrailingZip(input.content);
  const details = type.check(input.content);
  return { contentType: type.contentType, ...details };
}

/** Refuses a file that a ZIP reader would also open, since ZIP readers search backwards from the end. */
function refuseTrailingZip(content: Buffer): void {
  if (content.subarray(-MAX_ZIP_TAIL_BYTES).includes("PK\x05\x06", 0, "latin1")) invalid();
}

function checkPng(content: Buffer): void {
  if (!content.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) invalid();
  let offset = 8;
  let sawData = false;
  for (;;) {
    if (offset + 12 > content.length) invalid();
    const length = content.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (end > content.length) invalid();
    const type = content.toString("latin1", offset + 4, offset + 8);
    if ((offset === 8) !== (type === "IHDR") || (type === "IHDR" && length !== 13)) invalid();
    if (crc32(content.subarray(offset + 4, end - 4)) !== content.readUInt32BE(end - 4)) invalid();
    if (type === "IDAT") sawData = true;
    offset = end;
    if (type === "IEND") {
      if (length !== 0 || !sawData || offset !== content.length) invalid();
      break;
    }
  }
}

function checkJpeg(content: Buffer): void {
  if (content.length < 4 || content.readUInt16BE(0) !== 0xffd8) invalid();
  let offset = 2;
  let sawFrame = false;
  let sawScan = false;
  for (;;) {
    if (content[offset] !== 0xff) invalid();
    while (content[offset] === 0xff) offset += 1;
    const marker = content[offset];
    offset += 1;
    if (marker === 0xd9) break;
    if (marker === undefined || marker < 0xc0 || (marker >= 0xd0 && marker <= 0xd8) || offset + 2 > content.length) {
      invalid();
    }
    const length = content.readUInt16BE(offset);
    if (length < 2 || offset + length > content.length) invalid();
    offset += length;
    if (marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) sawFrame = true;
    if (marker !== 0xda) continue;
    sawScan = true;
    // Entropy-coded data runs to the next marker other than a stuffed 0xff byte, fill, or a restart marker.
    for (;;) {
      offset = content.indexOf(0xff, offset);
      if (offset < 0 || offset + 1 >= content.length) invalid();
      const next = content[offset + 1]!;
      if (next === 0xff) offset += 1;
      else if (next === 0 || (next >= 0xd0 && next <= 0xd7)) offset += 2;
      else break;
    }
  }
  if (!sawFrame || !sawScan || offset !== content.length) invalid();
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

function checkCsv(content: Buffer): Omit<ExportableAttachment, "contentType"> {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(content);
  } catch {
    invalid();
  }
  if (/[\0-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(text) || /^\s*(?:#!|<)/.test(text)) invalid();
  if (!isRectangular(text, ",") && !isRectangular(text, ";")) invalid();
  // Plain signed numbers are safe. Both delimiters count, because the spreadsheet program chooses its own.
  const spreadsheetFormulaRisk =
    /(?:^|[,;\t\r\n"])[ \u00a0\u2000-\u200b\u3000\ufeff]*(?:[=@\uff1d\uff20]|[+\-\uff0b\uff0d](?![\d.]+%? *(?:$|[,;\t\r\n"])))/.test(text);
  return { spreadsheetFormulaRisk };
}
