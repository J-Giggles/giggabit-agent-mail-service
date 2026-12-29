import { describe, expect, it, vi } from "vitest";

import { MailCircuitBreaker, type MailCircuitState } from "./circuit-breaker.js";
import { HostMailGateway } from "./gateway.js";
import { messageForAgents } from "./mcp-handler.js";
import { ReadableRefusal, type MailboxProvider } from "./provider.js";

describe("Gateway outbound safety seam", () => {
  it("sends once per idempotency key and freezes unique sends above the configured limit", async () => {
    const send = vi.fn(async () => ({ messageId: "provider-message-1" }));
    const provider: MailboxProvider = {
      grant: { grantId: "mailbox-1", label: "Personal mailbox", provider: "fake" },
      listFolders: async () => [],
      search: async () => [],
      read: async () => {
        throw new Error("not used");
      },
      send,
    };
    const now = new Date("2026-07-11T10:00:00.000Z");
    const gateway = new HostMailGateway({
      providers: [provider],
      audit: () => undefined,
      circuitBreaker: new MailCircuitBreaker({
        now: () => now,
        limits: { perMinute: 1, perHour: 50, perDay: 200, maxRecipients: 25 },
      }),
    });
    const principal = { tokenId: "token-1", runId: "run-1", nodeId: "node-1", expiresAt: "2026-07-11T18:00:00.000Z" };
    const input = {
      action: "new",
      grant_id: "mailbox-1",
      idempotency_key: "send-run-1-0001",
      to: ["recipient@example.invalid"],
      subject: "Synthetic test",
      body: "Hello",
    };

    await expect(gateway.callTool(principal, "send", input)).resolves.toMatchObject({
      action: "new",
      success: true,
      message_id: "provider-message-1",
      deduplicated: false,
    });
    await expect(gateway.callTool(principal, "send", input)).resolves.toMatchObject({
      message_id: "provider-message-1",
      deduplicated: true,
    });
    expect(send).toHaveBeenCalledTimes(1);

    await expect(
      gateway.callTool(principal, "send", {
        ...input,
        idempotency_key: "send-run-1-0002",
        subject: "Another message",
      }),
    ).rejects.toThrow("circuit breaker");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("records why a send was refused", async () => {
    const provider: MailboxProvider = {
      grant: { grantId: "mailbox-1", label: "Synthetic", provider: "fake", outboundLimits: { perMinute: 1, maxRecipients: 1 } },
      listFolders: async () => [],
      search: async () => [],
      read: async () => { throw new Error("not used"); },
      send: async () => ({ messageId: "sent-1" }),
    };
    const actions: string[] = [];
    const gateway = new HostMailGateway({ providers: [provider], audit: (event) => { actions.push(event.action); } });
    const send = (key: string, to = ["a@example.invalid"]) => gateway.callTool(
      { tokenId: "token-1", runId: "run-1", nodeId: "node-1", expiresAt: "2026-07-11T18:00:00.000Z" },
      "send",
      { action: "new", grant_id: "mailbox-1", idempotency_key: key, to, subject: "Synthetic", body: "Synthetic" },
    );
    await expect(send("refused-0001", ["a@example.invalid", "b@example.invalid"])).rejects.toThrow("recipient limit");
    await send("refused-0002");
    await expect(send("refused-0003")).rejects.toThrow("rate limit");
    await expect(send("refused-0004")).rejects.toThrow("is open");
    expect(actions).toEqual(["send.new.refused.too_many_recipients", "send.new", "send.new.refused.rate_limited", "send.new.refused.frozen"]);
  });

  it("uses a provider-specific limit when it is lower than host policy", async () => {
    const provider: MailboxProvider = {
      grant: {
        grantId: "limited-mailbox",
        label: "Limited mailbox",
        provider: "fake",
        outboundLimits: { perMinute: 1 },
      },
      listFolders: async () => [],
      search: async () => [],
      read: async () => {
        throw new Error("not used");
      },
      send: async () => ({ messageId: "sent" }),
    };
    const gateway = new HostMailGateway({ providers: [provider], audit: () => undefined });
    const principal = { tokenId: "token-1", runId: "run-1", nodeId: "node-1", expiresAt: "2026-07-11T18:00:00.000Z" };
    const input = {
      action: "new",
      grant_id: "limited-mailbox",
      to: ["recipient@example.invalid"],
      subject: "Synthetic",
      body: "Synthetic",
    };

    await gateway.callTool(principal, "send", { ...input, idempotency_key: "provider-limit-0001" });
    await expect(
      gateway.callTool(principal, "send", { ...input, idempotency_key: "provider-limit-0002" }),
    ).rejects.toThrow("circuit breaker");
  });

  it("says so when an idempotency key comes back with another message", async () => {
    const send = vi.fn(async () => ({ messageId: "sent-1" }));
    const provider: MailboxProvider = {
      grant: { grantId: "mailbox-1", label: "Synthetic", provider: "fake" },
      listFolders: async () => [],
      search: async () => [],
      read: async () => { throw new Error("not used"); },
      send,
    };
    const stored: string[] = [];
    const store = {
      load: () => stored.length > 0 ? JSON.parse(stored.at(-1)!) as MailCircuitState : undefined,
      save: (state: MailCircuitState) => { stored.push(JSON.stringify(state)); },
      reserveFolderCreation: () => true,
    };
    const actions: string[] = [];
    const start = () => new HostMailGateway({
      providers: [provider], audit: (event) => { actions.push(event.action); }, circuitBreaker: new MailCircuitBreaker({ stateStore: store }),
    });
    const input = {
      action: "new", grant_id: "mailbox-1", idempotency_key: "send-run-1-0001",
      to: ["a@example.invalid", "b@example.invalid"], subject: "Synthetic", body: "Hello",
    };
    const principal = { tokenId: "token-1", runId: "run-1", nodeId: "node-1", expiresAt: "2026-07-11T18:00:00.000Z" };
    await start().callTool(principal, "send", input);
    // Also after a restart.
    const gateway = start();
    await expect(gateway.callTool(principal, "send", { ...input, to: ["B@example.invalid", "a@example.invalid"] })).resolves.toMatchObject({
      success: true, message_id: "sent-1", deduplicated: true,
    });
    for (const change of [{ to: ["c@example.invalid"] }, { cc: ["c@example.invalid"] }, { body: "Other" }, { subject: "Other" }]) {
      const result = await gateway.callTool(principal, "send", { ...input, ...change });
      expect(result).toMatchObject({ success: false, outcome: "key_reused", first_result: { message_id: "sent-1" } });
      expect(result).not.toHaveProperty("deduplicated");
    }
    expect(actions).toEqual(["send.new", ...Array(4).fill("send.new.refused.key_reused")]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(stored.at(-1)).not.toContain("a@example.invalid");
    // A state that an older build wrote has no digest. Its keys answer as before.
    stored.push(stored.at(-1)!.replace(/,"request":"[^"]+"/, ""));
    await expect(start().callTool(principal, "send", { ...input, body: "Other" })).resolves.toMatchObject({ success: true, deduplicated: true });
  });

  it("records a reused key when two different replies with it overlap", async () => {
    const reads: (() => void)[] = [];
    const reply = vi.fn(async () => ({ messageId: "sent-1" }));
    const provider: MailboxProvider = {
      grant: { grantId: "mailbox-1", label: "Synthetic", provider: "fake" },
      listFolders: async () => [],
      search: async () => [],
      read: async ({ folder, messageRef }) => {
        await new Promise<void>((resolve) => { reads.push(resolve); });
        return {
          messageRef, folder, subject: "Synthetic", from: "a@example.invalid", to: [],
          receivedAt: "2026-07-11T10:00:00.000Z", text: "", attachments: [],
        };
      },
      reply,
    };
    const actions: string[] = [];
    const gateway = new HostMailGateway({ providers: [provider], audit: (event) => { actions.push(event.action); } });
    const send = (body: string) => gateway.callTool(
      { tokenId: "token-1", runId: "run-1", nodeId: "node-1", expiresAt: "2026-07-11T18:00:00.000Z" },
      "send",
      { action: "reply", grant_id: "mailbox-1", idempotency_key: "overlap-0001", message_ref: "message-1", to: ["a@example.invalid"], body },
    );
    const first = send("One");
    const second = send("Two");
    await vi.waitFor(() => expect(reads).toHaveLength(2));
    reads[0]!();
    await expect(first).resolves.toMatchObject({ success: true });
    reads[1]!();
    await expect(second).resolves.toMatchObject({ success: false, outcome: "key_reused", first_result: { message_id: "sent-1" } });
    expect(reply).toHaveBeenCalledTimes(1);
    expect(actions).toEqual(["send.reply", "send.reply.refused.key_reused"]);
  });

  it("explains malformed recipients and invalid idempotency keys to the agent", async () => {
    const provider: MailboxProvider = {
      grant: { grantId: "mailbox-1", label: "Synthetic", provider: "fake" },
      listFolders: async () => [],
      search: async () => [],
      read: async ({ folder, messageRef }) => ({
        messageRef, folder, subject: "Synthetic", from: "a@example.invalid", to: [],
        receivedAt: "2026-07-11T10:00:00.000Z", text: "", attachments: [],
      }),
      send: async () => ({ messageId: "sent-1" }),
      reply: async () => ({ messageId: "reply-1" }),
    };
    const gateway = new HostMailGateway({ providers: [provider], audit: () => undefined });
    const principal = { tokenId: "token-1", runId: "run-1", nodeId: "node-1", expiresAt: "2026-07-11T18:00:00.000Z" };
    const badRecipient = await gateway
      .callTool(principal, "send", {
        action: "new", grant_id: "mailbox-1", idempotency_key: "valid-key-0001",
        to: ["not an address"], subject: "Synthetic", body: "Hello",
      })
      .catch((error: unknown) => error);
    expect(badRecipient).toBeInstanceOf(ReadableRefusal);
    expect(messageForAgents(badRecipient)).toContain("exactly one address");

    const emptyRecipients = await gateway
      .callTool(principal, "send", {
        action: "new", grant_id: "mailbox-1", idempotency_key: "valid-key-0001",
        to: [], subject: "Synthetic", body: "Hello",
      })
      .catch((error: unknown) => error);
    expect(emptyRecipients).toBeInstanceOf(ReadableRefusal);
    expect(messageForAgents(emptyRecipients)).toContain("non-empty string array");

    for (const base of [
      { action: "new", grant_id: "mailbox-1", to: ["a@example.invalid"], subject: "Synthetic", body: "Hello" },
      { action: "reply", grant_id: "mailbox-1", message_ref: "message-1", to: ["a@example.invalid"], body: "Hello" },
    ]) {
      for (const extra of [{}, { idempotency_key: "   " }, { idempotency_key: "short" }]) {
        const error = await gateway.callTool(principal, "send", { ...base, ...extra }).catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(ReadableRefusal);
        expect(messageForAgents(error)).toContain("8 to 128");
      }
    }
  });
});
