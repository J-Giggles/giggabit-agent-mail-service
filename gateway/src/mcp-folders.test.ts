import { generateKeyPairSync, randomUUID } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import { HostMailGateway } from "./gateway.js";
import { AgentIdentityAuthority, signAgentRequest } from "./identity.js";
import { GatewayMcpHandler } from "./mcp-handler.js";
import { FolderCreateRefusal, type MailboxProvider } from "./provider.js";

/** Calls the folders tool as an agent does, through the signed MCP request. */
function setup(ensureFolder: NonNullable<MailboxProvider["ensureFolder"]>) {
  const now = new Date("2026-07-11T10:00:00.000Z");
  const authority = new AgentIdentityAuthority({ signingKey: Buffer.alloc(32, 3), now: () => now });
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const token = authority.issue({ runId: "run-1", nodeId: "node-1", publicKey, lifetimeMs: 60_000 });
  const provider: MailboxProvider = {
    grant: { grantId: "mailbox-1", label: "Synthetic", provider: "fake" },
    listFolders: async () => [],
    ensureFolder,
    search: async () => [],
    read: async () => {
      throw new Error("not used");
    },
  };
  const handler = new GatewayMcpHandler({
    authority,
    gateway: new HostMailGateway({ providers: [provider], audit: () => undefined }),
    tailnet: { identify: async () => ({ nodeId: "node-1" }) },
  });
  return async (input: Record<string, unknown>) => {
    const body = Buffer.from(JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "folders", arguments: { grant_id: "mailbox-1", ...input } },
    }));
    const proof = { method: "POST", path: "/mcp", body, timestamp: now.toISOString(), nonce: `nonce-${randomUUID()}` };
    const response = await handler.handle(new Request("https://mail-host.tailnet.invalid/mcp", {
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
    }), "100.64.0.1");
    const { result } = await response.json() as { result: { isError?: boolean; content: Array<{ text: string }> } };
    return result;
  };
}

describe("Folders through MCP", () => {
  it("passes the folder on and returns its path", async () => {
    const ensureFolder = vi.fn(async () => "INBOX.Finance.Receipts");
    const result = await setup(ensureFolder)({ action: "create", folder: "Finance/Receipts" });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({ action: "create", folder: "INBOX.Finance.Receipts" });
    expect(ensureFolder).toHaveBeenCalledExactlyOnceWith("Finance/Receipts");
  });

  it("tells the agent why a folder was refused", async () => {
    const call = setup(async () => {
      throw new FolderCreateRefusal("unconfirmedPath");
    });
    const result = await call({ action: "create", folder: "Finance" });
    expect(result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("different spelling") }] });
  });

  it("tells the agent to wait when it reached the limit", async () => {
    const call = setup(async (folder) => folder);
    for (let count = 0; count < 10; count += 1) await call({ action: "create", folder: `Folder ${count}` });
    const result = await call({ action: "create", folder: "One more" });
    expect(result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("Wait a minute") }] });
  });

  it("documents in tools/list that folder creation does not work for mailboxes with a password", async () => {
    const now = new Date("2026-07-11T10:00:00.000Z");
    const authority = new AgentIdentityAuthority({ signingKey: Buffer.alloc(32, 3), now: () => now });
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const token = authority.issue({ runId: "run-1", nodeId: "node-1", publicKey, lifetimeMs: 60_000 });
    const provider: MailboxProvider = {
      grant: { grantId: "mailbox-1", label: "Synthetic", provider: "fake" },
      listFolders: async () => [],
      search: async () => [],
      read: async () => { throw new Error("not used"); },
    };
    const handler = new GatewayMcpHandler({
      authority,
      gateway: new HostMailGateway({ providers: [provider], audit: () => undefined }),
      tailnet: { identify: async () => ({ nodeId: "node-1" }) },
    });
    const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }));
    const proof = { method: "POST", path: "/mcp", body, timestamp: now.toISOString(), nonce: `nonce-${randomUUID()}` };
    const response = await handler.handle(new Request("https://mail-host.tailnet.invalid/mcp", {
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
    }), "100.64.0.1");
    const text = await response.text();
    expect(text).toContain("not mailboxes connected with a password");
  });

  it("hides every other error, and refuses an unknown action", async () => {
    const ensureFolder = vi.fn(async () => {
      throw new Error("private server text");
    });
    const call = setup(ensureFolder);
    const failed = await call({ action: "create", folder: "Finance" });
    expect(failed).toMatchObject({ isError: true, content: [{ text: "Mail gateway operation failed." }] });
    ensureFolder.mockClear();
    const unknown = await call({ action: "delete", folder: "Finance" }).catch(() => undefined);
    expect(unknown?.isError ?? true).toBe(true);
    expect(ensureFolder).not.toHaveBeenCalled();
  });
});
