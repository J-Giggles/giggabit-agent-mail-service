import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type AddressInfo, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { MailCircuitBreaker, SqliteMailCircuitStateStore } from "./circuit-breaker.js";
import { HostMailGateway, type GatewayAuditEvent } from "./gateway.js";
import { ImapSmtpProvider } from "./imap-smtp-provider.js";
import { SendOutcomeUnknownError, type MailboxProvider } from "./provider.js";

type Ending = "busy-greeting" | "drop-at-login" | "accept" | "drop-after-message" | "close-after-message" | "drop-before-data" | "reject-message" | "reject-recipient" | "reject-login";

const servers: Server[] = [];
const directories: string[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) server.close();
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

/** A minimal SMTP server that ends the exchange in a chosen way and counts complete messages. */
async function smtpServer(initial: Ending) {
  const state = { ending: initial, received: 0 };
  const server = createServer((socket) => {
    let buffered = "";
    let inMessage = false;
    const reply = (line: string) => socket.write(`${line}\r\n`);
    socket.on("error", () => undefined);
    if (state.ending === "busy-greeting") return void socket.end("421 busy\r\n");
    reply("220 synthetic");
    socket.on("data", (chunk) => {
      buffered += chunk.toString("latin1");
      for (;;) {
        const terminator = inMessage ? "\r\n.\r\n" : "\r\n";
        const end = buffered.indexOf(terminator);
        if (end < 0) return;
        const line = buffered.slice(0, end).toUpperCase();
        buffered = buffered.slice(end + terminator.length);
        if (inMessage) {
          inMessage = false;
          if (state.ending === "reject-message") {
            reply("550 refused");
            continue;
          }
          state.received += 1;
          if (state.ending === "drop-after-message") return socket.resetAndDestroy();
          if (state.ending === "close-after-message") return socket.end();
          reply("250 accepted");
        } else if (line.startsWith("EHLO")) reply("250-synthetic\r\n250 AUTH PLAIN");
        else if (line.startsWith("AUTH") && state.ending === "drop-at-login") return socket.resetAndDestroy();
        else if (line.startsWith("AUTH")) reply(state.ending === "reject-login" ? "535 refused" : "235 ok");
        else if (line.startsWith("RCPT")) reply(state.ending === "reject-recipient" ? "550 refused" : "250 ok");
        else if (line === "DATA") {
          if (state.ending === "drop-before-data") return socket.resetAndDestroy();
          inMessage = true;
          reply("354 continue");
        } else if (line === "QUIT") socket.end("221 bye\r\n");
        else reply("250 ok");
      }
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return Object.assign(state, { port: (server.address() as AddressInfo).port });
}

const principal = { tokenId: "token-1", runId: "run-1", nodeId: "node-1", expiresAt: "2026-07-11T18:00:00.000Z" };
const message = {
  action: "new",
  grant_id: "mailbox-1",
  idempotency_key: "send-0001",
  to: ["recipient@example.invalid"],
  subject: "Synthetic",
  body: "Synthetic",
};

function gatewayFor(provider: MailboxProvider, circuitBreaker = new MailCircuitBreaker()) {
  const events: GatewayAuditEvent[] = [];
  const gateway = new HostMailGateway({ providers: [provider], audit: (event) => void events.push(event), circuitBreaker });
  return { events, send: (input: Record<string, unknown>) => gateway.callTool(principal, "send", input) };
}

function smtpProvider(port: number): MailboxProvider {
  const endpoint = { host: "127.0.0.1", port, secure: false };
  return new ImapSmtpProvider({
    grant: { grantId: "mailbox-1", label: "Synthetic", provider: "fake" },
    connections: {
      getConnection: async () => ({
        mailboxAddress: "owner@example.invalid",
        username: "owner",
        password: "synthetic",
        imap: endpoint,
        smtp: endpoint,
      }),
    },
  });
}

describe("Sends with an uncertain outcome", () => {
  it.each<Ending>(["drop-after-message", "close-after-message", "drop-before-data"])(
    "reports %s as uncertain and never sends again for that key",
    async (ending) => {
      const server = await smtpServer(ending);
      const { events, send } = gatewayFor(smtpProvider(server.port));
      const receivedOnce = ending === "drop-before-data" ? 0 : 1;

      const first = await send(message);
      expect(first).toMatchObject({ success: false, outcome: "uncertain", deduplicated: false });
      expect(first).not.toHaveProperty("message_id");
      expect(events.map((event) => event.action)).toEqual(["send.new.uncertain"]);

      server.ending = "accept";
      expect(await send(message)).toMatchObject({ success: false, outcome: "uncertain", deduplicated: true });
      expect(server.received).toBe(receivedOnce);

      expect(await send({ ...message, idempotency_key: "send-0002" })).toMatchObject({ success: true });
      expect(server.received).toBe(receivedOnce + 1);
    },
  );

  it.each<Ending>(["reject-message", "reject-recipient", "reject-login", "busy-greeting", "drop-at-login"])(
    "allows a retry with the same key after %s, because nothing was sent",
    async (ending) => {
      const server = await smtpServer(ending);
      const { events, send } = gatewayFor(smtpProvider(server.port));
      await expect(send(message)).rejects.toThrow();
      expect(events).toEqual([]);
      server.ending = "accept";
      expect(await send(message)).toMatchObject({ success: true, deduplicated: false });
      expect(server.received).toBe(1);
    },
  );

  it("allows a retry when the server could not be reached", async () => {
    const { send } = gatewayFor(smtpProvider(1));
    await expect(send(message)).rejects.toThrow("ECONNREFUSED");
    await expect(send(message)).rejects.toThrow("ECONNREFUSED");
  });

  it("answers uncertain, without sending, when the gateway stopped before it recorded the outcome", async () => {
    const directory = await mkdtemp(join(tmpdir(), "uncertain-send-"));
    directories.push(directory);
    const path = join(directory, "state.sqlite");
    const before = new SqliteMailCircuitStateStore(path);
    new MailCircuitBreaker({ stateStore: before }).reserve({
      grantId: "mailbox-1",
      idempotencyKey: message.idempotency_key,
      recipientCount: 1,
    });
    before.close();

    const server = await smtpServer("accept");
    const after = new SqliteMailCircuitStateStore(path);
    const { send } = gatewayFor(smtpProvider(server.port), new MailCircuitBreaker({ stateStore: after }));
    expect(await send(message)).toMatchObject({ action: "new", grant_id: "mailbox-1", outcome: "uncertain", deduplicated: true });
    expect(server.received).toBe(0);
    after.close();
  });

  it("answers uncertain to a repeated key while the first send is still running", async () => {
    let finish = () => {};
    const provider = smtpProvider(1);
    provider.send = () =>
      new Promise((resolve) => {
        finish = () => resolve({ messageId: "sent-1" });
      });
    const { send } = gatewayFor(provider);
    const first = send(message);
    expect(await send(message)).toMatchObject({ outcome: "uncertain", deduplicated: true });
    finish();
    expect(await first).toMatchObject({ success: true });
    expect(await send(message)).toMatchObject({ success: true, message_id: "sent-1", deduplicated: true });
  });

  it.each(["state", "audit"])("still reports a completed send when the %s record cannot be written", async (part) => {
    const server = await smtpServer("accept");
    let saves = 0;
    const stateStore = {
      load: () => undefined,
      reserveFolderCreation: () => true,
      save: () => {
        saves += 1;
        if (part === "state" && saves > 1) throw new Error("disk full");
      },
    };
    const gateway = new HostMailGateway({
      providers: [smtpProvider(server.port)],
      audit: () => {
        if (part === "audit") throw new Error("disk full");
      },
      circuitBreaker: new MailCircuitBreaker({ stateStore }),
    });
    expect(await gateway.callTool(principal, "send", message)).toMatchObject({
      success: true,
      detail: expect.stringContaining("could not record"),
    });
    expect(server.received).toBe(1);
  });

  it("allows a retry when the reservation itself could not be saved", async () => {
    const server = await smtpServer("accept");
    let failing = true;
    const stateStore = {
      load: () => undefined,
      reserveFolderCreation: () => true,
      save: () => {
        if (failing) throw new Error("disk full");
      },
    };
    const { send } = gatewayFor(smtpProvider(server.port), new MailCircuitBreaker({ stateStore }));
    await expect(send(message)).rejects.toThrow("disk full");
    failing = false;
    expect(await send(message)).toMatchObject({ success: true, deduplicated: false });
    expect(server.received).toBe(1);
  });

  it("keeps the uncertain result and its rate-limit slot after a restart", async () => {
    const directory = await mkdtemp(join(tmpdir(), "uncertain-send-"));
    directories.push(directory);
    const open = () => new SqliteMailCircuitStateStore(join(directory, "state.sqlite"));
    const limits = { perMinute: 1, perHour: 50, perDay: 200, maxRecipients: 25 };
    const server = await smtpServer("drop-after-message");
    let store = open();
    await gatewayFor(smtpProvider(server.port), new MailCircuitBreaker({ stateStore: store, limits })).send(message);
    store.close();

    server.ending = "accept";
    store = open();
    const { send } = gatewayFor(smtpProvider(server.port), new MailCircuitBreaker({ stateStore: store, limits }));
    expect(await send(message)).toMatchObject({ outcome: "uncertain", deduplicated: true });
    await expect(send({ ...message, idempotency_key: "send-0002" })).rejects.toThrow("rate limit");
    store.close();
    expect(server.received).toBe(1);
  });

  it("keeps the reply lock when a reply is uncertain", async () => {
    let replies = 0;
    const { events, send } = gatewayFor({
      grant: { grantId: "mailbox-1", label: "Synthetic", provider: "fake" },
      listFolders: async () => [],
      search: async () => [],
      read: async ({ folder, messageRef }) => {
        if (messageRef === "moved") throw new Error("message was not found");
        return {
        messageRef,
        folder,
        subject: "Synthetic",
        from: "sender@example.invalid",
        to: [],
        receivedAt: "2026-07-11T10:00:00.000Z",
        text: "",
        attachments: [],
        };
      },
      reply: async () => {
        replies += 1;
        throw new SendOutcomeUnknownError();
      },
    });
    const reply = {
      action: "reply",
      grant_id: "mailbox-1",
      message_ref: "message-1",
      to: ["sender@example.invalid"],
      body: "Synthetic",
    };
    const firstUncertain = await send({ ...reply, idempotency_key: "reply-0001" });
    expect(firstUncertain).toMatchObject({
      outcome: "uncertain",
      detail: expect.stringMatching(/may have accepted.*proves nothing.*Ask the recipient or the operator/),
    });
    expect(String(firstUncertain.detail)).not.toContain("Check the Sent folder");
    await expect(send({ ...reply, idempotency_key: "reply-0002" })).rejects.toThrow(
      /already replied.*proves nothing.*Ask the recipient or the operator/,
    );
    // The stored answer does not depend on the original message still being there.
    const movedReplay = await send({ ...reply, message_ref: "moved", idempotency_key: "reply-0001" });
    expect(movedReplay).toMatchObject({
      outcome: "uncertain",
      deduplicated: true,
      reply_to_ref: "message-1",
      detail: expect.stringMatching(/may have accepted.*proves nothing.*was not found, it is probably the same message/),
    });
    expect(String(movedReplay.detail).split("proves nothing")).toHaveLength(2);
    // A reworded reply to the moved message must not pass for another message either.
    expect(await send({ ...reply, message_ref: "moved", body: "Reworded", idempotency_key: "reply-0001" })).toMatchObject({
      success: false,
      outcome: "key_reused",
      reply_to_ref: "message-1",
      first_result: { outcome: "uncertain" },
      detail: expect.stringContaining("was not found, it is probably the same message"),
    });
    const sameMessage = await send({ ...reply, body: "Reworded", idempotency_key: "reply-0001" });
    expect(sameMessage).toMatchObject({ outcome: "key_reused" });
    expect(sameMessage).not.toHaveProperty("reply_to_ref");
    expect(replies).toBe(1);
    expect(events.map((event) => event.action)).toEqual([
      "send.reply.uncertain", "send.reply.refused.already_replied", "send.reply.refused.key_reused", "send.reply.refused.key_reused",
    ]);
  });

  it("refreshes stale Sent-folder advice on legacy persisted uncertain sends", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mail-legacy-uncertain-"));
    directories.push(directory);
    const store = new SqliteMailCircuitStateStore(join(directory, "outbound-state.sqlite"));
    try {
      store.save({
        events: [],
        frozenGrantIds: [],
        repliedMessages: [{ grantId: "mailbox-1", messageRefs: ["message-1"] }],
        idempotency: [
          {
            key: "mailbox-1:legacy-reply-0001",
            entry: {
              status: "complete",
              replyToRef: "message-1",
              result: {
                action: "reply",
                grant_id: "mailbox-1",
                success: false,
                outcome: "uncertain",
                detail: "The mail server may have accepted this message. Check the Sent folder or recipient before sending it again.",
                deduplicated: false,
              },
            },
          },
        ],
      });
      const breaker = new MailCircuitBreaker({ stateStore: store });
      const direct = breaker.previousResult("mailbox-1", "legacy-reply-0001", undefined, "message-1");
      expect(direct).toMatchObject({
        outcome: "uncertain",
        deduplicated: true,
        detail: expect.stringMatching(/may have accepted.*proves nothing.*Ask the recipient or the operator/),
      });
      expect(String(direct?.detail)).not.toContain("Check the Sent folder");

      const moved = breaker.previousResult("mailbox-1", "legacy-reply-0001", undefined, "moved");
      expect(moved).toMatchObject({
        outcome: "uncertain",
        deduplicated: true,
        reply_to_ref: "message-1",
        detail: expect.stringMatching(/may have accepted.*proves nothing.*was not found, it is probably the same message/),
      });
      expect(String(moved?.detail)).not.toContain("Check the Sent folder");
      expect(String(moved?.detail).split("proves nothing")).toHaveLength(2);
    } finally {
      store.close();
    }
  });
});
