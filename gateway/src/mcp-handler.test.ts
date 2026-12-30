import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { AttachmentExportRefusal } from "./attachment-export.js";
import { HostMailGateway } from "./gateway.js";
import { AgentIdentityAuthority, signAgentRequest } from "./identity.js";
import { SendRefusal } from "./circuit-breaker.js";
import { GatewayMcpHandler, messageForAgents } from "./mcp-handler.js";
import { UnreadableMessageError } from "./message-parser.js";
import { FolderCreateRefusal } from "./provider.js";
import { packageVersion } from "./package-version.js";
import type { MailboxProvider } from "./provider.js";
import { AttachmentQuarantine, QuarantineRefusal, ScannerBusyError } from "./quarantine.js";

describe("Gateway Streamable HTTP MCP seam", () => {
  it("rejects an invalid proof and accepts MCP initialization from the bound tailnet node", async () => {
    const now = new Date("2026-07-11T10:00:00.000Z");
    const authority = new AgentIdentityAuthority({ signingKey: Buffer.alloc(32, 3), now: () => now });
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const token = authority.issue({
      runId: "run-42",
      nodeId: "node-production-host",
      publicKey,
      lifetimeMs: 60_000,
    });
    const provider: MailboxProvider = {
      grant: { grantId: "mailbox-1", label: "Personal mailbox", provider: "fake" },
      listFolders: async () => [],
      search: async () => [],
      read: async () => {
        throw new Error("not used");
      },
    };
    const handler = new GatewayMcpHandler({
      authority,
      gateway: new HostMailGateway({ providers: [provider], audit: () => undefined }),
      tailnet: { identify: async () => ({ nodeId: "node-production-host" }) },
    });
    const body = Buffer.from(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "fleet-test", version: "1.0.0" },
        },
      }),
    );
    const requestProof = {
      method: "POST",
      path: "/mcp",
      body,
      timestamp: now.toISOString(),
      nonce: "nonce-000000000001",
    };
    const headers = {
      authorization: `Agent ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "x-agent-timestamp": requestProof.timestamp,
      "x-agent-nonce": requestProof.nonce,
    };

    const rejected = await handler.handle(
      new Request("https://mail-host.tailnet.invalid/mcp", {
        method: "POST",
        headers: { ...headers, "x-agent-proof": "invalid" },
        body,
      }),
      "100.64.0.10",
    );
    expect(rejected.status).toBe(401);

    const accepted = await handler.handle(
      new Request("https://mail-host.tailnet.invalid/mcp", {
        method: "POST",
        headers: { ...headers, "x-agent-proof": signAgentRequest(privateKey, requestProof) },
        body,
      }),
      "100.64.0.10",
    );
    expect(accepted.status).toBe(200);
    await expect(accepted.json()).resolves.toMatchObject({
      result: { serverInfo: { name: "giggabit-agent-mail-service", version: packageVersion } },
    });
  });

  it("advertises the magic-link tool only when operator policy enables it", async () => {
    const now = new Date("2026-07-11T10:00:00.000Z");
    const provider: MailboxProvider = {
      grant: { grantId: "mailbox-1", label: "Test mailbox", provider: "fake" },
      listFolders: async () => [],
      search: async () => [],
      read: async () => {
        throw new Error("not used");
      },
    };
    const listTools = async (gateway: HostMailGateway, suffix: string) => {
      const authority = new AgentIdentityAuthority({ signingKey: Buffer.alloc(32, 4), now: () => now });
      const { privateKey, publicKey } = generateKeyPairSync("ed25519");
      const token = authority.issue({
        runId: `run-${suffix}`,
        nodeId: "node-production-host",
        publicKey,
        lifetimeMs: 60_000,
      });
      const handler = new GatewayMcpHandler({
        authority,
        gateway,
        tailnet: { identify: async () => ({ nodeId: "node-production-host" }) },
      });
      const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }));
      const proofInput = {
        method: "POST",
        path: "/mcp",
        body,
        timestamp: now.toISOString(),
        nonce: `nonce-magic-link-${suffix}`,
      };
      const response = await handler.handle(
        new Request("https://mail-host.tailnet.invalid/mcp", {
          method: "POST",
          headers: {
            authorization: `Agent ${token}`,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "x-agent-timestamp": proofInput.timestamp,
            "x-agent-nonce": proofInput.nonce,
            "x-agent-proof": signAgentRequest(privateKey, proofInput),
          },
          body,
        }),
        "100.64.0.10",
      );
      expect(response.status).toBe(200);
      return response.text();
    };

    const disabled = await listTools(
      new HostMailGateway({ providers: [provider], audit: () => undefined }),
      "disabled-0001",
    );
    expect(disabled).not.toContain('"name":"magic_link"');

    const enabled = await listTools(
      new HostMailGateway({
        providers: [provider],
        audit: () => undefined,
        magicLinkPolicy: {
          rules: [{
            grantId: "mailbox-1",
            expectedSenders: ["login@example.invalid"],
            expectedHostnames: ["staging.example.invalid"],
          }],
        },
      }),
      "enabled-0002",
    );
    expect(enabled.match(/"name":"magic_link"/g)).toHaveLength(1);
  });

  it("returns exported bytes once as a binary resource, and nothing when export is off", async () => {
    const root = await mkdtemp(join(tmpdir(), "mcp-attachment-export-"));
    const now = new Date("2026-07-11T10:00:00.000Z");
    const content = "name,value\nsynthetic,1\n";
    const blob = Buffer.from(content).toString("base64");
    const provider: MailboxProvider = {
      grant: { grantId: "mailbox-1", label: "Test mailbox", provider: "fake" },
      listFolders: async () => [],
      search: async () => [],
      read: async () => {
        throw new Error("not used");
      },
      downloadAttachment: async () => ({
        filename: "table.csv",
        contentType: "text/csv",
        content: Buffer.from(content),
      }),
    };
    const session = (enabled: boolean) => {
      const authority = new AgentIdentityAuthority({ signingKey: Buffer.alloc(32, 5), now: () => now });
      const { privateKey, publicKey } = generateKeyPairSync("ed25519");
      const runId = `run-export-${enabled}`;
      const token = authority.issue({ runId, nodeId: "node-production-host", publicKey, lifetimeMs: 60_000 });
      const handler = new GatewayMcpHandler({
        authority,
        gateway: new HostMailGateway({
          providers: [provider],
          audit: () => undefined,
          quarantine: new AttachmentQuarantine({ now: () => now, root, scanner: { scan: async () => ({ clean: true }) } }),
          exportScanner: { scanContent: async () => ({ clean: true }) },
          ...(enabled ? { attachmentExportPolicy: { grantIds: ["mailbox-1"] } } : {}),
        }),
        tailnet: { identify: async () => ({ nodeId: "node-production-host" }) },
      });
      let id = 0;
      return async (method: string, params: unknown) => {
        id += 1;
        const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
        const proof = {
          method: "POST",
          path: "/mcp",
          body,
          timestamp: now.toISOString(),
          nonce: `nonce-export-${enabled}-00000${id}`,
        };
        const response = await handler.handle(
          new Request("https://mail-host.tailnet.invalid/mcp", {
            method: "POST",
            headers: {
              authorization: `Agent ${token}`,
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
              "x-agent-timestamp": proof.timestamp,
              "x-agent-nonce": proof.nonce,
              "x-agent-proof": signAgentRequest(privateKey, proof),
            },
            body,
          }),
          "100.64.0.10",
        );
        return response.text();
      };
    };
    const call = (action: string) => ({
      name: "attachments",
      arguments: { action, grant_id: "mailbox-1", message_ref: "message-1", attachment_ref: "attachment-1" },
    });
    try {
      const enabled = session(true);
      expect(await enabled("tools/list", {})).toContain("export returns");
      await enabled("tools/call", call("download"));
      const exported = await enabled("tools/call", call("export"));
      expect(exported.split(blob)).toHaveLength(2);
      expect(JSON.parse(exported)).toMatchObject({
        result: {
          content: [
            { type: "text" },
            { type: "resource", resource: { uri: "attachment-export:attachment-1", mimeType: "text/csv", blob } },
          ],
          structuredContent: { action: "export", trust: "untrusted_email_content" },
        },
      });

      const disabled = session(false);
      expect(await disabled("tools/list", {})).not.toContain("export returns");
      await disabled("tools/call", call("download"));
      const refused = await disabled("tools/call", call("export"));
      expect(refused).not.toContain(blob);
      expect(JSON.parse(refused)).toMatchObject({
        result: { isError: true, content: [{ type: "text", text: "Mail gateway operation failed." }] },
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does nothing for a run that ends right after its request was accepted", async () => {
    const root = await mkdtemp(join(tmpdir(), "mcp-ended-run-"));
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const now = new Date("2026-07-11T10:00:00.000Z");
    const authority = new AgentIdentityAuthority({ signingKey: Buffer.alloc(32, 7), now: () => now });
    const downloadAttachment = vi.fn(async () => ({ filename: "a.txt", contentType: "text/plain", content: Buffer.from("made up") }));
    const quarantine = new AttachmentQuarantine({ root, now: () => now, scanner: { scan: async () => ({ clean: true }) } });
    const gateway = new HostMailGateway({
      providers: [{
        grant: { grantId: "mailbox-1", label: "Synthetic", provider: "fake" }, listFolders: async () => [], search: async () => [],
        read: async () => { throw new Error("not used"); }, downloadAttachment,
      }],
      audit: () => undefined, now: () => now, quarantine,
    });
    const handler = new GatewayMcpHandler({ authority, gateway, tailnet: { identify: async () => ({ nodeId: "node-1" }) } });
    const token = authority.issue({ runId: "run-1", nodeId: "node-1", publicKey, lifetimeMs: 3_600_000 });
    const download = async (nonce: string) => {
      const body = Buffer.from(JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "attachments", arguments: { action: "download", grant_id: "mailbox-1", message_ref: "message-1", attachment_ref: "attachment-1" } },
      }));
      const proof = { method: "POST", path: "/mcp", body, timestamp: now.toISOString(), nonce };
      const response = await handler.handle(new Request("https://mail-host.tailnet.invalid/mcp", {
        method: "POST", body,
        headers: {
          authorization: `Agent ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream",
          "x-agent-timestamp": proof.timestamp, "x-agent-nonce": nonce, "x-agent-proof": signAgentRequest(privateKey, proof),
        },
      }), "100.64.0.10");
      return response.text();
    };
    try {
      expect(await download("nonce-ended-run-000001")).toContain("sandbox_required");
      const authorize = authority.authorize.bind(authority);
      vi.spyOn(authority, "authorize").mockImplementationOnce((input) => {
        const principal = authorize(input);
        // As /run/end does, before the accepted request gets any further.
        queueMicrotask(() => {
          authority.revoke("run-1");
          void quarantine.cleanupRun("run-1");
        });
        return principal;
      });
      expect(await download("nonce-ended-run-000002")).toContain("Mail gateway operation failed.");
      expect(downloadAttachment).toHaveBeenCalledTimes(1);
      await vi.waitFor(async () => expect(await readdir(root)).toEqual([]));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("tells agents why a message or a send was refused", () => {
    expect(messageForAgents(new UnreadableMessageError("too_large"))).toContain("too_large");
    expect(messageForAgents(new UnreadableMessageError("busy"))).toContain("Try again in a minute");
    expect(messageForAgents(new SendRefusal("automatic"))).toContain("mailing list");
    const alreadyReplied = messageForAgents(new SendRefusal("already_replied"));
    expect(alreadyReplied).toContain("proves nothing");
    expect(alreadyReplied).toContain("Ask the recipient or the operator");
    expect(alreadyReplied).not.toContain("Check the Sent folder.");
    expect(messageForAgents(new FolderCreateRefusal("invalidPath"))).toContain("Use slash");
  });

  it("tells agents only whether trying again can help", () => {
    expect(messageForAgents(new ScannerBusyError())).toContain("Try again in a minute");
    expect(messageForAgents(new AttachmentExportRefusal("busy"))).toContain("Try again in a minute");
    expect(messageForAgents(new QuarantineRefusal("quarantine_full"))).toContain("no more room");
    expect(messageForAgents(new QuarantineRefusal("quarantine_full"))).toContain("other runs finish");
    const shared = messageForAgents(new QuarantineRefusal("quarantine_full", "shared"));
    expect(shared).toContain("Discard attachments");
    expect(shared).toContain("other runs finish");
    const runFull = messageForAgents(new QuarantineRefusal("quarantine_full", "run"));
    expect(runFull).toContain("Discard attachments");
    expect(runFull).not.toContain("other runs finish");
    const sharedEmpty = messageForAgents(new QuarantineRefusal("quarantine_full", "shared_empty"));
    expect(sharedEmpty).toContain("other runs finish");
    expect(sharedEmpty).not.toContain("Discard attachments");
    for (const reason of ["invalid_content", "type_mismatch", "type_not_allowed"] as const) {
      expect(messageForAgents(new AttachmentExportRefusal(reason))).toContain("cannot be exported");
    }
    for (const error of [new AttachmentExportRefusal("infected"), new AttachmentExportRefusal("unavailable"), new AttachmentExportRefusal("scan_failed"), new AttachmentExportRefusal("too_large"), new Error("private detail")]) {
      expect(messageForAgents(error)).toBe("Mail gateway operation failed.");
    }
  });
});
