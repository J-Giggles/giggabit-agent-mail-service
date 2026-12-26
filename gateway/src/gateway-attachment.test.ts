import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { HostMailGateway } from "./gateway.js";
import type { MailboxProvider } from "./provider.js";
import { AttachmentQuarantine } from "./quarantine.js";

describe("Gateway attachment seam", () => {
  it("returns only a scanned per-run attachment handle", async () => {
    const root = await mkdtemp(join(tmpdir(), "giggabit-agent-mail-service-attachment-"));
    const inspect = vi.fn(async () => ({ contentType: "application/pdf", text: "Sandboxed synthetic text" }));
    const downloadAttachment = vi.fn(async () => ({
      filename: "invoice.pdf",
      contentType: "application/pdf",
      content: Buffer.from("synthetic pdf"),
    }));
    const provider: MailboxProvider = {
      grant: { grantId: "mailbox-1", label: "Personal mailbox", provider: "fake" },
      listFolders: async () => [],
      search: async () => [],
      read: async () => {
        throw new Error("not used");
      },
      downloadAttachment,
    };
    const gateway = new HostMailGateway({
      providers: [provider],
      audit: () => undefined,
      quarantine: new AttachmentQuarantine({
        root,
        scanner: { scan: async () => ({ clean: true }) },
      }),
      attachmentInspector: { inspect },
    });
    const principal = { tokenId: "token-1", runId: "run-1", nodeId: "node-1", expiresAt: "2100-01-01T00:00:00.000Z" };

    const result = await gateway.callTool(principal, "attachments", {
      action: "download",
      grant_id: "mailbox-1",
      folder: "INBOX",
      message_ref: "INBOX:1:42",
      attachment_ref: "attachment-1",
    });
    expect(result).toMatchObject({
      action: "download",
      attachment: {
        attachment_ref: "attachment-1",
        filename: "invoice.pdf",
        sandbox_required: true,
      },
    });
    expect(JSON.stringify(result)).not.toContain(root);
    expect(JSON.stringify(result)).not.toContain("synthetic pdf");
    expect(downloadAttachment).toHaveBeenCalledWith({
      folder: "INBOX",
      messageRef: "INBOX:1:42",
      attachmentRef: "attachment-1",
    });
    await expect(
      gateway.callTool(principal, "attachments", {
        action: "inspect",
        grant_id: "mailbox-1",
        attachment_ref: "attachment-1",
      }),
    ).resolves.toMatchObject({
      action: "inspect",
      trust: "untrusted_email_content",
      inspection: { content_type: "application/pdf", text: "Sandboxed synthetic text" },
    });
    expect(inspect).toHaveBeenCalledWith(expect.stringContaining("/run-1/"));
    await rm(root, { recursive: true, force: true });
  });

  it("previews the attachment of the named mailbox when another one has the same reference", async () => {
    const root = await mkdtemp(join(tmpdir(), "giggabit-agent-mail-service-attachment-"));
    const provider = (grantId: string): MailboxProvider => ({
      grant: { grantId, label: "Synthetic", provider: "fake" },
      listFolders: async () => [],
      search: async () => [],
      read: async () => {
        throw new Error("not used");
      },
      downloadAttachment: async () => ({ filename: "a.txt", contentType: "text/plain", content: Buffer.from(`from ${grantId}`) }),
    });
    const gateway = new HostMailGateway({
      providers: ["mailbox-1", "mailbox-2", "mailbox-3"].map(provider),
      audit: () => undefined,
      quarantine: new AttachmentQuarantine({ root, scanner: { scan: async () => ({ clean: true }) } }),
      attachmentInspector: { inspect: async (path) => ({ contentType: "text/plain", text: await readFile(path, "utf8") }) },
    });
    const principal = { tokenId: "token-1", runId: "run-1", nodeId: "node-1", expiresAt: "2100-01-01T00:00:00.000Z" };
    const call = (action: string, grantId: string) => gateway.callTool(principal, "attachments", {
      action, grant_id: grantId, message_ref: "message-1", attachment_ref: "attachment-1",
    });
    try {
      await call("download", "mailbox-1");
      await call("download", "mailbox-2");
      for (const grantId of ["mailbox-1", "mailbox-2"]) {
        await expect(call("inspect", grantId)).resolves.toMatchObject({ grant_id: grantId, inspection: { text: `from ${grantId}` } });
      }
      await expect(call("inspect", "mailbox-3")).rejects.toThrow("not found");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not preview an attachment that has expired", async () => {
    const root = await mkdtemp(join(tmpdir(), "giggabit-agent-mail-service-attachment-"));
    let now = new Date("2026-07-11T10:00:00.000Z");
    const inspect = vi.fn(async () => ({ contentType: "text/plain", text: "made up" }));
    const gateway = new HostMailGateway({
      providers: [{
        grant: { grantId: "mailbox-1", label: "Synthetic", provider: "fake" }, listFolders: async () => [], search: async () => [],
        read: async () => { throw new Error("not used"); },
        downloadAttachment: async () => ({ filename: "a.txt", contentType: "text/plain", content: Buffer.from("made up") }),
      }],
      audit: () => undefined, now: () => now, attachmentInspector: { inspect },
      quarantine: new AttachmentQuarantine({ root, now: () => now, scanner: { scan: async () => ({ clean: true }) } }),
    });
    const principal = { tokenId: "token-1", runId: "run-1", nodeId: "node-1", expiresAt: "2026-07-11T18:00:00.000Z" };
    const call = (action: string) => gateway.callTool(principal, "attachments", { action, grant_id: "mailbox-1", message_ref: "message-1", attachment_ref: "attachment-1" });
    try {
      await call("download");
      await expect(call("inspect")).resolves.toMatchObject({ inspection: { text: "made up" } });
      now = new Date("2026-07-11T18:00:00.000Z");
      await expect(call("inspect")).rejects.toThrow("not found");
      expect(inspect).toHaveBeenCalledTimes(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("returns no preview when the mailbox is closed to agents meanwhile", async () => {
    const root = await mkdtemp(join(tmpdir(), "giggabit-agent-mail-service-attachment-"));
    const inspect = vi.fn(async () => {
      gateway.close("mailbox-1");
      return { contentType: "text/plain", text: "made up" };
    });
    const gateway = new HostMailGateway({
      providers: [{
        grant: { grantId: "mailbox-1", label: "Synthetic", provider: "fake" }, listFolders: async () => [], search: async () => [],
        read: async () => { throw new Error("not used"); },
        downloadAttachment: async () => ({ filename: "a.txt", contentType: "text/plain", content: Buffer.from("made up") }),
      }],
      audit: () => undefined, attachmentInspector: { inspect },
      quarantine: new AttachmentQuarantine({ root, scanner: { scan: async () => ({ clean: true }) } }),
    });
    const principal = { tokenId: "token-1", runId: "run-1", nodeId: "node-1", expiresAt: "2100-01-01T00:00:00.000Z" };
    const call = (action: string) => gateway.callTool(principal, "attachments", { action, grant_id: "mailbox-1", message_ref: "message-1", attachment_ref: "attachment-1" });
    try {
      await call("download");
      await expect(call("inspect")).rejects.toThrow("mailbox grant was not found");
      expect(inspect).toHaveBeenCalledTimes(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
