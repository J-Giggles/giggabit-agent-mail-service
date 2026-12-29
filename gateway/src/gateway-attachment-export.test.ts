import type { ChildProcess, fork } from "node:child_process";
import { createCipheriv, generateKeyPairSync } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { crc32, deflateSync } from "node:zlib";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  HostMailGateway,
  MAX_ATTACHMENT_EXPORT_BYTES,
  type AttachmentExportPolicy,
  type GatewayAuditEvent,
} from "./gateway.js";
import { ProcessAttachmentChecker, type AttachmentChecker } from "./attachment-checker.js";
import { checkExportableAttachment } from "./attachment-export.js";
import { AgentIdentityAuthority } from "./identity.js";
import type { MailboxProvider } from "./provider.js";
import { AttachmentQuarantine, QuarantineRefusal, ScannerBusyError, type AttachmentContentScanner } from "./quarantine.js";

interface Fixture {
  filename: string;
  contentType: string;
  content: Buffer;
}

// An empty ZIP archive: only the end record that ZIP readers search for.
const emptyZip = Buffer.concat([Buffer.from("PK\x05\x06", "latin1"), Buffer.alloc(18)]);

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
const pngOf = (...chunks: Buffer[]) => Buffer.concat([png.subarray(0, 8), ...chunks]);
const pngHeader = (width: number, height: number, tail = "0800000000") => {
  const size = Buffer.alloc(8);
  size.writeUInt32BE(width);
  size.writeUInt32BE(height, 4);
  return pngChunk("IHDR", Buffer.concat([size, Buffer.from(tail, "hex")]));
};
const PIXELS = pngChunk("IDAT", deflateSync(Buffer.from([0, 0])));
const END = pngChunk("IEND", Buffer.alloc(0));
const pngWith = (type: string, data: string) => pngOf(pngHeader(1, 1), pngChunk(type, Buffer.from(data, "latin1")), PIXELS, END);

const segment = (marker: number, data: Buffer | string) => {
  const body = Buffer.from(data as string, "latin1");
  const head = Buffer.from([0xff, marker, 0, 0]);
  head.writeUInt16BE(body.length + 2, 2);
  return Buffer.concat([head, body]);
};
const frame = (width: number, height: number, marker = 0xc0) => {
  const data = Buffer.from("080000000001011100", "hex");
  data.writeUInt16BE(height, 1);
  data.writeUInt16BE(width, 3);
  return segment(marker, data);
};
const SCAN = Buffer.concat([segment(0xda, Buffer.from("0101003f00", "hex")), Buffer.from("12ff0034", "hex")]);
const jpegOf = (...parts: Buffer[]) => Buffer.concat([Buffer.from("ffd8", "hex"), ...parts, Buffer.from("ffd9", "hex")]);
const jpeg = jpegOf(segment(0xe0, "JF"), frame(1, 1), SCAN);

const asPng = (content: Buffer): Fixture => ({ filename: "a.png", contentType: "image/png", content });
const asJpeg = (content: Buffer): Fixture => ({ filename: "a.jpg", contentType: "image/jpeg", content });
const asCsv = (content: Buffer | string): Fixture => ({
  filename: "table.csv",
  contentType: "text/csv",
  content: Buffer.from(content),
});

const EXCEL = "application/vnd.ms-excel";
/** The start of an old Excel file, and the parts of a new one: a file header, its directory entry, and the end record. */
const xls = Buffer.concat([Buffer.from("d0cf11e0a1b11ae1", "hex"), Buffer.alloc(504)]);
const zip = Buffer.concat([
  Buffer.from("PK\x03\x04", "latin1"), Buffer.alloc(26), Buffer.from("xl/workbook.xml"),
  Buffer.from("PK\x01\x02", "latin1"), Buffer.alloc(42), Buffer.from("xl/workbook.xml"),
  emptyZip,
]);

/** Repeatable noise, which is what compressed pixels look like. */
function noise(size: number, seed: number): Buffer {
  const key = Buffer.alloc(32);
  key.writeUInt32BE(seed);
  return createCipheriv("aes-256-ctr", key, Buffer.alloc(16)).update(Buffer.alloc(size));
}
const withMarks = (pixels: Buffer, marks: (Buffer | string)[]) => {
  marks.forEach((mark, index) => Buffer.from(mark as string, "latin1").copy(pixels, 5_000 + index * 1_000));
  return pixels;
};
const pngOfPixels = (pixels: Buffer) => {
  // Several chunks, as most programs write them.
  const chunks = [];
  for (let offset = 0; offset < pixels.length; offset += 65_536) chunks.push(pngChunk("IDAT", pixels.subarray(offset, offset + 65_536)));
  return asPng(pngOf(pngHeader(2_000, 1_500, "0802000000"), pngChunk("tEXt", Buffer.from("Comment\0Synthetic")), ...chunks, END));
};
const jpegOfPixels = (pixels: Buffer) => {
  // In a scan, 0xff is always followed by a zero.
  for (let offset = pixels.indexOf(0xff); offset >= 0; offset = pixels.indexOf(0xff, offset + 1)) pixels[offset] = 0xfe;
  return asJpeg(jpegOf(segment(0xe1, "Exif\0\0x"), frame(4_000, 3_000), segment(0xda, Buffer.from("0101003f00", "hex")), pixels));
};

const sample = asCsv("name,value\nsynthetic,1\n");

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

interface SetupOptions {
  policy?: AttachmentExportPolicy | null;
  scanner?: AttachmentContentScanner | null;
  audit?: (event: GatewayAuditEvent) => void;
  now?: () => Date;
  checker?: AttachmentChecker;
  maxRunBytes?: number;
}

const principal = (runId = "run-1") => ({
  tokenId: "token-1",
  runId,
  nodeId: "node-1",
  expiresAt: "2100-01-01T00:00:00.000Z",
});

async function setup(fixture: Fixture, options: SetupOptions = {}) {
  const root = await mkdtemp(join(tmpdir(), "attachment-export-"));
  roots.push(root);
  const events: GatewayAuditEvent[] = [];
  const duringDownload = { run: async () => {} };
  const scanContent = vi.fn<AttachmentContentScanner["scanContent"]>(async () => ({ clean: true }));
  const provider = (grantId: string): MailboxProvider => ({
    grant: { grantId, label: "Synthetic", provider: "fake" },
    listFolders: async () => [],
    search: async () => [],
    read: async () => {
      throw new Error("not used");
    },
    downloadAttachment: async () => {
      await duringDownload.run();
      return { ...fixture, content: Buffer.from(fixture.content) };
    },
  });
  const policy = options.policy === undefined ? { grantIds: ["mailbox-1"] } : options.policy;
  const scanner = options.scanner === undefined ? { scanContent } : options.scanner;
  const downloadScanner = { scan: vi.fn(async () => ({ clean: true })) };
  const quarantine = new AttachmentQuarantine({
    root,
    scanner: downloadScanner,
    ...(options.maxRunBytes ? { maxRunBytes: options.maxRunBytes } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
  const gateway = new HostMailGateway({
    providers: [provider("mailbox-1"), provider("mailbox-2")],
    audit: (event) => {
      options.audit?.(event);
      events.push(event);
    },
    quarantine,
    // Most tests are about the gateway. The process has tests of its own.
    exportChecker: options.checker ?? { check: async (input) => checkExportableAttachment(input) },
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
  return { call, downloadScanner, duringDownload, events, gateway, provider, quarantine, root, scanContent };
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
    await expectRefused(sample, "not_enabled", { policy: null });
    await expectRefused(sample, "not_enabled", { policy: { grantIds: ["mailbox-2"] } });
  });

  it("cannot be bypassed by naming an enabled grant for another grant's attachment", async () => {
    const { call, events } = await setup(sample, { policy: { grantIds: ["mailbox-2"] } });
    await expect(call("export", "mailbox-2")).rejects.toThrow("attachment export was refused");
    expect(events[0]?.action).toBe("attachments.export.refused.unavailable");
  });

  it("rejects an export cap outside the hard limit", async () => {
    for (const maxBytes of [0, 1.5, 10 * 1024 * 1024 + 1]) {
      await expect(setup(sample, { policy: { grantIds: ["mailbox-1"], maxBytes } })).rejects.toThrow(
        "attachment export policy is invalid",
      );
    }
  });
});

describe("Attachment export gates", () => {
  it.each<[string, Fixture, string]>([
    ["png", { filename: "a.PNG", contentType: "image/png", content: png }, "image/png"],
    ["jpeg", { filename: "a.jpg", contentType: "image/jpeg; name=a.jpg", content: jpeg }, "image/jpeg"],
    ["csv", asCsv('name,note\r\n"Doe, J","said ""hi""\nagain"\r\n'), "text/csv"],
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
    const fixture = sample;
    const size = fixture.content.length;
    const allowed = await setup(fixture, { policy: { grantIds: ["mailbox-1"], maxBytes: size } });
    await expect(allowed.call("export")).resolves.toMatchObject({ action: "export" });
    await expectRefused(fixture, "too_large", { policy: { grantIds: ["mailbox-1"], maxBytes: size - 1 } });
  });

  it("refuses infected content, scanner failure, and a missing scanner", async () => {
    await expectRefused(sample, "infected", { scanner: { scanContent: async () => ({ clean: false }) } });
    await expectRefused(sample, "scan_failed", {
      scanner: { scanContent: async () => Promise.reject(new Error("timeout")) },
    });
    await expectRefused(sample, "scan_failed", { scanner: null });
  });

  it("says busy when too many scans are waiting, and records refused downloads", async () => {
    await expectRefused(sample, "busy", { scanner: { scanContent: async () => Promise.reject(new ScannerBusyError()) } });
    const { call, events, quarantine } = await setup(sample);
    for (const [error, reason] of [[new ScannerBusyError(), "busy"], [new QuarantineRefusal("quarantine_full"), "quarantine_full"]] as const) {
      events.length = 0;
      vi.spyOn(quarantine, "store").mockRejectedValueOnce(error);
      await expect(call("download")).rejects.toThrow();
      expect(events.map((event) => event.action)).toEqual([`attachments.download.refused.${reason}`]);
    }
  });

  it("allows one export at a time per run and two overall", async () => {
    const { call, events, scanContent } = await setup(sample);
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
    const { call } = await setup(sample, {
      audit: () => {
        if (failing) throw new Error("audit unavailable");
      },
    });
    failing = true;
    await expect(call("export")).rejects.toThrow("audit unavailable");
  });

  it("refuses a quarantined file that was replaced by a link", async () => {
    const { call, events, quarantine } = await setup(sample);
    const { path } = quarantine.resolveForGrant("run-1", "mailbox-1", "attachment-1");
    await rename(path, `${path}.moved`);
    await symlink(`${path}.moved`, path);
    await expect(call("export")).rejects.toThrow();
    expect(events[0]?.action).toBe("attachments.export.refused.internal_error");
  });

  it("keeps an attachment only as long as the identity of its run", async () => {
    const { gateway, duringDownload, quarantine } = await setup(sample);
    const download = (runId: string, expiresAt: string) =>
      gateway.callTool({ ...principal(runId), expiresAt }, "attachments", {
        action: "download", grant_id: "mailbox-1", message_ref: "message-1", attachment_ref: "attachment-1",
      });
    const soon = new Date(Date.now() + 60_000).toISOString();
    await expect(download("run-2", soon)).resolves.toMatchObject({ attachment: { expires_at: soon } });
    // The run ends while the mail server is still sending the file.
    duringDownload.run = () => quarantine.cleanupRun("run-3");
    await expect(download("run-3", soon)).rejects.toThrow("the run has ended");
  });

  it("frees the space of an attachment that the agent discards, and only that", async () => {
    const { call, events, root } = await setup(sample, { maxRunBytes: 2 * sample.content.length });
    await call("download", "mailbox-2");
    await expect(call("download", "mailbox-2")).rejects.toThrow();
    events.length = 0;
    await expect(call("discard")).resolves.toEqual({ action: "discard", grant_id: "mailbox-1", discarded: true });
    await expect(call("discard")).resolves.toMatchObject({ discarded: false });
    await expect(call("discard", "mailbox-2", "run-2")).resolves.toMatchObject({ discarded: false });
    expect(events.map((event) => event.action)).toEqual(["attachments.discard"]);
    expect(await readdir(join(root, "run-1"))).toHaveLength(1);
    await expect(call("export")).rejects.toThrow("attachment export was refused");
    await call("download");
    await expect(call("export")).resolves.toMatchObject({ action: "export" });
  });

  it("keeps an attachment when its discard cannot be recorded", async () => {
    let failing = false;
    const { call } = await setup(sample, {
      audit: () => {
        if (failing) throw new Error("audit unavailable");
      },
    });
    failing = true;
    await expect(call("discard")).rejects.toThrow("audit unavailable");
    failing = false;
    await expect(call("discard")).resolves.toMatchObject({ discarded: true });
  });

  it("does not start a scan for a run that ended during the check", async () => {
    const during = { run: async () => {} };
    const checker: AttachmentChecker = {
      check: async (input) => {
        await during.run();
        return checkExportableAttachment(input);
      },
    };
    const { call, events, quarantine, scanContent } = await setup(sample, { checker });
    during.run = () => quarantine.cleanupRun("run-1");
    await expect(call("export")).rejects.toThrow("attachment export was refused");
    expect(events.map((event) => event.action)).toEqual(["attachments.export.refused.unavailable"]);
    expect(scanContent).not.toHaveBeenCalled();
  });

  it("records an export that names no attachment", async () => {
    const { events, gateway } = await setup(sample);
    await expect(gateway.callTool(principal(), "attachments", { action: "export", grant_id: "mailbox-1" })).rejects.toThrow();
    expect(events.map((event) => event.action)).toEqual(["attachments.export.refused.unavailable"]);
  });

  it("does not offer export when no listed mailbox is there", async () => {
    expect((await setup(sample)).gateway.attachmentExportEnabled).toBe(true);
    expect((await setup(sample, { policy: { grantIds: ["mailbox-l"] } })).gateway.attachmentExportEnabled).toBe(false);
  });

  it("follows the operator when a listed mailbox is closed to agents and opened again", async () => {
    const { call, gateway, provider } = await setup(sample);
    gateway.close("mailbox-1");
    expect(gateway.attachmentExportEnabled).toBe(false);
    await expect(call("export")).rejects.toThrow("mailbox grant was not found");
    gateway.open(provider("mailbox-1"));
    expect(gateway.attachmentExportEnabled).toBe(true);
    // What was downloaded before is gone, so the agent has to ask the mailbox again.
    await expect(call("export")).rejects.toThrow("attachment export was refused");
    await call("download");
    await expect(call("export")).resolves.toMatchObject({ action: "export" });
    // Listed, but closed when the service started.
    const later = await setup(sample, { policy: { grantIds: ["mailbox-3"] } });
    expect(later.gateway.attachmentExportEnabled).toBe(false);
    later.gateway.open(provider("mailbox-3"));
    await later.call("download", "mailbox-3");
    await expect(later.call("export", "mailbox-3")).resolves.toMatchObject({ action: "export" });
  });

  it("keeps the files of other mailboxes when one is closed, and drops a download that was under way", async () => {
    const { call, duringDownload, gateway, provider, quarantine } = await setup(sample, { policy: { grantIds: ["mailbox-1", "mailbox-2"] } });
    await call("download", "mailbox-2");
    const { path } = quarantine.resolveForGrant("run-1", "mailbox-1", "attachment-1");
    gateway.close("mailbox-1");
    await vi.waitFor(() => expect(existsSync(path)).toBe(false));
    await expect(call("export", "mailbox-2")).resolves.toMatchObject({ action: "export" });

    gateway.open(provider("mailbox-1"));
    // Closed and opened again while the mail server is still sending the file.
    duringDownload.run = async () => {
      gateway.close("mailbox-1");
      gateway.open(provider("mailbox-1"));
    };
    await expect(call("download")).rejects.toThrow("mailbox grant was not found");
    expect(() => quarantine.resolveForGrant("run-1", "mailbox-1", "attachment-1")).toThrow("not found");
  });

  it("leaves fresh files alone when a download from before the closing ends late", async () => {
    const { call, downloadScanner, gateway, provider } = await setup(sample);
    downloadScanner.scan.mockClear();
    let finish = () => {};
    const late = new Promise<{ clean: boolean }>((done) => { finish = () => done({ clean: true }); });
    downloadScanner.scan.mockImplementationOnce(() => late);
    const old = call("download");
    await vi.waitFor(() => expect(downloadScanner.scan).toHaveBeenCalled());
    gateway.close("mailbox-1");
    gateway.open(provider("mailbox-1"));
    // The same attachment in the same run, and in another one.
    await call("download");
    await call("download", "mailbox-1", "run-2");
    finish();
    await expect(old).rejects.toThrow("mailbox grant was not found");
    await expect(call("export")).resolves.toMatchObject({ action: "export" });
    await expect(call("export", "mailbox-1", "run-2")).resolves.toMatchObject({ action: "export" });
  });

  it.each([["closed", false], ["closed and opened again", true]])("returns nothing when the mailbox is %s during the scan", async (_name, reopened) => {
    const { call, events, gateway, provider, scanContent } = await setup(sample);
    let scanned: Buffer | undefined;
    scanContent.mockImplementation(async (content) => {
      scanned = content;
      gateway.close("mailbox-1");
      if (reopened) gateway.open(provider("mailbox-1"));
      return { clean: true };
    });
    await expect(call("export")).rejects.toThrow("attachment export was refused");
    expect(events.map((event) => event.action)).toEqual(["attachments.export.refused.unavailable"]);
    expect(scanned?.every((byte) => byte === 0)).toBe(true);
  });

  it("refuses another run, an ended run, and an expired attachment", async () => {
    const other = await setup(sample);
    await expect(other.call("export", "mailbox-1", "run-2")).rejects.toThrow("attachment export was refused");
    expect(other.events[0]).toMatchObject({ action: "attachments.export.refused.unavailable", runId: "run-2" });

    const ended = await setup(sample);
    ended.scanContent.mockImplementation(async () => {
      await ended.quarantine.cleanupRun("run-1");
      return { clean: true };
    });
    await expect(ended.call("export")).rejects.toThrow("attachment export was refused");
    expect(ended.events[0]?.action).toBe("attachments.export.refused.unavailable");

    let now = new Date("2026-07-11T10:00:00.000Z");
    const expired = await setup(sample, { now: () => now });
    now = new Date("2026-07-12T10:00:00.000Z");
    await expect(expired.call("export")).rejects.toThrow("attachment export was refused");
  });
});

describe("Attachment export type checks", () => {
  it.each<[string, Fixture, string]>([
    ["executable", { filename: "a.exe", contentType: "application/x-msdownload", content: Buffer.from("MZ") }, "type_not_allowed"],
    ["script", { filename: "a.sh", contentType: "text/x-shellscript", content: Buffer.from("#!/bin/sh\n") }, "type_not_allowed"],
    ["archive", { filename: "a.zip", contentType: "application/zip", content: emptyZip }, "type_not_allowed"],
    ["PDF", { filename: "a.pdf", contentType: "application/pdf", content: Buffer.from("%PDF-1.7\n%%EOF\n") }, "type_not_allowed"],
    ["Word document", { filename: "a.docx", contentType: "application/octet-stream", content: emptyZip }, "type_not_allowed"],
    ["double extension", { ...asPng(png), filename: "a.png.exe" }, "type_not_allowed"],
    ["mismatched MIME type", { ...asPng(png), contentType: "image/jpeg" }, "type_mismatch"],
    ["generic MIME type", { ...asPng(png), contentType: "application/octet-stream" }, "type_mismatch"],
    ["executable named png", asPng(Buffer.from("MZ\x90\x00")), "invalid_content"],
    ["png named jpeg", asJpeg(png), "invalid_content"],
    ["png with a trailing archive", asPng(Buffer.concat([png, emptyZip])), "invalid_content"],
    ["png with one trailing byte", asPng(Buffer.concat([png, Buffer.from([0])])), "invalid_content"],
    ["truncated png", asPng(png.subarray(0, -6)), "invalid_content"],
    ["png with an unknown chunk", asPng(pngWith("prVt", "x")), "invalid_content"],
    ["png with split pixel data", asPng(pngOf(pngHeader(1, 1), PIXELS, pngChunk("tEXt", Buffer.from("a\0b")), PIXELS, END)), "invalid_content"],
    ["png with an impossible colour type", asPng(pngOf(pngHeader(1, 1, "0801000000"), PIXELS, END)), "invalid_content"],
    ["png with no width", asPng(pngOf(pngHeader(0, 1), PIXELS, END)), "invalid_content"],
    ["png with an oversized side", asPng(pngOf(pngHeader(40_000, 1), PIXELS, END)), "invalid_content"],
    ["png with too many pixels", asPng(pngOf(pngHeader(20_000, 20_000), PIXELS, END)), "invalid_content"],
    ["png containing a PDF", asPng(pngWith("tEXt", "a\0%PDF-1.7")), "invalid_content"],
    ["png containing an archive", asPng(pngWith("tEXt", `a\0${emptyZip.toString("latin1")}`)), "invalid_content"],
    ["png containing a PDF with a loose header", asPng(pngWith("tEXt", "a\0%pdf 1.7")), "invalid_content"],
    ["png containing a PDF without a header", asPng(pngWith("tEXt", "a\0trailer <<>> startxref 9")), "invalid_content"],
    ["png containing PostScript", asPng(pngWith("tEXt", "a\0%!PS-Adobe-3.0")), "invalid_content"],
    ["png with an archive far from its end", asPng(pngOf(pngHeader(1, 1), pngChunk("tEXt", Buffer.concat([Buffer.from("a\0"), emptyZip])), pngChunk("tEXt", Buffer.concat([Buffer.from("a\0"), Buffer.alloc(70_000, 0x20)])), PIXELS, END)), "invalid_content"],
    ["png that is also a tar archive", asPng(pngWith("tEXt", `a\0${" ".repeat(257 - 43)}ustar`)), "invalid_content"],
    ["png containing a disk image", asPng(pngWith("tEXt", "a\0conectix")), "invalid_content"],
    ["png that is also a CD image", asPng(pngWith("tEXt", `a\0${" ".repeat(32_769 - 43)}CD001`)), "invalid_content"],
    ["png containing a 7z archive", asPng(pngWith("tEXt", "a\x007z\xbc\xaf\x27\x1c")), "invalid_content"],
    ["png with a wrong checksum", asPng(Buffer.concat([png.subarray(0, -1), Buffer.from([png.at(-1)! ^ 1])])), "invalid_content"],
    ["png containing an SVG", asPng(pngWith("tEXt", "a\0<svg onload=x>")), "invalid_content"],
    ["png with many compressed texts", asPng(pngOf(pngHeader(1, 1), ...Array.from({ length: 40 }, () => pngChunk("zTXt", Buffer.from("a\0\0x"))), PIXELS, END)), "invalid_content"],
    ["png that needs too much memory", asPng(pngOf(pngHeader(10_000, 9_000, "1006000000"), PIXELS, END)), "invalid_content"],
    ["jpeg with too much work in its scans", asJpeg(jpegOf(frame(10_000, 10_000, 0xc2), ...Array.from({ length: 60 }, () => SCAN))), "invalid_content"],
    ["png containing a RAR archive", asPng(pngWith("tEXt", "a\0Rar!\x1a\x07\x01\x00")), "invalid_content"],
    ["png containing a script", asPng(pngWith("tEXt", "a\0<ScRiPt>x</script>")), "invalid_content"],
    ["jpeg with a trailing archive", asJpeg(Buffer.concat([jpeg, emptyZip])), "invalid_content"],
    ["jpeg with a second image", asJpeg(Buffer.concat([jpeg, jpeg])), "invalid_content"],
    ["truncated jpeg", asJpeg(jpeg.subarray(0, -2)), "invalid_content"],
    ["jpeg containing a PDF", asJpeg(jpegOf(segment(0xfe, "%PDF-1.7"), frame(1, 1), SCAN)), "invalid_content"],
    ["jpeg containing PHP", asJpeg(jpegOf(segment(0xfe, "<?php x"), frame(1, 1), SCAN)), "invalid_content"],
    ["jpeg with no height", asJpeg(jpegOf(frame(1, 0), SCAN)), "invalid_content"],
    ["jpeg with no scan", asJpeg(jpegOf(frame(1, 1))), "invalid_content"],
    ["jpeg with too many pixels", asJpeg(jpegOf(frame(20_000, 20_000), SCAN)), "invalid_content"],
    ["jpeg with two frames", asJpeg(jpegOf(frame(1, 1), frame(1, 1), SCAN)), "invalid_content"],
    ["jpeg with a scan before its frame", asJpeg(jpegOf(SCAN, frame(1, 1))), "invalid_content"],
    ["jpeg with a lossless frame", asJpeg(jpegOf(frame(1, 1, 0xc3), SCAN)), "invalid_content"],
    ["jpeg with a frame of the wrong length", asJpeg(jpegOf(segment(0xc0, Buffer.from("0800010001030111000000", "hex")), SCAN)), "invalid_content"],
    ["jpeg with an excessive number of scans", asJpeg(jpegOf(frame(1, 1, 0xc2), ...Array.from({ length: 1000 }, () => SCAN))), "invalid_content"],
  ])("refuses %s", async (_name, fixture, reason) => {
    await expectRefused(fixture, reason);
  });

  it("accepts pictures with the parts that encoders write", async () => {
    const table = segment(0xdb, Buffer.concat([Buffer.from([0]), Buffer.alloc(64, 1)]));
    const huffman = segment(0xc4, Buffer.concat([Buffer.from([0]), Buffer.alloc(16), Buffer.from([0])]));
    // Stuffed bytes, every restart marker, and fill before the next marker.
    const pixels = Buffer.concat([Buffer.from("12ff0034", "hex"), ...Array.from({ length: 8 }, (_, index) => Buffer.from([0xff, 0xd0 + index, 0x56])), Buffer.from("ffff", "hex")]);
    const scan = segment(0xda, Buffer.from("0101003f00", "hex"));
    const interval = segment(0xdd, Buffer.from([0, 8]));
    const header = segment(0xe0, "JFIF\0\x01\x01\0\0\x01\0\x01\0\0");
    const palette = pngOf(
      pngHeader(1, 1, "0803000000"), pngChunk("gAMA", Buffer.from([0, 0, 0xb1, 0x8f])), pngChunk("pHYs", Buffer.alloc(9, 1)),
      pngChunk("PLTE", Buffer.from([1, 2, 3])), pngChunk("tRNS", Buffer.from([0])), PIXELS, END,
    );
    for (const fixture of [
      asJpeg(jpegOf(header, table, frame(16, 16), huffman, interval, scan, pixels)),
      asJpeg(jpegOf(header, table, frame(16, 16, 0xc2), huffman, scan, pixels, huffman, scan, pixels)),
      asPng(palette),
    ]) {
      const { call } = await setup(fixture);
      await expect(call("export")).resolves.toMatchObject({ action: "export" });
    }
  });

  it("accepts images with ordinary metadata", async () => {
    for (const fixture of [
      asPng(pngWith("tEXt", "Comment\0Synthetic")),
      asPng(pngOf(pngHeader(8_160, 6_144, "0802000000"), PIXELS, END)),
      asJpeg(jpegOf(frame(12_000, 9_000, 0xc2), ...Array.from({ length: 12 }, () => SCAN))),
      asJpeg(jpegOf(segment(0xe1, "Exif\0\0x"), segment(0xfe, "Synthetic"), frame(4000, 3000, 0xc2), SCAN, SCAN)),
    ]) {
      const { call } = await setup(fixture);
      await expect(call("export")).resolves.toMatchObject({ action: "export" });
    }
  });

  // Short marks occur by chance in compressed pixels, in about one of a hundred pictures of 5 MB.
  it.each([["png", pngOfPixels], ["jpeg", jpegOfPixels]] as const)("accepts large %s pictures whatever their pixels happen to spell", async (_name, build) => {
    const chance = ["%PDF", "%pDf", "%PDF-1", "%!PS", "PK\x05\x06", "<svg ", "<SVG>", "<html", "<?php", "<bOdy>"];
    for (let seed = 1; seed <= 24; seed += 1) {
      const pixels = noise(5_000_000, seed);
      // Each picture has one of them for certain, somewhere in its pixels, and one has them all.
      const marks = seed === 24 ? chance : [chance[seed % chance.length]!];
      const { call } = await setup(build(withMarks(pixels, marks)), { policy: { grantIds: ["mailbox-1"], maxBytes: MAX_ATTACHMENT_EXPORT_BYTES } });
      await expect(call("export"), JSON.stringify(marks)).resolves.toMatchObject({ action: "export" });
    }
  }, 60_000);

  it.each<[string, Buffer | string]>([
    ["a PDF", "%PDF-1.7\n"],
    ["a PDF with a loose header", "%pdf 1.4"],
    ["a PDF without a header", "startxref"],
    ["PostScript", "%!PS-Adobe-3.0"],
    ["a ZIP archive", zip],
    ["a ZIP archive with a damaged file header", zip.subarray(4)],
    ["a RAR archive", "Rar!\x1a\x07\x01\x00"],
    ["a 7z archive", "7z\xbc\xaf\x27\x1c"],
    ["a script", "<script>/*"],
    ["PHP", "<?php /*"],
    ["HTML", "<html><p>text"],
    ["an SVG", "<svg onload=x>"],
    ["a frame", "<iframe src=x>"],
  ])("still refuses pictures with %s among their pixels", async (_name, mark) => {
    await expectRefused(pngOfPixels(withMarks(noise(100_000, 1), [mark])), "invalid_content");
    await expectRefused(jpegOfPixels(withMarks(noise(100_000, 1), [mark])), "invalid_content");
  });

  it("refuses short marks at the start of a file, and between the scans of a jpeg", async () => {
    // Some PDF readers accept a start at byte 1,024 at the latest.
    for (const position of [600, 1_022, 1_024]) {
      const early = pngOf(pngHeader(2_000, 1_500), pngChunk("IDAT", noise(100_000, 1)), END);
      // Zeros around the mark, and a new checksum.
      early.write("\0%PDF\0", position - 1, "latin1");
      early.writeUInt32BE(crc32(early.subarray(37, 41 + 100_000)), 41 + 100_000);
      await expectRefused(asPng(early), "invalid_content");
    }
    // The mark begins before the pixels and ends in them.
    const comment = segment(0xfe, Buffer.alloc(2_000));
    const scan = Buffer.concat([segment(0xda, Buffer.from("0101003f%P", "latin1")), Buffer.from("DF"), Buffer.alloc(100)]);
    await expectRefused(asJpeg(jpegOf(comment, frame(1, 1), scan)), "invalid_content");
    await expectRefused(asJpeg(jpegOf(frame(1, 1, 0xc2), SCAN, segment(0xfe, "%PDF"), SCAN)), "invalid_content");
    await expectRefused(asJpeg(jpegOf(frame(1, 1), SCAN, segment(0xfe, "x<svg "))), "invalid_content");
  });

  it.each([EXCEL, "application/csv", "application/x-csv", "text/x-csv", "text/comma-separated-values", "text/x-comma-separated-values"])(
    "accepts a CSV that is declared as %s, and returns it as text/csv",
    async (contentType) => {
      const { call } = await setup({ ...sample, contentType });
      await expect(call("export")).resolves.toMatchObject({ attachment: { content_type: "text/csv" } });
    },
  );

  it.each<[string, Buffer | string]>([
    ["an old Excel file", xls],
    ["a new Excel file", zip],
    ["an Excel file in XML", '<?xml version="1.0"?>\n<?mso-application progid="Excel.Sheet"?>\n<Workbook/>\n'],
    ["a web page with a table", "<table><tr><td>a,b</td></tr></table>\n"],
    ["a spreadsheet link file", 'ID;P\nC;K"x"\n'],
  ])("refuses %s, by its content and by its name", async (_name, content) => {
    await expectRefused({ ...asCsv(content), contentType: EXCEL }, "invalid_content");
    for (const filename of ["a.xls", "a.xlsx", "a.xlsm"]) {
      await expectRefused({ filename, contentType: EXCEL, content: Buffer.from(content) }, "type_not_allowed");
    }
  });

  it("does not accept the Excel label for a picture, or a general label for a CSV", async () => {
    await expectRefused({ ...asPng(png), contentType: EXCEL }, "type_mismatch");
    await expectRefused({ ...sample, contentType: "application/octet-stream" }, "type_mismatch");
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
    ["a PDF", "%PDF-1.7,x\na,b\n"],
    ["a PDF behind other data", "a,b\nc,%PDF-1.7\n"],
    ["PostScript", "%!PS,x\na,b\n"],
    ["a spreadsheet link file", 'ID;P\nC;K"x"\n'],
    ["UTF-16", Buffer.from("\ufeffa,b\n", "utf16le")],
    ["text with hidden direction changes", "a,b\nc,\u202egnp.exe\n"],
    ["a C1 control character", "a,b\n\u009b,c\n"],
  ])("refuses CSV that is %s", async (_name, content) => {
    await expectRefused(asCsv(content), "invalid_content");
  });

  it("flags a formula behind a no-break space", async () => {
    const { call } = await setup(asCsv("name,value\nx,\u00a0=1+1\n"));
    await expect(call("export")).resolves.toMatchObject({ attachment: { spreadsheet_formula_risk: true } });
  });

  it.each([
    ["a pipe delimiter", "a,b\nc|=1+1,d\n"],
    ["a separator line", "sep=;\na;b\n"],
    ["UTF-7", "a,b\nc,+AD0-1+1\n"],
    ["UTF-7 inside a cell", "a,b\nc,x+ACwAPQ-40+-2\n"],
    ["mixed invisible characters", "a,b\nc,\u200b \u2060 =1+1\n"],
    ["a line break inside a cell", 'a,b\nc,"-1\n*42"\n'],
    ["a sign and a quoted text", 'a,b\nc,"-""x""&A1"\n'],
    ["a decimal comma", "a;b\n-1,5*A1;x\n"],
    ["a decimal comma and a tab", "a\tb\n+0,1*(A1)\tx\n"],
    ["a decimal comma in a comma table", "a,b\n-,5*A1\n"],
    ["two decimal commas", "a;b\n-1,5*2,5e1 * A1;x\n"],
    ["a decimal comma and a name that starts with E", "a;b\n-1,5*EXP(0)*A1;x\n"],
    ["a decimal comma and a lower-case e", "a;b\n-1,5*excel;x\n"],
    ["a decimal comma after quoted dashes", 'a,b\n"--",5*A1\n'],
    ["a decimal comma after a quoted number", 'a,b\n"-1",5*A1\n'],
    ["a line break and a number inside a cell", 'a,b\nc,"\n-1\n*A1"\n'],
    ["a full-width equals sign", "a,b\nc,\uff1d1+1\n"],
    ["a full-width at sign", "a,b\nc,\uff20SUM(1)\n"],
    ["a full-width plus sign", "a,b\nc,\uff0bA1\n"],
    ["a full-width minus sign", "a,b\nc,\uff0dA1\n"],
    ["a zero-width character", "a,b\nc,\u200b=1+1\n"],
    ["a line separator", "a,b\nc,\u2028=1+1\n"],
    ["a byte order mark", "\ufeff=1+1,b\n"],
    ["a number and a tab", "a,b\nc,-1\t*A1\n"],
    ["a sign and a tab", "a,b\nc,-\tA1\n"],
    ["a number and a tab in a semicolon table", "a;b\nc;-1,5\t*EXP(A1)\n"],
  ])("flags a formula behind %s", async (_name, content) => {
    const { call } = await setup(asCsv(content));
    await expect(call("export")).resolves.toMatchObject({ attachment: { spreadsheet_formula_risk: true } });
  });

  it("checks a hostile CSV of the largest size quickly", async () => {
    const room = MAX_ATTACHMENT_EXPORT_BYTES - 100;
    const cell = (filler: string) => `a,b\nc,"${filler.repeat(Math.floor(room / Buffer.byteLength(filler)))}"\n`;
    const contents = new Map([" ", "\u00a0", "\u200b ", "+", "-1 ", "+AA", '""', "|"].map((filler) => [filler, cell(filler)]));
    for (const row of ["-1,-1\n", '"-1","-2"\n', "a;b\n", "-1.5e3\t-\n"]) contents.set(row, row.repeat(Math.floor(room / row.length)));
    for (const [filler, content] of contents) {
      const fixture = asCsv(content);
      const { call } = await setup(fixture, {
        policy: { grantIds: ["mailbox-1"], maxBytes: MAX_ATTACHMENT_EXPORT_BYTES },
      });
      const started = performance.now();
      await expect(call("export"), JSON.stringify(filler)).resolves.toHaveProperty("attachment");
      expect(performance.now() - started, JSON.stringify(filler)).toBeLessThan(5_000);
    }
  }, 70_000);

  it.each([
    ["blank lines at the end", "a,b\nc,d\n\n\r\n"],
    ["tabs", "a\tb\nc\td\n"],
    ["negative numbers and dashes", "a,b\n-1.5,-\n+2%,-3\n-4,-5\n"],
    ["quoted negative numbers", 'a,b\n"-1,000.50","-"\n"+2%","-3"\n'],
    ["decimal commas", "a;b\n-1,5;2\n-2,25;-3,5\n"],
    ["numbers and text after a negative number", "a,b,c\n-1,2024-01-02,Pen\n-2,5 pens,x-y\n-3,-4,12:30\n"],
    ["quoted text after a quoted negative number", 'a,b\n"-1","02-Jan-2024"\n"-","x*y"\n'],
    ["quoted dashes", 'a,b\n"x","--"\n"---","-"\n'],
    ["dashes and exponents", "a,b\n--,-1e-5\n---,+2.5E+3\n"],
  ])("accepts an ordinary table with %s", async (_name, content) => {
    const { call } = await setup(asCsv(content));
    await expect(call("export")).resolves.toMatchObject({ attachment: { spreadsheet_formula_risk: false } });
  });

  it("accepts an ordinary table whose first column is ID", async () => {
    const { call } = await setup(asCsv("ID;Product\n1;Pen\n"));
    await expect(call("export")).resolves.toMatchObject({ attachment: { spreadsheet_formula_risk: false } });
  });

  it("flags spreadsheet formulas without changing the data", async () => {
    const risky = await setup(asCsv('name,value\nx,"=1+1"\n'));
    const result = await risky.call("export");
    expect(result).toMatchObject({ attachment: { spreadsheet_formula_risk: true } });
    expect(Buffer.from(result.content_base64 as string, "base64").toString()).toBe('name,value\nx,"=1+1"\n');
    const plain = await setup(asCsv("name,value\nx,-1.5\n"));
    await expect(plain.call("export")).resolves.toMatchObject({ attachment: { spreadsheet_formula_risk: false } });
  });
});

describe("Content checks in a process of their own", () => {
  it("gives the same answers through the gateway, and keeps the bytes", async () => {
    const checker = new ProcessAttachmentChecker();
    const { call } = await setup(sample, { checker });
    const result = await call("export");
    expect(Buffer.from(result.content_base64 as string, "base64").equals(sample.content)).toBe(true);
    expect(result).toMatchObject({ attachment: { content_type: "text/csv", spreadsheet_formula_risk: false } });
    await expectRefused(asPng(Buffer.from("MZ\x90\x00")), "invalid_content", { checker });
    await expectRefused({ ...asPng(png), contentType: "image/jpeg" }, "type_mismatch", { checker });
  }, 20_000);

  it.each(["hang", "exit", "exhaust"])("refuses a file when its process does not answer: %s", async (behaviour) => {
    const timeoutMs = behaviour === "hang" ? 1_500 : 15_000;
    const started = performance.now();
    const checker = new ProcessAttachmentChecker({ timeoutMs, processUrl: new URL("./misbehaving-check-process.mjs", import.meta.url) });
    let turns = 0;
    const clock = setInterval(() => { turns += 1; }, 20);
    try {
      await expectRefused(asCsv(`${behaviour},b\n1,2\n`), "check_failed", { checker });
    } finally {
      clearInterval(clock);
    }
    // The gateway went on working meanwhile.
    if (behaviour === "hang") expect(turns).toBeGreaterThan(20);
    // The others ended by themselves, one of them at its memory limit.
    else expect(performance.now() - started).toBeLessThan(timeoutMs);
  }, 20_000);

  it.each([["hangs", "setInterval(() => {}, 1_000);\n"], ["ends", "process.exit(1);\n"]])("says that the host is busy when the process %s before it is ready", async (_name, source) => {
    const root = await mkdtemp(join(tmpdir(), "slow-check-"));
    roots.push(root);
    const slow = join(root, "slow.mjs");
    await writeFile(slow, source);
    const checker = new ProcessAttachmentChecker({ startTimeoutMs: source.includes("exit") ? 10_000 : 300, processUrl: pathToFileURL(slow) });
    await expectRefused(sample, "busy", { checker });
  }, 20_000);

  it("reports synchronous fork throws and async spawn errors as busy without crashing on late errors", async () => {
    const syncThrow = new ProcessAttachmentChecker({
      forkProcess: (() => {
        throw new Error("EMFILE");
      }) as unknown as typeof fork,
    });
    await expectRefused(sample, "busy", { checker: syncThrow });

    let fakeChild: EventEmitter | undefined;
    const asyncFail = new ProcessAttachmentChecker({
      forkProcess: (() => {
        const child = Object.assign(new EventEmitter(), {
          pid: undefined,
          exitCode: null,
          signalCode: null,
          kill: vi.fn(),
          send: vi.fn(),
        });
        fakeChild = child;
        queueMicrotask(() => {
          child.emit("error", new Error("ENOENT"));
          // A second late error must not become an uncaught EventEmitter error.
          child.emit("error", new Error("EPIPE"));
        });
        return child as unknown as ChildProcess;
      }) as unknown as typeof fork,
    });
    await expectRefused(sample, "busy", { checker: asyncFail });
    expect(fakeChild?.listenerCount("error")).toBeGreaterThan(0);

    // An active child that errors and refuses to exit must not hang teardown or leak the export slot.
    const kill = vi.fn(() => false);
    const stuckChild = new ProcessAttachmentChecker({
      killTimeoutMs: 50,
      forkProcess: (() => {
        const child = Object.assign(new EventEmitter(), {
          pid: 99_999,
          exitCode: null,
          signalCode: null,
          kill,
          send: vi.fn(),
        });
        queueMicrotask(() => {
          child.emit("error", new Error("EPIPE"));
        });
        return child as unknown as ChildProcess;
      }) as unknown as typeof fork,
    });
    const started = performance.now();
    await expectRefused(sample, "busy", { checker: stuckChild });
    expect(kill).toHaveBeenCalledWith("SIGKILL");
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("skips quarantine and scanning when the identity expires during a download", async () => {
    const root = await mkdtemp(join(tmpdir(), "download-expired-"));
    roots.push(root);
    let current = Date.parse("2026-07-11T10:00:00.000Z");
    const authority = new AgentIdentityAuthority({ signingKey: Buffer.alloc(32, 9), now: () => new Date(current) });
    const { publicKey } = generateKeyPairSync("ed25519");
    authority.issue({ runId: "run-1", nodeId: "node-1", publicKey, lifetimeMs: 60_000 });
    const principal = { tokenId: "tok-1", runId: "run-1", nodeId: "node-1", expiresAt: "2026-07-11T10:01:00.000Z" };
    const hasEnded = () => authority.hasEnded(principal);

    const scan = vi.fn(async () => ({ clean: true }));
    const downloadedBuffer = Buffer.from("synthetic-secret-payload");
    const quarantine = new AttachmentQuarantine({ root, now: () => new Date(current), scanner: { scan } });
    const gateway = new HostMailGateway({
      providers: [{
        grant: { grantId: "mailbox-1", label: "Synthetic", provider: "fake" },
        listFolders: async () => [],
        search: async () => [],
        read: async () => { throw new Error("not used"); },
        downloadAttachment: async () => {
          // Identity expires while waiting on the mail server.
          current = Date.parse("2026-07-11T10:01:01.000Z");
          return { filename: "table.csv", contentType: "text/csv", content: downloadedBuffer };
        },
      }],
      audit: () => undefined,
      now: () => new Date(current),
      quarantine,
    });
    await expect(
      gateway.callTool(principal, "attachments", {
        action: "download", grant_id: "mailbox-1", message_ref: "m1", attachment_ref: "a1",
      }, hasEnded),
    ).rejects.toThrow("the run has ended");
    expect(scan).not.toHaveBeenCalled();
    expect(downloadedBuffer.every((byte) => byte === 0)).toBe(true);
    expect(await readdir(root)).toEqual([]);

    // Identity expiring during ClamAV scanning also drops the file before keeping it.
    current = Date.parse("2026-07-11T10:00:00.000Z");
    const scanExpire = vi.fn(async () => {
      current = Date.parse("2026-07-11T10:01:01.000Z");
      return { clean: true };
    });
    const quarantine2 = new AttachmentQuarantine({ root, now: () => new Date(current), scanner: { scan: scanExpire } });
    const gateway2 = new HostMailGateway({
      providers: [{
        grant: { grantId: "mailbox-1", label: "Synthetic", provider: "fake" },
        listFolders: async () => [],
        search: async () => [],
        read: async () => { throw new Error("not used"); },
        downloadAttachment: async () => ({ filename: "table.csv", contentType: "text/csv", content: Buffer.from("synthetic-2") }),
      }],
      audit: () => undefined,
      now: () => new Date(current),
      quarantine: quarantine2,
    });
    await expect(
      gateway2.callTool(principal, "attachments", {
        action: "download", grant_id: "mailbox-1", message_ref: "m1", attachment_ref: "a2",
      }, hasEnded),
    ).rejects.toThrow("the run has ended");
    expect(scanExpire).toHaveBeenCalledTimes(1);
    expect(() => quarantine2.resolve("run-1", "a2", "mailbox-1")).toThrow("not found");
    expect(await readdir(join(root, "run-1"))).toEqual([]);
  });
});
