import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { MailCircuitBreaker } from "./circuit-breaker.js";
import type { GatewayAuditEvent } from "./gateway.js";
import { readOperatorConfig } from "./operator-config.js";
import type { MailboxProvider } from "./provider.js";
import { AttachmentQuarantine } from "./quarantine.js";
import { createServiceGateway } from "./service-gateway.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

function fakeProvider(grantId: string, csv: Buffer): MailboxProvider {
  return {
    grant: { grantId, label: `Synthetic ${grantId}`, provider: "fake" },
    listFolders: async () => [],
    search: async () => [],
    read: async () => { throw new Error("not used"); },
    downloadAttachment: async () => ({
      filename: "report.csv",
      contentType: "text/csv",
      content: Buffer.from(csv),
    }),
  };
}

describe("service gateway wiring", () => {
  it("passes the operator export policy and content scanner into HostMailGateway", async () => {
    const base = await mkdtemp(join(tmpdir(), "mail-service-gateway-"));
    temporaryDirectories.push(base);
    const policyDir = join(base, "policy");
    const quarantineRoot = join(base, "quarantine");
    const operatorPath = join(policyDir, "operator.json");
    const exportPath = join(policyDir, "attachment-export.json");
    await mkdir(policyDir, { mode: 0o750 });
    await chmod(policyDir, 0o750);
    await writeFile(operatorPath, "{}", { mode: 0o640 });
    await chmod(operatorPath, 0o640);
    await writeFile(exportPath, JSON.stringify({ enabled: true, grant_ids: ["mailbox-1"], max_bytes: 1024 }), { mode: 0o640 });
    await chmod(exportPath, 0o640);

    const currentUid = process.getuid!();
    const operatorConfig = await readOperatorConfig(operatorPath, { ownerUid: currentUid });
    const csv = Buffer.from("name,value\nalpha,1\n", "utf8");
    const scannedContents: Buffer[] = [];
    const scanner = {
      scan: vi.fn(async () => ({ clean: true })),
      scanContent: vi.fn(async (content: Buffer) => {
        scannedContents.push(Buffer.from(content));
        return { clean: true };
      }),
    };
    const quarantine = new AttachmentQuarantine({ root: quarantineRoot, scanner });
    const events: GatewayAuditEvent[] = [];
    const gateway = createServiceGateway({
      providers: [fakeProvider("mailbox-1", csv), fakeProvider("mailbox-2", csv)],
      audit: {
        record: (event) => events.push(event),
        recordAll: (batch) => events.push(...batch),
      },
      circuitBreaker: new MailCircuitBreaker(),
      quarantine,
      scanner,
      attachmentInspector: { inspect: async () => ({ contentType: "text/csv", text: csv.toString("utf8") }) },
      operatorConfig,
    });
    const principal = {
      tokenId: "token-1",
      runId: "run-service-wiring",
      nodeId: "node-1",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };

    expect(gateway.attachmentExportEnabled).toBe(true);
    await gateway.callTool(principal, "attachments", {
      action: "download",
      grant_id: "mailbox-1",
      folder: "INBOX",
      message_ref: "msg-1",
      attachment_ref: "att-1",
    });
    const exported = await gateway.callTool(principal, "attachments", {
      action: "export",
      grant_id: "mailbox-1",
      attachment_ref: "att-1",
    });
    expect(exported.content_base64).toBe(csv.toString("base64"));
    expect(scanner.scanContent).toHaveBeenCalledTimes(1);
    expect(scannedContents).toEqual([csv]);

    // Grants outside the operator export policy stay refused without invoking the export scanner.
    await gateway.callTool(principal, "attachments", {
      action: "download",
      grant_id: "mailbox-2",
      folder: "INBOX",
      message_ref: "msg-2",
      attachment_ref: "att-2",
    });
    await expect(
      gateway.callTool(principal, "attachments", {
        action: "export",
        grant_id: "mailbox-2",
        attachment_ref: "att-2",
      }),
    ).rejects.toMatchObject({ reason: "not_enabled" });
    expect(events.some((event) => event.action === "attachments.export.refused.not_enabled")).toBe(true);
    expect(scanner.scanContent).toHaveBeenCalledTimes(1);

    // Without an export policy, export stays off by default.
    const defaultGateway = createServiceGateway({
      providers: [fakeProvider("mailbox-1", csv)],
      audit: { record: () => undefined, recordAll: () => undefined },
      circuitBreaker: new MailCircuitBreaker(),
      quarantine,
      scanner,
      attachmentInspector: { inspect: async () => ({ contentType: "text/csv", text: "" }) },
      operatorConfig: {},
    });
    expect(defaultGateway.attachmentExportEnabled).toBe(false);
    expect(events.some((event) => event.action === "attachments.export")).toBe(true);
  });
});
