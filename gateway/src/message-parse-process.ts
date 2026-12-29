import { writeFileSync } from "node:fs";

import { simpleParser, type AddressObject } from "mailparser";

// Runs in its own process, started by message-parser.ts. Keep imports to packages only, so Node can also load this
// file as TypeScript in tests.

export interface ParseRequest {
  source: Uint8Array;
  /** Returns this attachment's content and leaves out the message text. */
  attachmentIndex?: number;
  /** Returns a short preview instead of the message text, HTML, and attachments. */
  summary?: boolean;
}

export interface ParsedAttachment {
  filename?: string;
  contentType: string;
  size: number;
  content?: Uint8Array;
}

export interface ParsedMessage {
  subject: string;
  /** For display only. Names in it are not escaped, so never read addresses from it. */
  from: string;
  /** The sender that the mail parser found, when it found exactly one. It can be wrong for unusual messages. */
  sender?: string;
  /** The From line as it was sent, on one line. Left out when the headers could hold more than one. */
  fromLine?: string;
  to?: string;
  cc?: string;
  receivedAt: string;
  text: string;
  html?: string;
  /** Something was longer than the gateway returns: text, an address list, or the attachment list. */
  truncated: boolean;
  /** Only the HTML was cut, which agents never get. */
  htmlTruncated?: boolean;
  messageId?: string;
  inReplyTo?: string;
  references?: string[];
  attachments: ParsedAttachment[];
  /** The text of each header that can mark automatic mail, once for each time it appears. */
  headers: Record<string, string[]>;
}

const HEADERS = ["auto-submitted", "precedence", "list-id", "return-path", "x-autoreply", "x-autorespond"];

// The gateway handles these values on its only thread, so their size is limited here.
const MAX_BODY = 1024 * 1024;
const MAX_ADDRESSES = 20_000;
const MAX_ATTACHMENTS = 500;
const MAX_REFERENCES = 100;
const MAX_REPEATED_HEADERS = 20;
const PREVIEW = 200;
/** The parser makes the text of an HTML message from at most this much of it, and does not say when it stopped. */
const MAX_HTML_AS_TEXT = 1 << 24;

function limit(value: string, length: number): string {
  return value.length > length ? `${value.slice(0, length)}…` : value;
}

function formatAddress(value: AddressObject | AddressObject[]): string {
  if (Array.isArray(value)) return value.map((item) => item.text).filter(Boolean).join(", ");
  return value.text;
}

function headerText(source: Uint8Array): string {
  const text = Buffer.from(source.buffer, source.byteOffset, Math.min(source.byteLength, MAX_BODY)).toString("latin1");
  return text.slice(0, /\r?\n\r?\n/.exec(text)?.index);
}

/** Uses the parsed structure, because the displayed text can be read in more than one way. */
function onlySender(value: AddressObject | undefined): string | undefined {
  const [only, ...others] = value?.value ?? [];
  if (!only || others.length > 0 || only.group || !only.address || only.address.length > 1_000) return undefined;
  return only.address;
}

async function parse({ source, attachmentIndex, summary }: ParseRequest): Promise<ParsedMessage> {
  const parsed = await simpleParser(Buffer.from(source.buffer, source.byteOffset, source.byteLength), {
    keepCidLinks: true,
    skipHtmlToText: attachmentIndex !== undefined,
    skipTextToHtml: true,
  });
  const wantsBody = attachmentIndex === undefined && !summary;
  const text = parsed.text ?? "";
  const html = typeof parsed.html === "string" ? parsed.html : undefined;
  const sender = onlySender(parsed.from);
  const fromLines = parsed.headerLines.filter((header) => header.key === "from");
  // Counts malformed ones too, which the parser above ignores and another program may not.
  const fromCount = headerText(source).match(/(?:^|[\r\n])from[\s\0]*:/gi)?.length;
  const fromLine = fromLines[0] && Buffer.from(fromLines[0].line, "latin1").toString("utf8").replace(/^[^:]*:/, "").replace(/\r?\n(?=[ \t])/g, "");
  const references = parsed.references ? [parsed.references].flat() : undefined;
  return {
    subject: limit(parsed.subject ?? "", 2_000),
    from: parsed.from ? limit(formatAddress(parsed.from), MAX_ADDRESSES) : "",
    ...(sender === undefined ? {} : { sender }),
    ...(fromLine === undefined || fromLines.length !== 1 || fromCount !== 1 ? {} : { fromLine: limit(fromLine, 1_000) }),
    ...(parsed.to ? { to: limit(formatAddress(parsed.to), MAX_ADDRESSES) } : {}),
    ...(parsed.cc ? { cc: limit(formatAddress(parsed.cc), MAX_ADDRESSES) } : {}),
    receivedAt: (parsed.date ?? new Date(0)).toISOString(),
    text: summary ? limit(text.trimStart().slice(0, PREVIEW * 20).replace(/\s+/g, " ").trimEnd(), PREVIEW) : wantsBody ? text.slice(0, MAX_BODY) : "",
    ...(wantsBody && html !== undefined ? { html: html.slice(0, MAX_BODY) } : {}),
    truncated:
      [parsed.from, parsed.to, parsed.cc].some((list) => list && formatAddress(list).length > MAX_ADDRESSES) ||
      (!summary &&
        (text.length > MAX_BODY || (html?.length ?? 0) > MAX_HTML_AS_TEXT || parsed.attachments.length > MAX_ATTACHMENTS)),
    ...(!summary && (html?.length ?? 0) > MAX_BODY ? { htmlTruncated: true } : {}),
    ...(parsed.messageId ? { messageId: limit(parsed.messageId, 2_000) } : {}),
    ...(parsed.inReplyTo ? { inReplyTo: limit(parsed.inReplyTo, 2_000) } : {}),
    ...(references ? { references: references.slice(-MAX_REFERENCES).map((reference) => limit(reference, 2_000)) } : {}),
    attachments: (summary ? [] : parsed.attachments.slice(0, MAX_ATTACHMENTS)).map((attachment, index) => ({
      ...(attachment.filename === undefined ? {} : { filename: limit(attachment.filename, 1_000) }),
      contentType: limit(attachment.contentType, 200),
      size: attachment.size,
      ...(index === attachmentIndex ? { content: attachment.content } : {}),
    })),
    // Read from the header lines, because the parser stores some of these under other names or as objects.
    headers: Object.fromEntries(
      HEADERS.map((name) => [
        name,
        parsed.headerLines
          .filter((header) => header.key === name)
          .slice(0, MAX_REPEATED_HEADERS)
          .map((header) => limit(header.line.replace(/^[^:]*:/, "").replace(/\s+/g, " ").trim(), 2_000)),
      ]),
    ),
  };
}

// If the host runs out of memory, this process should end before the gateway does.
try {
  writeFileSync("/proc/self/oom_score_adj", "1000");
} catch {
  // Not available outside Linux.
}

process.on("message", (request: ParseRequest) => {
  void parse(request).then(
    (message) => process.send!({ message }),
    () => process.send!({ failed: true }),
  );
});
process.send!({ ready: true });
