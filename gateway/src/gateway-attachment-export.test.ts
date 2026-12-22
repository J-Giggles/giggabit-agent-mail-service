import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateRawSync, deflateSync } from "node:zlib";

import { afterEach, describe, expect, it, vi } from "vitest";

import { HostMailGateway, type AttachmentExportPolicy, type GatewayAuditEvent } from "./gateway.js";
import type { MailboxProvider } from "./provider.js";
import { AttachmentQuarantine, type AttachmentContentScanner } from "./quarantine.js";

const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const MAIN_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml";
const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const RELS = '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">';
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

interface Fixture {
  filename: string;
  contentType: string;
  content: Buffer;
}

interface ZipEntry {
  name: string;
  data: Buffer | string;
  declaredSize?: number;
  flags?: number;
  hidden?: string;
  extra?: Buffer;
}

function zip(entries: ZipEntry[]): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const data = Buffer.from(entry.data);
    const name = Buffer.from(entry.name);
    const packed = Buffer.concat([deflateRawSync(data), Buffer.from(entry.hidden ?? "")]);
    const fields = Buffer.alloc(26);
    fields.writeUInt16LE(20, 0);
    fields.writeUInt16LE(entry.flags ?? 0, 2);
    fields.writeUInt16LE(8, 4);
    fields.writeUInt32LE(crc32(data), 10);
    fields.writeUInt32LE(packed.length, 14);
    fields.writeUInt32LE(entry.declaredSize ?? data.length, 18);
    fields.writeUInt16LE(name.length, 22);
    const extra = entry.extra ?? Buffer.alloc(0);
    const localFields = Buffer.from(fields);
    localFields.writeUInt16LE(extra.length, 24);
    const local = Buffer.concat([Buffer.from("PK\x03\x04", "latin1"), localFields, name, extra, packed]);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(offset, 10);
    central.push(Buffer.concat([Buffer.from("PK\x01\x02\x14\x00", "latin1"), fields, tail, name]));
    locals.push(local);
    offset += local.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.write("PK\x05\x06", "latin1");
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

interface DocxOptions {
  mainType?: string;
  body?: string;
  documentRels?: string;
  defaults?: string;
  extra?: ZipEntry[];
}

function docxEntries(options: DocxOptions = {}): ZipEntry[] {
  return [
    {
      name: "[Content_Types].xml",
      data: `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${options.defaults ?? ""}<Override PartName="/word/document.xml" ContentType="${options.mainType ?? MAIN_TYPE}"/></Types>`,
    },
    {
      name: "_rels/.rels",
      data: `<?xml version="1.0"?>${RELS}<Relationship Id="rId1" Type="${REL}/officeDocument" Target="word/document.xml"/></Relationships>`,
    },
    {
      name: "word/_rels/document.xml.rels",
      data: `${RELS}${
        options.documentRels ??
        `<Relationship Id="rId1" Type="${REL}/hyperlink" Target="https://example.invalid/" TargetMode="External"/>`
      }</Relationships>`,
    },
    { name: "word/document.xml", data: options.body ?? `<w:document ${W}><w:t>Synthetic</w:t></w:document>` },
    ...(options.extra ?? []),
  ];
}

const docx = (options?: DocxOptions): Buffer => zip(docxEntries(options));

function pngChunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, checksum]);
}

const png = Buffer.concat([
  Buffer.from("89504e470d0a1a0a", "hex"),
  pngChunk("IHDR", Buffer.from("00000001000000010800000000", "hex")),
  pngChunk("IDAT", deflateSync(Buffer.from([0, 0]))),
  pngChunk("IEND", Buffer.alloc(0)),
]);
const jpeg = Buffer.from("ffd8ffe000044a46ffc0000b080001000101011100ffda0008010100003f0012ff0034ffd9", "hex");
const pdf = (body = "<< /Type /Catalog /OpenAction [3 0 R /Fit] >>"): Buffer =>
  Buffer.from(`%PDF-1.7\n1 0 obj\n${body}\nendobj\ntrailer << /Root 1 0 R >>\nstartxref\n9\n%%EOF\n`, "latin1");
const pdfObjectStream = (
  inner: string,
  dictionary = "/Type /ObjStm /N 1 /First 4 /Filter /FlateDecode",
  length?: number,
): Buffer => {
  const data = deflateSync(Buffer.from(inner, "latin1"));
  return pdf(`<< ${dictionary} /Length ${length ?? data.length} >>\nstream\n${data.toString("latin1")}\nendstream`);
};
const HIDDEN_JS = "1 0 << /S /JavaScript /JS (x) >>";

const asPdf = (content: Buffer): Fixture => ({ filename: "invoice.pdf", contentType: "application/pdf", content });
const asCsv = (content: Buffer | string): Fixture => ({
  filename: "table.csv",
  contentType: "text/csv",
  content: Buffer.from(content),
});
const asDocx = (content: Buffer): Fixture => ({ filename: "letter.docx", contentType: DOCX_MIME, content });

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

interface SetupOptions {
  policy?: AttachmentExportPolicy | null;
  scanner?: AttachmentContentScanner | null;
  audit?: (event: GatewayAuditEvent) => void;
  now?: () => Date;
}

const principal = (runId = "run-1") => ({
  tokenId: "token-1",
  runId,
  nodeId: "node-1",
  expiresAt: "2026-07-11T18:00:00.000Z",
});

async function setup(fixture: Fixture, options: SetupOptions = {}) {
  const root = await mkdtemp(join(tmpdir(), "attachment-export-"));
  roots.push(root);
  const events: GatewayAuditEvent[] = [];
  const scanContent = vi.fn<AttachmentContentScanner["scanContent"]>(async () => ({ clean: true }));
  const provider = (grantId: string): MailboxProvider => ({
    grant: { grantId, label: "Synthetic", provider: "fake" },
    listFolders: async () => [],
    search: async () => [],
    read: async () => {
      throw new Error("not used");
    },
    downloadAttachment: async () => ({ ...fixture, content: Buffer.from(fixture.content) }),
  });
  const policy = options.policy === undefined ? { grantIds: ["mailbox-1"] } : options.policy;
  const scanner = options.scanner === undefined ? { scanContent } : options.scanner;
  const quarantine = new AttachmentQuarantine({
    root,
    scanner: { scan: async () => ({ clean: true }) },
    ...(options.now ? { now: options.now } : {}),
  });
  const gateway = new HostMailGateway({
    providers: [provider("mailbox-1"), provider("mailbox-2")],
    audit: (event) => {
      options.audit?.(event);
      events.push(event);
    },
    quarantine,
    ...(scanner ? { exportScanner: scanner } : {}),
    ...(policy ? { attachmentExportPolicy: policy } : {}),
  });
  const call = (action: string, grantId = "mailbox-1", runId = "run-1") =>
    gateway.callTool(principal(runId), "attachments", {
      action,
      grant_id: grantId,
      message_ref: "message-1",
      attachment_ref: "attachment-1",
    });
  await call("download");
  events.length = 0;
  return { call, events, quarantine, scanContent };
}

async function expectRefused(fixture: Fixture, reason: string, options?: SetupOptions): Promise<void> {
  const { call, events } = await setup(fixture, options);
  await expect(call("export")).rejects.toThrow("attachment export was refused");
  expect(events).toEqual([
    expect.objectContaining({
      action: `attachments.export.refused.${reason}`,
      grantId: "mailbox-1",
      runId: "run-1",
      targetRef: "attachment-1",
    }),
  ]);
}

describe("Attachment export policy", () => {
  it("is off without operator policy and for grants outside it", async () => {
    await expectRefused(asPdf(pdf()), "not_enabled", { policy: null });
    await expectRefused(asPdf(pdf()), "not_enabled", { policy: { grantIds: ["mailbox-2"] } });
  });

  it("cannot be bypassed by naming an enabled grant for another grant's attachment", async () => {
    const { call, events } = await setup(asPdf(pdf()), { policy: { grantIds: ["mailbox-2"] } });
    await expect(call("export", "mailbox-2")).rejects.toThrow("attachment export was refused");
    expect(events[0]?.action).toBe("attachments.export.refused.unavailable");
  });

  it("rejects an export cap outside the hard limit", async () => {
    for (const maxBytes of [0, 1.5, 10 * 1024 * 1024 + 1]) {
      await expect(setup(asPdf(pdf()), { policy: { grantIds: ["mailbox-1"], maxBytes } })).rejects.toThrow(
        "attachment export policy is invalid",
      );
    }
  });
});

describe("Attachment export gates", () => {
  it.each<[string, Fixture, string]>([
    ["pdf", asPdf(pdf()), "application/pdf"],
    ["pdf with a benign object stream", asPdf(pdfObjectStream("7 0 << /Type /Page /A (/a#b \\) x) /B <41 4> /C [1 0 R -1.5 null] >>")), "application/pdf"],
    ["png", { filename: "a.PNG", contentType: "image/png", content: png }, "image/png"],
    ["jpeg", { filename: "a.jpg", contentType: "image/jpeg; name=a.jpg", content: jpeg }, "image/jpeg"],
    ["csv", asCsv('name,note\r\n"Doe, J","said ""hi""\nagain"\r\n'), "text/csv"],
    ["docx", asDocx(docx()), DOCX_MIME],
  ])("exports the exact scanned bytes of a %s", async (_name, fixture, contentType) => {
    const { call, events, scanContent } = await setup(fixture);
    let scanned: Buffer | undefined;
    scanContent.mockImplementation(async (content) => {
      scanned = Buffer.from(content);
      return { clean: true };
    });
    const result = await call("export");
    expect(result).toMatchObject({
      action: "export",
      grant_id: "mailbox-1",
      trust: "untrusted_email_content",
      attachment: { attachment_ref: "attachment-1", content_type: contentType, size: fixture.content.length },
    });
    const exported = Buffer.from(result.content_base64 as string, "base64");
    expect(exported.equals(fixture.content)).toBe(true);
    expect(scanned?.equals(exported)).toBe(true);
    expect(events).toEqual([expect.objectContaining({ action: "attachments.export", targetRef: "attachment-1" })]);
    expect(JSON.stringify(events)).not.toContain(fixture.filename);
  });

  it("enforces the operator size cap at its exact boundary", async () => {
    const fixture = asPdf(pdf());
    const size = fixture.content.length;
    const allowed = await setup(fixture, { policy: { grantIds: ["mailbox-1"], maxBytes: size } });
    await expect(allowed.call("export")).resolves.toMatchObject({ action: "export" });
    await expectRefused(fixture, "too_large", { policy: { grantIds: ["mailbox-1"], maxBytes: size - 1 } });
  });

  it("refuses infected content, scanner failure, and a missing scanner", async () => {
    await expectRefused(asPdf(pdf()), "infected", { scanner: { scanContent: async () => ({ clean: false }) } });
    await expectRefused(asPdf(pdf()), "scan_failed", {
      scanner: { scanContent: async () => Promise.reject(new Error("timeout")) },
    });
    await expectRefused(asPdf(pdf()), "scan_failed", { scanner: null });
  });

  it("allows one export at a time per run and two overall", async () => {
    const { call, events, scanContent } = await setup(asPdf(pdf()));
    await call("download", "mailbox-1", "run-2");
    await call("download", "mailbox-1", "run-3");
    events.length = 0;
    let finish = () => {};
    const blocked = new Promise<void>((resolve) => {
      finish = resolve;
    });
    scanContent.mockImplementation(async () => {
      await blocked;
      return { clean: true };
    });
    const first = call("export");
    await expect(call("export")).rejects.toThrow("attachment export was refused");
    const second = call("export", "mailbox-1", "run-2");
    await expect(call("export", "mailbox-1", "run-3")).rejects.toThrow("attachment export was refused");
    expect(events.map((event) => [event.runId, event.action])).toEqual([
      ["run-1", "attachments.export.refused.busy"],
      ["run-3", "attachments.export.refused.busy"],
    ]);
    finish();
    await Promise.all([first, second]);
    await expect(call("export", "mailbox-1", "run-3")).resolves.toMatchObject({ action: "export" });
  });

  it("returns nothing when the allowed export cannot be audited", async () => {
    let failing = false;
    const { call } = await setup(asPdf(pdf()), {
      audit: () => {
        if (failing) throw new Error("audit unavailable");
      },
    });
    failing = true;
    await expect(call("export")).rejects.toThrow("audit unavailable");
  });

  it("refuses another run, an ended run, and an expired attachment", async () => {
    const other = await setup(asPdf(pdf()));
    await expect(other.call("export", "mailbox-1", "run-2")).rejects.toThrow("attachment export was refused");
    expect(other.events[0]).toMatchObject({ action: "attachments.export.refused.unavailable", runId: "run-2" });

    const ended = await setup(asPdf(pdf()));
    ended.scanContent.mockImplementation(async () => {
      await ended.quarantine.cleanupRun("run-1");
      return { clean: true };
    });
    await expect(ended.call("export")).rejects.toThrow("attachment export was refused");
    expect(ended.events[0]?.action).toBe("attachments.export.refused.unavailable");

    let now = new Date("2026-07-11T10:00:00.000Z");
    const expired = await setup(asPdf(pdf()), { now: () => now });
    now = new Date("2026-07-12T10:00:00.000Z");
    await expect(expired.call("export")).rejects.toThrow("attachment export was refused");
  });
});

describe("Attachment export type checks", () => {
  it.each<[string, Fixture, string]>([
    ["executable", { filename: "a.exe", contentType: "application/x-msdownload", content: Buffer.from("MZ") }, "type_not_allowed"],
    ["script", { filename: "a.sh", contentType: "text/x-shellscript", content: Buffer.from("#!/bin/sh\n") }, "type_not_allowed"],
    ["archive", { filename: "a.zip", contentType: "application/zip", content: zip([]) }, "type_not_allowed"],
    ["macro document", { filename: "a.docm", contentType: DOCX_MIME, content: docx() }, "type_not_allowed"],
    ["double extension", { filename: "a.pdf.exe", contentType: "application/pdf", content: pdf() }, "type_not_allowed"],
    ["mismatched MIME type", { filename: "a.pdf", contentType: "image/png", content: pdf() }, "type_mismatch"],
    ["generic MIME type", { filename: "a.pdf", contentType: "application/octet-stream", content: pdf() }, "type_mismatch"],
    ["executable named pdf", asPdf(Buffer.from("MZ\x90\x00")), "invalid_content"],
    ["png named jpeg", { filename: "a.jpg", contentType: "image/jpeg", content: png }, "invalid_content"],
    ["png with trailing data", { filename: "a.png", contentType: "image/png", content: Buffer.concat([png, zip([])]) }, "invalid_content"],
    ["truncated png", { filename: "a.png", contentType: "image/png", content: png.subarray(0, -6) }, "invalid_content"],
    ["jpeg with trailing data", { filename: "a.jpg", contentType: "image/jpeg", content: Buffer.concat([jpeg, zip([])]) }, "invalid_content"],
    ["truncated jpeg", { filename: "a.jpg", contentType: "image/jpeg", content: jpeg.subarray(0, -2) }, "invalid_content"],
    ["pdf with an appended archive", asPdf(Buffer.concat([pdf(), docx()])), "invalid_content"],
    ["pdf wrapping an archive", asPdf(pdf(zip([]).toString("latin1"))), "invalid_content"],
  ])("refuses %s", async (_name, fixture, reason) => {
    await expectRefused(fixture, reason);
  });

  it.each<[string, Buffer]>([
    ["JavaScript", pdf("<< /S /JavaScript /JS (app.alert\\(1\\)) >>")],
    ["an escaped JavaScript name", pdf("<< /S /J#61vaScript >>")],
    ["a launch action", pdf("<< /S /Launch >>")],
    ["an embedded file", pdf("<< /Type /EmbeddedFile >>")],
    ["a mismatched closer", pdfObjectStream(HIDDEN_JS, "/X << ] >> /Type /ObjStm /N 1 /First 4 /Filter /FlateDecode")],
    ["a malformed hex string", pdfObjectStream(HIDDEN_JS, "/X <41 <<42 > /Type /ObjStm /N 1 /First 4 /Filter /FlateDecode")],
    ["a stray value", pdfObjectStream(HIDDEN_JS, "/X 1 (a) /Y /Type /ObjStm /N 1 /First 4 /Filter /FlateDecode")],
    ["a stray keyword before its data", pdf(`<< /Type /ObjStm /N 1 /First 4 >> x stream\nendstream`)],
    ["a malformed name escape", pdf("<< /S /JavaScri#7zt >>")],
    ["a malformed name escape in an array", pdf("[ << /S /JavaScri#7zt >> ]")],
    ["a malformed name escape in an object stream", pdfObjectStream("7 0 << /S /JavaScri#7zt >>")],
    ["an object hidden in an object stream's string", pdfObjectStream("7 1 (<< /S /JavaScri#7zt >>)")],
    ["comments that would take quadratic time", pdf("obj %".repeat(1_000_000))],
    ["a name in its own object", pdf("/JavaScri#7zt")],
    ["a name in its own object after a comment", pdf("null\nendobj\n5 0 %x\nobj /JavaScri#7zt")],
    ["an indirect action type", pdf("<< /S 5 0 R /JS (x) >>")],
    ["overlapping object-stream offsets", pdfObjectStream("5 0 6 11 /JavaScript1 ", "/Type /ObjStm /N 2 /First 9 /Filter /FlateDecode")],
    ["a short object-stream length", pdfObjectStream("7 0 << /Type /Page >>", undefined, 12)],
    ["byte 0x80 after a name", pdf("<< /S /JavaScript\x80 /JS (x) >>")],
    ["byte 0xff after a name", pdf("<< /S /Launch\xff /F (x) >>")],
    ["byte 0x80 before an object", Buffer.from(pdfObjectStream(HIDDEN_JS).toString("latin1").replace("obj\n", "obj\x80"), "latin1")],
    ["a vertical tab before an object", Buffer.from(pdfObjectStream(HIDDEN_JS).toString("latin1").replace("obj\n", "obj\x0b"), "latin1")],
    ["excessive nesting", pdf("[".repeat(100_000))],
    ["encryption", pdf("<< /Encrypt 4 0 R >>")],
    ["JavaScript in an object stream", pdfObjectStream("1 0 << /S /JavaScript >>")],
    ["an undecodable object stream", pdfObjectStream("1 0 <<>>", "/Type /ObjStm /N 1 /First 4 /Filter /LZWDecode")],
    ["a corrupt object stream", pdfObjectStream("1 0 <<>>").fill(0xff, 90, 100)],
    ["an object stream behind a string", pdfObjectStream(HIDDEN_JS, "/Filter /FlateDecode /X (endobj) /Type /ObjStm /N 1 /First 4")],
    ["an object stream behind a comment", pdfObjectStream(HIDDEN_JS, "/Filter /FlateDecode %endobj\n /Type /ObjStm /N 1 /First 4")],
    ["an object stream with a nested decoy", pdfObjectStream(HIDDEN_JS, "/X << /Y (>>) >> /Type /ObjStm /N 1 /First 4 /Filter [/FlateDecode]")],
    ["an object stream with an indirect type", pdfObjectStream(HIDDEN_JS, "/Type 9 0 R /N 1 /Filter /FlateDecode")],
    ["an object stream with an indirect filter", pdfObjectStream(HIDDEN_JS, "/Type /ObjStm /N 1 /First 4 /Filter 9 0 R")],
    ["an object stream inside a comment", pdf(`<<>>\nendobj\n%${pdfObjectStream(HIDDEN_JS).toString("latin1").slice(9, -60)}`)],
    ["a file attachment annotation", pdf("<< /Subtype /FileAttachment >>")],
    ["a file specification with contents", pdf("<< /Type /Filespec /EF << /F 8 0 R >> >>")],
    ["an oversized object stream", pdfObjectStream(" ".repeat(33 * 1024 * 1024))],
  ])("refuses a PDF with %s", async (_name, content) => {
    await expectRefused(asPdf(content), "active_content");
  });

  const LINK = "<< /Type /Annot /Subtype /Link /A << /S /URI /URI (https://example.invalid/) >> >>";
  const URI = "<< /S /URI /URI (https://example.invalid/) >>";
  const objects = (...bodies: string[]) => pdf(bodies.join("\nendobj\n5 0 obj\n"));

  it.each<[string, Buffer]>([
    ["a clickable link", pdf(LINK)],
    ["a clickable link and a page to open at", objects("<< /Type /Catalog /OpenAction [3 0 R /Fit] >>", LINK)],
    ["a clickable link and a go-to action on open", objects("<< /OpenAction << /S /GoTo /D [3 0 R /Fit] >> >>", LINK)],
    ["a clickable link and an indirect go-to action on open", objects("<< /OpenAction 5 0 R >>", "<< /S /GoTo /D [3 0 R /Fit] >>", LINK)],
    ["a link action in its own object", objects("<< /Subtype /Link /A 5 0 R >>", URI)],
    ["a clickable bookmark", pdf("<< /Title (x) /Next 5 0 R /A << /S /URI /URI (https://example.invalid/) >> >>")],
    ["a clickable link in an object stream", pdfObjectStream(`7 0 ${LINK}`)],
  ])("exports a PDF with %s", async (_name, content) => {
    const { call } = await setup(asPdf(content));
    await expect(call("export")).resolves.toMatchObject({ action: "export" });
  });

  it.each<[string, Buffer]>([
    ["when the document opens", pdf(`<< /Type /Catalog /OpenAction ${URI} >>`)],
    ["through an indirect open action", objects("<< /OpenAction 5 0 R >>", URI)],
    ["through an open action defined later in an object stream", Buffer.concat([
      pdf("<< /OpenAction 7 0 R >>"),
      pdfObjectStream(`7 0 ${URI}`),
    ])],
    ["through an open action hidden by an escaped name", pdf(`<< /Open#41ction ${URI} >>`)],
    ["through an open action array", pdf(`<< /OpenAction [${URI}] >>`)],
    ["after a go-to action", pdf(`<< /OpenAction << /S /GoTo /D [3 0 R /Fit] /Next ${URI} >> >>`)],
    ["after a go-to action, by reference", objects("<< /OpenAction << /S /GoTo /Next 5 0 R >> >>", URI)],
    ["after an indirect go-to action", objects("<< /OpenAction 5 0 R >>", "<< /S /GoTo /D [3 0 R /Fit] /Next [6 0 R] >>")],
    ["when a page opens", pdf(`<< /Type /Page /AA << /O ${URI} >> >>`)],
    ["when a page opens, by reference", objects("<< /Type /Page /AA 5 0 R >>", "<< /O 6 0 R >>")],
    ["when a page closes", pdf(`<< /Type /Page /AA << /C ${URI} >> >>`)],
    ["when an annotation becomes visible", pdf(`<< /Type /Annot /AA << /PV ${URI} >> >>`)],
    ["when the document closes", pdf(`<< /Type /Catalog /AA << /WC ${URI} >> >>`)],
    ["when a page opens, from an object stream", pdfObjectStream(`7 0 << /Type /Page /AA << /O ${URI} >> >>`)],
    ["through a repeated action type", pdf("<< /OpenAction << /S /GoTo /S /URI /URI (https://example.invalid/) >> >>")],
    ["through an indirect action type", pdf("<< /OpenAction << /S 5 0 R /URI (https://example.invalid/) >> >>")],
    ["through an unexpected key", pdf(`<< /Type /Page /X ${URI} >>`)],
    ["to load external data", pdf("<< /Type /XObject /F << /FS /URL /F (https://example.invalid/) >> >>")],
  ])("refuses a PDF that opens a web address %s", async (_name, content) => {
    await expectRefused(asPdf(content), "active_content");
  });

  it.each<[string, Buffer | string]>([
    ["empty", ""],
    ["binary", Buffer.from("a,b\n\x00,c\n", "latin1")],
    ["not UTF-8", Buffer.from("a,b\n\xff,c\n", "latin1")],
    ["ragged", "a,b\n1,2,3\n"],
    ["single-column", "a\nb\n"],
    ["unbalanced", 'a,b\n"1,2\n'],
    ["a script", "#!/bin/sh,x\na,b\n"],
    ["markup", "<script>a,b</script>\n"],
    ["a C1 control character", "a,b\n\u009b,c\n"],
  ])("refuses CSV that is %s", async (_name, content) => {
    await expectRefused(asCsv(content), "invalid_content");
  });

  it("flags a formula behind a no-break space", async () => {
    const { call } = await setup(asCsv("name,value\nx,\u00a0=1+1\n"));
    await expect(call("export")).resolves.toMatchObject({ attachment: { spreadsheet_formula_risk: true } });
  });

  it("flags spreadsheet formulas without changing the data", async () => {
    const risky = await setup(asCsv('name,value\nx,"=1+1"\n'));
    const result = await risky.call("export");
    expect(result).toMatchObject({ attachment: { spreadsheet_formula_risk: true } });
    expect(Buffer.from(result.content_base64 as string, "base64").toString()).toBe('name,value\nx,"=1+1"\n');
    const plain = await setup(asCsv("name,value\nx,-1.5\n"));
    await expect(plain.call("export")).resolves.toMatchObject({ attachment: { spreadsheet_formula_risk: false } });
  });

  const image = '<Default Extension="png" ContentType="image/png"/>';
  it("accepts a DOCX with a genuine embedded image", async () => {
    const { call } = await setup(asDocx(docx({ defaults: image, extra: [{ name: "word/media/a.png", data: png }] })));
    await expect(call("export")).resolves.toMatchObject({ action: "export" });
  });

  const mark = (type: string) => `<w:r><w:fldChar w:fldCharType="${type}"/></w:r>`;
  const field = (...codes: string[]) =>
    `<w:document ${W}>${codes
      .map((code) => `<w:p>${mark("begin")}${code}${mark("end")}</w:p>`)
      .join("")}</w:document>`;
  const code = (text: string) => `<w:r><w:instrText xml:space="preserve">${text}</w:instrText></w:r>`;

  it("accepts ordinary Word fields, comments, and packaging padding", async () => {
    const body = field(
      code(" PAGE "),
      `${code(" IF ")}${mark("begin")}${code("PAGE")}${mark("separate")}1${mark("end")}${code(' = 1 "a" "b"')}`,
      code(' HYPERLINK "https://example.invalid/?a=1&amp;b=2" '),
      code(" HYPERLINK \\l &quot;part&quot; "),
      code(' HYPERLINK "https://example.invalid/" \\o "Tip: here" \\t "_blank" \\* MERGEFORMAT'),
      `<w:r><w:rPr><x:glow xmlns:x="urn:x"/></w:rPr><w:instrText>PA</w:instrText></w:r>${code("GE")}`,
    ).replace("</w:document>", '<!-- note --><w:fldSimple w:instr=" TOC \\o "/></w:document>');
    const padding = Buffer.from("20a2080028a0000000000000", "hex");
    const { call } = await setup(asDocx(docx({ body, extra: [{ name: "word/a.xml", data: "<a/>", extra: padding }] })));
    await expect(call("export")).resolves.toMatchObject({ action: "export" });
  });

  it.each<[string, string]>([
    ["an entity", field(code("&#68;DEAUTO x"))],
    ["CDATA", field(code("<![CDATA[DDEAUTO x]]>"))],
    ["a comment", field(code("D<!-- -->DEAUTO x"))],
    ["an earlier field", field(code("PAGE"), code("DDEAUTO x"))],
    ["character codes", field(code("QUOTE 68 68 69"))],
    ["a nested field", field(`${mark("begin")}${code("PAGE")}${mark("end")}${code("AUTO x")}`)],
    ["a simple field entity", '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:fldSimple w:instr="D&#68;EAUTO x"/></w:document>'],
    ["a single-quoted simple field", `<w:document ${W}><w:fldSimple w:instr='DDEAUTO "x"'/></w:document>`],
    ["another prefix", `<w:document ${W} ${W.replace(":w", ":\u00e9")}><\u00e9:fldSimple \u00e9:instr='DDE x'/></w:document>`],
    ["no enclosing field", `<w:document ${W}>${code("DDEAUTO x")}</w:document>`],
    ["an external picture field", field(code('INCLUDEPICTURE "http://example.invalid/a.png"'))],
    ["a file hyperlink field", field(code('HYPERLINK "file:///a.exe"'))],
    ["a VML source", '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><v:imagedata xmlns:v="urn:schemas-microsoft-com:vml" src="file://example.invalid/a"/></w:document>'],
    ["an ignorable namespace", field(`<w:r><x:instrText xmlns:x="urn:x"> REF </x:instrText></w:r>${code("DDEAUTO x")}`)],
    ["an ignorable wrapper", field(`<x:a xmlns:x="urn:x">${code(" REF ")}</x:a>${code("DDEAUTO x")}`)],
    ["alternate content", field(
      `<m:AlternateContent xmlns:m="http://schemas.openxmlformats.org/markup-compatibility/2006"><m:Choice Requires="x">${code(" REF ")}</m:Choice><m:Fallback>${code("DDEAUTO x")}</m:Fallback></m:AlternateContent>`,
    )],
    ["deleted text", field(`<w:r><w:delInstrText> REF </w:delInstrText></w:r>${code("DDEAUTO x")}`)],
    ["a deleted run", field(`<w:del>${code(" REF ")}</w:del>${code("DDEAUTO x")}`)],
    ["text among the code", field(`${code("REF ")}<w:r><w:t>x</w:t></w:r>`)],
    ["a rebound prefix", field(`<w:r><w:instrText xmlns:w="urn:x"> REF </w:instrText></w:r>${code("DDEAUTO x")}`)],
    ["a second hyperlink target", field(code('HYPERLINK "https://example.invalid" "file:///a.exe"'))],
    ["a hyperlink target after a bookmark", field(code('HYPERLINK \\l "x" "file:///a.exe"'))],
    ["a bookmark wrapper", field(`<w:bookmarkStart>${code("AUTHOR ")}</w:bookmarkStart>${code("DDEAUTO x")}`)],
    ["a properties wrapper", field(`<w:pPr>${code("AUTHOR ")}</w:pPr>${code("DDEAUTO x")}`)],
    ["code outside a run", field(`<w:instrText>AUTHOR </w:instrText>${code("DDEAUTO x")}`)],
    ["code inside run properties", field(`<w:r><w:rPr><w:instrText>AUTHOR </w:instrText></w:rPr></w:r>${code("DDEAUTO x")}`)],
    ["a hyperlink path after a format switch", field(code('HYPERLINK \\* "/tmp/a.exe" \\l "x"'))],
    ["a relative hyperlink after a format switch", field(code('HYPERLINK \\* "a.exe" \\l "x"'))],
    ["a path in a bookmark", field(code('HYPERLINK \\l "../a.exe"'))],
    ["excessive field nesting", `<w:document ${W}>${`${mark("begin")}${code("= ")}`.repeat(1000)}</w:document>`],
    ["a mail merge", '<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:mailMerge><w:connectString w:val="x"/></w:mailMerge></w:settings>'],
  ])("refuses a DOCX field or reference hidden by %s", async (_name, body) => {
    await expectRefused(asDocx(docx({ body })), "active_content");
  });

  it("spends bounded work on nested fields and repeated attributes", async () => {
    const nested = `${mark("begin")}${code("PAGE")}${mark("end")}`;
    const started = performance.now();
    const { call } = await setup(
      asDocx(docx({ body: field(`${code(`${" ".repeat(20_000_000)}= `)}${nested.repeat(200_000)}`) })),
    );
    await expect(call("export")).resolves.toMatchObject({ action: "export" });
    await expectRefused(
      asDocx(docx({ body: `<a>${`<a ${' a:src=""'.repeat(1000)}/>`.repeat(5000)}</a>` })),
      "invalid_content",
    );
    expect(performance.now() - started).toBeLessThan(4000);
  });

  it("accepts Microsoft 365 label and task metadata relationships", async () => {
    const base = "http://schemas.microsoft.com/office";
    const documentRels = ["2020/02/relationships/classificationlabels", "2020/10/relationships/intelligence"]
      .map((type, index) => `<Relationship Id="r${index}" Type="${base}/${type}" Target="a.xml"/>`)
      .join("");
    const { call } = await setup(asDocx(docx({ documentRels, extra: [{ name: "word/a.xml", data: "<a/>" }] })));
    await expect(call("export")).resolves.toMatchObject({ action: "export" });
  });

  it.each(["aFChunk", "control", "vbaProject", "oleObject"])("refuses a DOCX %s relationship", async (type) => {
    const documentRels = `<Relationship Id="r" Type="${REL}/${type}" Target="a.xml"/>`;
    await expectRefused(asDocx(docx({ documentRels, extra: [{ name: "word/a.xml", data: "<a/>" }] })), "active_content");
  });

  it.each<[string, Buffer, string]>([
    ["an oversized relationship part", docx({ documentRels: "<a/>".repeat(1024 * 1024) }), "invalid_content"],
    ["an excessive number of tags", docx({ body: `<a>${"<a/>".repeat(2_100_000)}</a>` }), "invalid_content"],
    ["a payload in a ZIP extra field", docx({ extra: [{ name: "word/a.xml", data: "<a/>", extra: Buffer.from("4d5a040001020304", "hex") }] }), "invalid_content"],
    ["another archive", zip([{ name: "a.txt", data: "hello" }]), "invalid_content"],
    ["a macro-enabled main part", docx({ mainType: "application/vnd.ms-word.document.macroEnabled.main+xml" }), "active_content"],
    ["a VBA project", docx({
      defaults: '<Default Extension="bin" ContentType="application/vnd.ms-office.vbaProject"/>',
      extra: [{ name: "word/vbaProject.bin", data: "synthetic" }],
    }), "active_content"],
    ["an executable posing as an image", docx({ defaults: image, extra: [{ name: "word/media/a.png", data: "MZ synthetic" }] }), "active_content"],
    ["an executable posing as XML", docx({ extra: [{ name: "word/a.xml", data: "MZ synthetic" }] }), "invalid_content"],
    ["an undeclared part", docx({ extra: [{ name: "word/a.exe", data: "MZ synthetic" }] }), "active_content"],
    ["an external template", docx({
      documentRels: `<Relationship Id="r" Type="${REL}/attachedTemplate" Target="https://example.invalid/a.dotm" TargetMode="External"/>`,
    }), "active_content"],
    ["a file hyperlink", docx({
      documentRels: `<Relationship Id="r" Type="${REL}/hyperlink" Target="file:///a.exe" TargetMode="External"/>`,
    }), "active_content"],
    ["an internal file hyperlink", docx({
      documentRels: `<Relationship Id="r" Type="${REL}/hyperlink" Target="../../../tmp/a.exe"/>`,
    }), "active_content"],
    ["a DDE field", docx({ body: field(code("DD") + code("EAUTO x")) }), "active_content"],
    ["an XML entity declaration", docx({ body: '<!DOCTYPE a [<!ENTITY b "c">]><a>&b;</a>' }), "invalid_content"],
    ["a zip bomb", docx({ extra: [{ name: "word/a.xml", data: Buffer.alloc(65 * 1024 * 1024, 0x20) }] }), "invalid_content"],
    ["a zip bomb with a false size", docx({
      extra: [{ name: "word/a.xml", data: Buffer.alloc(8 * 1024 * 1024, 0x20), declaredSize: 10 }],
    }), "invalid_content"],
    ["a traversal path", docx({ extra: [{ name: "../a.xml", data: "<a/>" }] }), "invalid_content"],
    ["duplicate parts", docx({ extra: [{ name: "WORD/document.xml", data: "<a/>" }] }), "invalid_content"],
    ["an encrypted entry", docx({ extra: [{ name: "word/a.xml", data: "<a/>", flags: 1 }] }), "invalid_content"],
    ["bytes hidden after an entry's compressed data", docx({ extra: [{ name: "word/a.xml", data: "<a/>", hidden: "MZ" }] }), "invalid_content"],
    ["a prepended payload", Buffer.concat([Buffer.from("PK\x03\x04MZ", "latin1"), docx()]), "invalid_content"],
    ["trailing data", Buffer.concat([docx(), Buffer.from("MZ")]), "invalid_content"],
  ])("refuses a DOCX that is or contains %s", async (_name, content, reason) => {
    await expectRefused(asDocx(content), reason);
  });
});
