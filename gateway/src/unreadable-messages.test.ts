import { spawnSync } from "node:child_process";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { HostMailGateway, type GatewayAuditEvent } from "./gateway.js";
import { ImapSmtpProvider } from "./imap-smtp-provider.js";
import { messageForAgents } from "./mcp-handler.js";
import { MessageParser, UnreadableMessageError } from "./message-parser.js";
import { ReadableRefusal } from "./provider.js";

interface StoredMessage {
  source: string;
  size?: number;
  onFetch?: () => Promise<void>;
  onFacts?: () => Promise<void>;
  dropConnection?: boolean;
  /** The server leaves the message out of one reply, or refuses to send it. */
  omit?: "size" | "source";
  omitArrival?: boolean;
  arrivedAt?: string;
  refuse?: boolean;
  refuseSize?: boolean;
}

const mailbox = vi.hoisted(() => ({
  messages: new Map<number, StoredMessage>(),
  downloaded: [] as number[],
  factsFetched: 0,
  closed: false,
  unhandledErrors: 0,
  closeAfterDownloads: Number.POSITIVE_INFINITY,
  hang: undefined as "connect" | "search" | "logout" | undefined,
  uidValidity: 7n,
  moved: 0,
  lastSearchQuery: undefined as unknown,
}));
const never = () => new Promise<never>(() => {});

// A mailbox held in memory. Everything after the IMAP client, including the parser process, is real.
vi.mock("imapflow", async () => ({
  ImapFlow: class extends (await import("node:events")).EventEmitter {
    get mailbox() {
      return { uidValidity: mailbox.uidValidity };
    }
    #fail: ((error: Error) => void) | undefined;
    usable = true;
    async connect() {
      if (mailbox.hang === "connect") await never();
    }
    async logout() {
      if (mailbox.hang === "logout") await never();
    }
    close() {
      mailbox.closed = true;
      this.usable = false;
      this.#fail?.(new Error("connection closed"));
    }
    capabilities = new Map<string, boolean>();
    async getMailboxLock() {
      return { release() {} };
    }
    async list() {
      return [
        { path: "INBOX", name: "INBOX", flags: new Set<string>() },
        { path: "Archive", name: "Archive", flags: new Set<string>() },
        { path: "Trash", name: "Trash", specialUse: "\\Trash", flags: new Set(["\\Trash"]) },
      ];
    }
    async messageMove() {
      mailbox.moved += 1;
      return { uidValidity: mailbox.uidValidity, uidMap: new Map([[1, 2]]) };
    }
    async search(query?: { since?: Date }) {
      mailbox.lastSearchQuery = query;
      // The real client answers false when the connection fails during a search.
      if (mailbox.hang === "search") {
        await new Promise<void>((resolve) => {
          this.#fail = () => resolve();
        });
        return false;
      }
      const since = query?.since;
      if (!(since instanceof Date)) return [...mailbox.messages.keys()];
      // Simulate RFC 3501 IMAP date-only SINCE comparison on INTERNALDATE.
      const sinceDay = Date.UTC(since.getUTCFullYear(), since.getUTCMonth(), since.getUTCDate());
      return [...mailbox.messages.entries()].flatMap(([uid, message]) => {
        if (message.omitArrival) return [uid];
        const arrived = new Date(message.arrivedAt ?? "2026-07-11T10:00:00.000Z");
        const arrivedDay = Date.UTC(arrived.getUTCFullYear(), arrived.getUTCMonth(), arrived.getUTCDate());
        return arrivedDay >= sinceDay ? [uid] : [];
      });
    }
    async *fetch(uids: number[], query: { source?: unknown }) {
      if (!query.source && uids.some((uid) => mailbox.messages.get(uid)?.refuseSize)) throw new Error("NO refused");
      if (query.source && uids.some((uid) => mailbox.messages.get(uid)?.refuse)) throw new Error("NO refused");
      for (const uid of uids) {
        // The real client ends quietly, without an error, once the connection is closed.
        if (mailbox.downloaded.length >= mailbox.closeAfterDownloads) this.usable = false;
        if (!this.usable) return;
        const message = mailbox.messages.get(uid);
        if (message?.omit === (query.source ? "source" : "size")) continue;
        if (message) yield await this.#item(uid, message, query);
      }
    }
    async fetchOne(uid: number, query: { source?: unknown }) {
      const message = mailbox.messages.get(uid);
      // The real client answers without a message, and without an error, once the connection is closed.
      if (mailbox.closeAfterDownloads === 0) this.usable = false;
      return message && this.usable ? this.#item(uid, message, query) : false;
    }
    async #item(uid: number, message: StoredMessage, query: { source?: unknown }) {
      const size = message.size ?? message.source.length;
      if (!query.source) {
        mailbox.factsFetched += 1;
        if (message.onFacts) {
          await Promise.race([
            message.onFacts(),
            new Promise((_resolve, reject) => {
              this.#fail = reject;
            }),
          ]);
        }
        return {
          uid,
          size,
          ...(message.omitArrival ? {} : { internalDate: new Date(message.arrivedAt ?? "2026-07-11T10:00:00.000Z") }),
        };
      }
      mailbox.downloaded.push(uid);
      if (message.dropConnection) {
        const error = new Error("read ECONNRESET");
        this.usable = false;
        // The real client reports a lost connection as an event, which stops the process when nothing listens.
        if (this.listenerCount("error") === 0) mailbox.unhandledErrors += 1;
        else this.emit("error", error);
        throw error;
      }
      if (message.onFetch) {
        await Promise.race([
          message.onFetch(),
          new Promise((_resolve, reject) => {
            this.#fail = reject;
          }),
        ]);
      }
      return { uid, size, source: Buffer.from(message.source) };
    }
  },
}));

const plain = (subject: string, body = "Synthetic body") =>
  `From: sender@example.invalid\r\nTo: owner@example.invalid\r\nSubject: ${subject}\r\nDate: Sat, 11 Jul 2026 10:00:00 +0000\r\n\r\n${body}`;
const misbehaving = (behaviour: string) => `X-Test-Parser: ${behaviour}\r\nSubject: private subject\r\n\r\nx`;
const UNPARSEABLE = misbehaving("fail");
const SLOW = misbehaving("hang");
const PROCESS = new URL("./misbehaving-parse-process.mjs", import.meta.url);

const principal = { tokenId: "token-1", runId: "run-1", nodeId: "node-1", expiresAt: "2026-07-11T18:00:00.000Z" };
const grant = { grantId: "mailbox-1", label: "Synthetic", provider: "fake" };
const connections = {
  getConnection: async () => {
    const server = { host: "localhost", port: 1, secure: false };
    return { mailboxAddress: "owner@example.invalid", username: "owner", imap: server, smtp: server };
  },
};

const childProcesses = () => {
  const { pid, stdout } = spawnSync("pgrep", ["-P", String(process.pid)], { encoding: "utf8" });
  return stdout.trim().split("\n").filter((child) => child && child !== String(pid));
};

const parsers: MessageParser[] = [];
function setup(options: { parseTimeoutMs?: number; searchTimeoutMs?: number; maxProcesses?: number; maxQueue?: number } = {}) {
  const { searchTimeoutMs, ...parserOptions } = options;
  const parser = new MessageParser({ processUrl: PROCESS, ...parserOptions });
  parsers.push(parser);
  const provider = new ImapSmtpProvider({
    grant,
    connections,
    parser,
    ...(searchTimeoutMs === undefined ? {} : { searchTimeoutMs }),
  });
  const events: GatewayAuditEvent[] = [];
  const gateway = new HostMailGateway({
    providers: [provider],
    audit: (event) => {
      events.push(event);
    },
    magicLinkPolicy: {
      rules: [{ grantId: "mailbox-1", expectedSenders: ["sender@example.invalid"], expectedHostnames: ["example.invalid"] }],
    },
  });
  const messages = (action: string, input: Record<string, unknown> = {}) =>
    gateway.callTool(principal, "messages", { action, grant_id: "mailbox-1", query: "ALL", ...input });
  return { events, gateway, messages, parser, provider };
}

type SearchResult = { messages: Array<{ subject: string; message_ref: string }>; skipped?: Array<{ message_ref: string; reason: string }> };

const claimMagicLink = async (
  gateway: HostMailGateway,
  hasEnded?: () => boolean,
  requestTime = "2026-07-11T09:59:00.000Z",
) =>
  gateway.callTool(principal, "magic_link", {
      action: "claim",
      grant_id: "mailbox-1",
      attempt_id: "attempt-1",
      request_time: requestTime,
      recipient_alias: "owner@example.invalid",
      expected_sender: "sender@example.invalid",
      expected_hostname: "example.invalid",
      public_key: (await import("node:crypto"))
        .generateKeyPairSync("rsa", { modulusLength: 2048 })
        .publicKey.export({ format: "pem", type: "spki" }),
    }, hasEnded);

beforeEach(() => {
  mailbox.messages.clear();
  mailbox.downloaded = [];
  mailbox.factsFetched = 0;
  mailbox.closed = false;
  mailbox.unhandledErrors = 0;
  mailbox.closeAfterDownloads = Number.POSITIVE_INFINITY;
  mailbox.hang = undefined;
  mailbox.uidValidity = 7n;
  mailbox.moved = 0;
  mailbox.lastSearchQuery = undefined;
});
afterEach(async () => {
  await Promise.all(parsers.splice(0).map((parser) => parser.close()));
});

describe("Messages that cannot be read", () => {
  it("skips an unparseable message, returns the rest, and records metadata only", async () => {
    mailbox.messages.set(1, { source: plain("first") });
    mailbox.messages.set(2, { source: UNPARSEABLE });
    mailbox.messages.set(3, { source: plain("third") });
    const { events, messages } = setup();

    const result = (await messages("search")) as unknown as SearchResult;

    expect(result.messages.map((message) => message.subject)).toEqual(["first", "third"]);
    expect(result.skipped).toEqual([{ message_ref: expect.any(String), folder: "INBOX", reason: "unparseable" }]);
    expect(events.map((event) => event.action)).toEqual(["messages.search", "messages.search.skipped.unparseable"]);
    expect(events[1]?.targetRef).toBe(result.skipped![0]!.message_ref);
    expect(JSON.stringify(events)).not.toContain("private subject");
  });

  it("does not mention skipping when every message is read", async () => {
    mailbox.messages.set(1, { source: plain("first") });
    const { events, messages } = setup();
    expect(await messages("search")).not.toHaveProperty("skipped");
    expect(events).toHaveLength(1);
  });

  it("refuses an oversized message without downloading it", async () => {
    mailbox.messages.set(1, { source: plain("first") });
    mailbox.messages.set(2, { source: plain("large"), size: 51 * 1024 * 1024 });
    const { events, messages } = setup();

    const result = (await messages("search")) as unknown as SearchResult;

    expect(result.messages.map((message) => message.subject)).toEqual(["first"]);
    expect(result.skipped).toMatchObject([{ reason: "too_large" }]);
    await expect(messages("read", { message_ref: result.skipped![0]!.message_ref })).rejects.toThrow("cannot be read");
    expect(mailbox.downloaded).toEqual([1]);
    expect(events.at(-1)?.action).toBe("messages.read.refused.too_large");
  });

  it("refuses a message that is larger than the server said", async () => {
    mailbox.messages.set(1, { source: plain("large", "x".repeat(51 * 1024 * 1024)), size: 10 });
    const { messages } = setup();
    expect(await messages("search")).toMatchObject({ messages: [], skipped: [{ reason: "too_large" }] });
  });

  it("answers another request promptly while a slow message is parsed, then stops the parser", async () => {
    mailbox.messages.set(1, { source: SLOW });
    const { messages, parser } = setup({ parseTimeoutMs: 6_000 });
    const slow = messages("search");
    await vi.waitFor(() => expect(parser.running).toBe(1));
    await new Promise((resolve) => setTimeout(resolve, 300));

    mailbox.messages.clear();
    mailbox.messages.set(9, { source: plain("second request") });
    const started = performance.now();
    expect(await messages("search")).toMatchObject({ messages: [{ subject: "second request" }] });
    expect(performance.now() - started).toBeLessThan(4_000);
    // The slow message was still being parsed.
    expect(parser.running).toBe(1);

    expect(await slow).toMatchObject({ messages: [], skipped: [{ reason: "time_limit" }] });
    // The slow process is gone, not merely ignored. The idle one that served the second request remains.
    expect(childProcesses()).toHaveLength(1);
    expect(parser.running).toBe(0);
  }, 15_000);

  it("fails, instead of losing messages quietly, when the connection ends during a search", async () => {
    for (let uid = 1; uid <= 45; uid += 1) mailbox.messages.set(uid, { source: plain(`message ${uid}`) });
    mailbox.closeAfterDownloads = 20;
    const { events, messages } = setup();
    await expect(messages("search", { limit: 100 })).rejects.toThrow("connection");
    expect(events).toEqual([]);
  });

  it.each(["size", "source"] as const)("reports a message that the server leaves out of its %s reply", async (omit) => {
    mailbox.messages.set(1, { source: plain("first") });
    mailbox.messages.set(2, { source: plain("omitted"), omit });
    expect(await setup().messages("search")).toMatchObject({
      messages: [{ subject: "first" }],
      skipped: [{ reason: "unavailable" }],
    });
  });

  it("returns the other messages when the server refuses to send one", async () => {
    mailbox.messages.set(1, { source: plain("first") });
    mailbox.messages.set(2, { source: plain("refused"), refuse: true });
    mailbox.messages.set(3, { source: plain("third") });
    expect(await setup().messages("search")).toMatchObject({
      messages: [{ subject: "first" }, { subject: "third" }],
      skipped: [{ reason: "unavailable" }],
    });
  });

  it("returns the other messages when the server refuses the size of one", async () => {
    mailbox.messages.set(1, { source: plain("first") });
    mailbox.messages.set(2, { source: plain("refused"), refuseSize: true });
    mailbox.messages.set(3, { source: plain("third") });
    expect(await setup().messages("search")).toMatchObject({
      messages: [{ subject: "first" }, { subject: "third" }],
      skipped: [{ reason: "unavailable" }],
    });
  });

  it("limits the time spent waiting for sign-in details", async () => {
    const provider = new ImapSmtpProvider({ grant, connections: { getConnection: never }, searchTimeoutMs: 300 });
    const started = performance.now();
    await expect(provider.search({ folder: "INBOX", query: "ALL", limit: 5 })).rejects.toThrow("too long");
    expect(performance.now() - started).toBeLessThan(5_000);
  }, 10_000);

  it("says when it left out attachments or part of an address list", async () => {
    const part = "--b\r\nContent-Type: text/csv\r\nContent-Disposition: attachment; filename=a.csv\r\n\r\na\r\n";
    mailbox.messages.set(1, {
      source: `Subject: many\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n${part.repeat(501)}--b--\r\n`,
    });
    const { messages } = setup();
    const { messages: found } = (await messages("search")) as unknown as SearchResult;
    const detail = (await messages("read", { message_ref: found[0]!.message_ref })) as { message: { attachments: unknown[] } };
    expect(detail.message.attachments).toHaveLength(500);
    expect(detail.message).toMatchObject({ truncated: true });
  });

  it("replaces a parser process after a large message, to give its memory back", async () => {
    const { parser } = setup();
    await parser.parse(Buffer.from(plain("small")));
    const [first] = childProcesses();
    await parser.parse(Buffer.from(plain("large", `${"x".repeat(76)}\r\n`.repeat(120_000))), { summary: true });
    expect(childProcesses()).not.toContain(first);
  }, 15_000);

  it("does not mistake a failed search for an empty folder", async () => {
    mailbox.hang = "search";
    await expect(setup({ searchTimeoutMs: 300 }).messages("search")).rejects.toThrow();
  });

  it.each(["connect", "logout"] as const)("limits the time spent on a server that hangs at %s", async (hang) => {
    mailbox.messages.set(1, { source: plain("first") });
    mailbox.hang = hang;
    const started = performance.now();
    const search = setup({ searchTimeoutMs: 2_000 }).messages("search");
    if (hang === "connect") await expect(search).rejects.toThrow("too long");
    else expect(await search).toMatchObject({ messages: [{ subject: "first" }] });
    expect(performance.now() - started).toBeLessThan(6_000);
    expect(mailbox.closed).toBe(true);
  }, 10_000);

  it("keeps large text out of the gateway process", async () => {
    mailbox.messages.set(1, { source: plain("large", `${"a ".repeat(39)}\r\n`.repeat(100_000)) });
    const { messages, parser } = setup();
    const summary = await parser.parse(Buffer.from(mailbox.messages.get(1)!.source), { summary: true });
    expect(JSON.stringify(summary).length).toBeLessThan(2_000);
    const { messages: found } = (await messages("search")) as unknown as SearchResult;
    const detail = (await messages("read", { message_ref: found[0]!.message_ref })) as { message: { text: string } };
    expect(detail.message.text.length).toBe(1024 * 1024);
    expect(detail.message).toMatchObject({ truncated: true });
  }, 15_000);

  it("records many skipped messages in one write", async () => {
    for (let uid = 1; uid <= 100; uid += 1) mailbox.messages.set(uid, { source: plain("large"), size: 60 * 1024 * 1024 });
    const { provider } = setup();
    const batches: GatewayAuditEvent[][] = [];
    const gateway = new HostMailGateway({
      providers: [provider],
      audit: () => {
        throw new Error("wrote one record at a time");
      },
      auditAll: (events) => {
        batches.push(events);
      },
    });
    await gateway.callTool(principal, "messages", { action: "search", grant_id: "mailbox-1", query: "ALL", limit: 100 });
    expect(batches.map((batch) => batch.length)).toEqual([101]);
  });

  it.each(["read", "download"])("does not call a message missing when the connection ends during a %s", async (action) => {
    mailbox.messages.set(1, { source: plain("first") });
    const { messages, provider } = setup();
    const { messages: found } = (await messages("search")) as unknown as SearchResult;
    const messageRef = found[0]!.message_ref;
    const attempt = () => action === "read"
      ? provider.read({ folder: "INBOX", messageRef })
      : provider.downloadAttachment({
          folder: "INBOX", messageRef,
          attachmentRef: `imap-att1:${Buffer.from(JSON.stringify({ version: 1, messageRef, index: 0 })).toString("base64url")}`,
        });
    mailbox.closeAfterDownloads = 0;
    await expect(attempt()).rejects.toThrow("connection ended");
    mailbox.closeAfterDownloads = Number.POSITIVE_INFINITY;
    mailbox.messages.clear();
    await expect(attempt()).rejects.toThrow("was not found");
  });

  it("returns an agent-readable refusal without downloading or moving when mailbox UIDVALIDITY changes", async () => {
    mailbox.messages.set(1, { source: plain("first") });
    const { messages, provider } = setup();
    const { messages: found } = (await messages("search")) as unknown as SearchResult;
    const messageRef = found[0]!.message_ref;
    const before = mailbox.downloaded.length;
    mailbox.uidValidity = 8n;
    const attachmentRef = `imap-att1:${Buffer.from(JSON.stringify({ version: 1, messageRef, index: 0 })).toString("base64url")}`;
    for (const attempt of [
      () => provider.read({ folder: "INBOX", messageRef }),
      () => provider.downloadAttachment({ folder: "INBOX", messageRef, attachmentRef }),
      () => provider.move({ fromFolder: "INBOX", toFolder: "Archive", messageRef }),
      () => provider.trash({ folder: "INBOX", messageRef }),
    ]) {
      const error = await attempt().catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ReadableRefusal);
      expect(messageForAgents(error)).toContain("identity changed");
    }
    expect(mailbox.downloaded).toHaveLength(before);
    expect(mailbox.moved).toBe(0);
  });

  it("does not inline cid images into HTML or mark a short HTML message as truncated", async () => {
    const inlineImage = Buffer.alloc(900_000, 0x41).toString("base64");
    const source = [
      "From: sender@example.invalid",
      "To: owner@example.invalid",
      "Subject: Inline",
      "Content-Type: multipart/related; boundary=rel",
      "",
      "--rel",
      "Content-Type: text/html",
      "",
      '<p>Short message</p><img src="cid:img1">',
      "--rel",
      "Content-Type: image/png",
      "Content-ID: <img1>",
      "Content-Transfer-Encoding: base64",
      "",
      inlineImage,
      "--rel--",
      "",
    ].join("\r\n");
    const { parser } = setup();
    const parsed = await parser.parse(Buffer.from(source));
    expect(parsed.truncated).toBe(false);
    expect(parsed.htmlTruncated).toBeUndefined();
    expect(parsed.html).toContain('cid:img1');
    expect(parsed.html).not.toContain("data:image/png");
  });

  it("records a search that is refused because the gateway is busy", async () => {
    const { events, messages, provider } = setup();
    vi.spyOn(provider, "search").mockRejectedValue(new UnreadableMessageError("busy"));
    await expect(messages("search")).rejects.toThrow();
    expect(events).toMatchObject([{ action: "messages.search.refused.busy", grantId: "mailbox-1" }]);
  });

  it("says that a read was cut only when the result misses something", async () => {
    const html = `<p>Short</p><!--${"x".repeat(1024 * 1024)}-->`;
    mailbox.messages.set(1, {
      source: `From: sender@example.invalid\r\nContent-Type: multipart/alternative; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nShort\r\n--b\r\nContent-Type: text/html\r\n\r\n${html}\r\n--b--\r\n`,
    });
    const { messages, provider } = setup();
    const { messages: found } = (await messages("search")) as unknown as SearchResult;
    const { message } = (await messages("read", { message_ref: found[0]!.message_ref })) as { message: object };
    expect(message).not.toHaveProperty("truncated");
    // The magic-link check still knows.
    expect(await provider.read({ folder: "INBOX", messageRef: found[0]!.message_ref })).toMatchObject({ htmlTruncated: true });
  });

  it("says that a read was cut when the text comes from only a part of the HTML", async () => {
    const { parser } = setup({ parseTimeoutMs: 20_000 });
    const source = `From: a@example.invalid\r\nContent-Type: text/html\r\n\r\n<!--${"x".repeat(2 ** 24)}--><p>Last</p>`;
    const parsed = await parser.parse(Buffer.from(source), { maxTimeMs: 25_000 });
    expect(parsed.text).not.toContain("Last");
    expect(parsed).toMatchObject({ truncated: true });
  }, 30_000);

  it("limits how many downloads run at once", async () => {
    let active = 0;
    let most = 0;
    const onFetch = async () => {
      active += 1;
      most = Math.max(most, active);
      await new Promise((resolve) => setTimeout(resolve, 20));
      active -= 1;
    };
    mailbox.messages.set(1, { source: plain("first"), onFetch });
    const { messages } = setup();
    await Promise.all(Array.from({ length: 30 }, () => messages("search")));
    expect(most).toBeLessThanOrEqual(6);
  }, 15_000);

  it("limits the total time of one search and reports what it did not reach", async () => {
    for (let uid = 1; uid <= 6; uid += 1) mailbox.messages.set(uid, { source: SLOW });
    const { messages } = setup({ parseTimeoutMs: 700, searchTimeoutMs: 1_500 });
    const started = performance.now();
    const result = (await messages("search")) as unknown as SearchResult;
    expect(performance.now() - started).toBeLessThan(6_000);
    expect(result.skipped).toHaveLength(6);
    expect(new Set(result.skipped!.map((item) => item.reason))).toEqual(new Set(["time_limit"]));
  }, 15_000);

  it("stops a search whose download stalls and keeps what it has", async () => {
    mailbox.messages.set(1, { source: plain("stalled"), size: 9 * 1024 * 1024, onFetch: () => new Promise(() => {}) });
    mailbox.messages.set(2, { source: plain("newest") });
    const { messages } = setup({ searchTimeoutMs: 3_000 });
    expect(await messages("search")).toMatchObject({
      messages: [{ subject: "newest" }],
      skipped: [{ reason: "time_limit" }],
    });
    expect(mailbox.closed).toBe(true);
  }, 15_000);

  it("reports a lost connection as a failed search", async () => {
    mailbox.messages.set(1, { source: plain("first"), dropConnection: true });
    const { events, messages } = setup();
    await expect(messages("search")).rejects.toThrow("read ECONNRESET");
    expect(events).toEqual([]);
    expect(mailbox.unhandledErrors).toBe(0);
  });

  it("runs a bounded number of parsers and refuses work beyond its queue", async () => {
    const { parser } = setup({ maxProcesses: 2, maxQueue: 1, parseTimeoutMs: 1_000 });
    const work = Array.from({ length: 4 }, () => parser.parse(Buffer.from(SLOW)).catch((error: { reason: string }) => error.reason));
    await vi.waitFor(() => expect(parser.running).toBe(2));
    expect(await work[3]).toBe("busy");
    expect(parser.running).toBe(2);
    expect(await Promise.all(work)).toEqual(["time_limit", "time_limit", "time_limit", "busy"]);
    await expect(parser.parse(Buffer.from(plain("after")))).resolves.toMatchObject({ subject: "after" });
  }, 15_000);

  it("replaces a parser process that ended while idle", async () => {
    const { parser } = setup();
    await parser.parse(Buffer.from(plain("before")));
    for (const child of childProcesses()) process.kill(Number(child), "SIGKILL");
    // Without a pause, the gateway has not noticed yet that the process ended.
    await expect(parser.parse(Buffer.from(plain("after")))).resolves.toMatchObject({ subject: "after" });
  });

  it("parses a message near the size limit", async () => {
    const { parser } = setup({ parseTimeoutMs: 20_000 });
    const parsed = await parser.parse(Buffer.from(plain("large", `${"x".repeat(76)}\r\n`.repeat(600_000))), { maxTimeMs: 25_000 });
    expect(parsed).toMatchObject({ subject: "large", truncated: true });
  }, 30_000);

  it("survives a message that exhausts the parser's memory", async () => {
    const { parser } = setup();
    const small = new MessageParser({ maxHeapMb: 64, processUrl: PROCESS });
    parsers.push(small);
    await expect(small.parse(Buffer.from(misbehaving("exhaust")))).rejects.toMatchObject({ message: "message cannot be read" });
    await expect(small.parse(Buffer.from(plain("after")))).resolves.toMatchObject({ subject: "after" });
    await expect(parser.parse(Buffer.from(plain("other")))).resolves.toMatchObject({ subject: "other" });
  }, 15_000);

  it("fails the magic-link flow closed when a message was skipped", async () => {
    mailbox.messages.set(1, { source: plain("Sign in", "https://example.invalid/login") });
    mailbox.messages.set(2, { source: UNPARSEABLE });
    const { events, gateway } = setup();
    await expect(claimMagicLink(gateway)).rejects.toThrow("magic link message correlation failed");
    expect(events.map((event) => event.action)).toEqual(["magic_link.claim.skipped.unparseable"]);
  });

  it("fails the magic-link flow closed when the server leaves a match out", async () => {
    mailbox.messages.set(1, { source: plain("Sign in", "https://example.invalid/login"), omit: "source" });
    mailbox.messages.set(2, { source: plain("Sign in", "https://example.invalid/login") });
    await expect(claimMagicLink(setup().gateway)).rejects.toThrow("magic link message correlation failed");
  });

  it("uses the mail server's arrival time and the parsed sender for magic links", async () => {
    const link = plain("Sign in", "https://example.invalid/login");
    const claimed = async (source: string, arrivedAt?: string) => {
      mailbox.messages.clear();
      mailbox.messages.set(1, { source, ...(arrivedAt ? { arrivedAt } : {}) });
      return claimMagicLink(setup().gateway);
    };
    await expect(claimed(link)).resolves.toMatchObject({ action: "claim" });
    await expect(claimed(link.replace("2026 10:00:00", "2044 10:00:00"), "2026-07-11T09:00:00.000Z")).rejects.toThrow("No matching magic-link message has arrived yet.");
    await expect(claimed(link.replace("From: ", "From: evil@attacker.invalid, Site <").replace("invalid\r\nTo", "invalid>\r\nTo"))).rejects.toThrow("No matching magic-link message has arrived yet.");
  });

  it("claims no link from a message whose HTML was cut, and records a claim that finds the gateway busy", async () => {
    const text = "https://example.invalid/login";
    const source = (filler: number) => `From: "other@example.test" <sender@example.invalid>\r\nTo: owner@example.invalid\r\nContent-Type: multipart/alternative; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\n${text}\r\n--b\r\nContent-Type: text/html\r\n\r\n<a href="${text}">Sign in</a><!--${"x".repeat(filler)}-->\r\n--b--\r\n`;
    mailbox.messages.set(1, { source: source(1024 * 1024) });
    const { events, gateway, provider } = setup();
    await expect(claimMagicLink(gateway)).rejects.toThrow("ambiguous or invalid");
    // A misleading name alone does not stop a claim, because the address is the expected one.
    mailbox.messages.set(1, { source: source(10) });
    await expect(claimMagicLink(gateway)).resolves.toMatchObject({ action: "claim" });
    vi.spyOn(provider, "search").mockRejectedValue(new UnreadableMessageError("busy"));
    await expect(claimMagicLink(gateway)).rejects.toThrow();
    expect(events.at(-1)?.action).toBe("magic_link.claim.refused.busy");
  });

  it("claims nothing for a run that ends while the message is read", async () => {
    mailbox.messages.set(1, { source: plain("Sign in", "https://example.invalid/login") });
    const { gateway } = setup();
    // Ending between search and read skips the read download altogether.
    await expect(claimMagicLink(gateway, () => mailbox.downloaded.length >= 1)).rejects.toThrow("the run has ended");
    expect(mailbox.downloaded).toHaveLength(1);
    mailbox.downloaded = [];
    // The first download belongs to the search, the second to the read.
    await expect(claimMagicLink(gateway, () => mailbox.downloaded.length >= 2)).rejects.toThrow("the run has ended");
    await expect(claimMagicLink(gateway)).resolves.toMatchObject({ action: "claim" });
  });

  it("fails the magic-link flow closed when an address list was cut", async () => {
    const others = Array.from({ length: 900 }, (_, index) => `someone-${index}@example.invalid`).join(",\r\n ");
    const link = plain("Sign in", "https://example.invalid/login");
    mailbox.messages.set(1, { source: link.replace("To: ", `To: ${others},\r\n `) });
    mailbox.messages.set(2, { source: link });
    await expect(claimMagicLink(setup().gateway)).rejects.toThrow("magic link message correlation failed");
  });

  it("ignores pre-request unreadable, oversized, and truncated messages without downloading them", async () => {
    const others = Array.from({ length: 900 }, (_, index) => `someone-${index}@example.invalid`).join(",\r\n ");
    const link = plain("Sign in", "https://example.invalid/login");
    const beforeRequest = "2026-07-11T09:58:59.000Z";
    mailbox.messages.set(1, { source: UNPARSEABLE, arrivedAt: beforeRequest });
    mailbox.messages.set(2, { source: plain("Huge", "x"), size: 30 * 1024 * 1024, arrivedAt: beforeRequest });
    mailbox.messages.set(3, { source: link.replace("To: ", `To: ${others},\r\n `), arrivedAt: beforeRequest });
    mailbox.messages.set(4, { source: link, arrivedAt: "2026-07-11T10:00:00.000Z" });
    // Even older mail is omitted at the IMAP SINCE filter before fact fetching.
    mailbox.messages.set(5, { source: UNPARSEABLE, arrivedAt: "2026-07-01T00:00:00.000Z" });
    const { events, gateway } = setup();
    await expect(claimMagicLink(gateway)).resolves.toMatchObject({ action: "claim" });
    // Only the post-request message (UID 4) was downloaded (once for search, once for read).
    expect(mailbox.downloaded).toEqual([4, 4]);
    expect(events.map((event) => event.action)).toEqual(["magic_link.claim"]);
    expect(mailbox.lastSearchQuery).toEqual({ since: new Date("2026-07-09T09:59:00.000Z") });
  });

  it("clamps the IMAP SINCE bound to current time minus two days for a future request_time", async () => {
    mailbox.messages.set(1, { source: plain("Sign in", "https://example.invalid/login") });
    const { gateway } = setup();
    const beforeCall = Date.now();
    await expect(claimMagicLink(gateway, undefined, "2099-01-01T00:00:00Z")).rejects.toThrow("No matching magic-link message has arrived yet.");
    const afterCall = Date.now();
    const { since } = mailbox.lastSearchQuery as { since: Date };
    expect(since).toBeInstanceOf(Date);
    expect(since.getTime()).toBeGreaterThanOrEqual(beforeCall - 2 * 86_400_000 - 1_000);
    expect(since.getTime()).toBeLessThanOrEqual(afterCall - 2 * 86_400_000 + 1_000);
  });

  it("still fails closed when a skipped message has no arrival time from the server", async () => {
    mailbox.messages.set(1, { source: UNPARSEABLE, omitArrival: true });
    mailbox.messages.set(2, { source: plain("Sign in", "https://example.invalid/login") });
    const { events, gateway } = setup();
    await expect(claimMagicLink(gateway)).rejects.toThrow("magic link message correlation failed");
    expect(events.map((event) => event.action)).toEqual(["magic_link.claim.skipped.unparseable"]);
  });

  it("finds a magic-link match across multiple fact batches even when over 1,000 older messages exist in the SINCE window", async () => {
    const link = plain("Sign in", "https://example.invalid/login");
    const old = plain("Old", "archived");
    // UID 1 is the genuine post-request message (in the final facts batch); UIDs 2..1051 are 1,050 older messages in the SINCE window.
    mailbox.messages.set(1, { source: link, arrivedAt: "2026-07-11T10:00:00.000Z" });
    for (let uid = 2; uid <= 1_051; uid += 1) {
      mailbox.messages.set(uid, { source: old, arrivedAt: "2026-07-11T09:00:00.000Z" });
    }
    const { gateway } = setup();
    await expect(claimMagicLink(gateway)).resolves.toMatchObject({ action: "claim" });
    expect(mailbox.downloaded).toEqual([1, 1]);
  });

  it("rounds arrivedSince down to whole seconds so a same-second arrival matches while one second earlier is ignored", async () => {
    const link = plain("Sign in", "https://example.invalid/login");
    mailbox.messages.set(1, { source: UNPARSEABLE, arrivedAt: "2026-07-11T09:58:59.000Z" });
    mailbox.messages.set(2, { source: link, arrivedAt: "2026-07-11T09:59:00.000Z" });
    const { events, gateway } = setup();
    await expect(claimMagicLink(gateway, undefined, "2026-07-11T09:59:00.750Z")).resolves.toMatchObject({ action: "claim" });
    expect(mailbox.downloaded).toEqual([2, 2]);
    expect(events.map((event) => event.action)).toEqual(["magic_link.claim"]);
  });

  it("fails closed with time_limit skips capped at 100 when arrival-time fact fetching stalls after a genuine match was already selected", async () => {
    const link = plain("Sign in", "https://example.invalid/login");
    const old = plain("Old", "archived");
    // UID 400 (newest, batch 1) is a genuine match; batch 2 (UIDs 200..1) stalls at UID 1 past searchTimeoutMs, leaving >100 unchecked UIDs.
    mailbox.messages.set(1, { source: old, arrivedAt: "2026-07-11T10:00:00.000Z", onFacts: never });
    for (let uid = 2; uid <= 399; uid += 1) {
      mailbox.messages.set(uid, { source: old, arrivedAt: "2026-07-11T09:00:00.000Z" });
    }
    mailbox.messages.set(400, { source: link, arrivedAt: "2026-07-11T10:00:00.000Z" });
    const { events, gateway } = setup({ searchTimeoutMs: 300 });
    await expect(claimMagicLink(gateway)).rejects.toThrow("magic link message correlation failed");
    const timeLimitEvents = events.filter((event) => event.action === "magic_link.claim.skipped.time_limit");
    expect(mailbox.factsFetched).toBe(400);
    expect(timeLimitEvents).toHaveLength(100);
    expect(mailbox.downloaded).toEqual([]);
  });

  it("allows a claim at exactly 20,000 recent-window messages and fails closed with search_limited at 20,001 without fetching facts", async () => {
    const link = plain("Sign in", "https://example.invalid/login");
    const old = plain("Old", "archived");
    mailbox.messages.set(1, { source: link, arrivedAt: "2026-07-11T10:00:00.000Z" });
    const olderEntry: StoredMessage = { source: old, arrivedAt: "2026-07-11T09:00:00.000Z" };
    for (let uid = 2; uid <= 20_000; uid += 1) {
      mailbox.messages.set(uid, olderEntry);
    }
    const exact = setup();
    await expect(claimMagicLink(exact.gateway)).resolves.toMatchObject({ action: "claim" });
    expect(exact.events.map((event) => event.action)).toEqual(["magic_link.claim"]);
    // 20,000 fact fetches during search + 1 during provider.read of the matched candidate.
    expect(mailbox.factsFetched).toBe(20_001);
    expect(mailbox.downloaded).toEqual([1, 1]);

    mailbox.factsFetched = 0;
    mailbox.downloaded = [];
    mailbox.messages.set(20_001, olderEntry);
    const over = setup();
    const error = await claimMagicLink(over.gateway).catch((value) => value);
    expect(error).toBeInstanceOf(ReadableRefusal);
    expect(messageForAgents(error)).toContain("message limit");
    expect(over.events.map((event) => event.action)).toEqual(["magic_link.claim.refused.search_limited"]);
    expect(mailbox.factsFetched).toBe(0);
    expect(mailbox.downloaded).toEqual([]);
  });

  it("allows a claim at exactly 100 post-request messages and fails closed with search_limited at 101", async () => {
    const link = plain("Sign in", "https://example.invalid/login");
    const noise = plain("Noise", "hello").replace("sender@example.invalid", "other@example.invalid");
    mailbox.messages.set(1, { source: link, arrivedAt: "2026-07-11T10:00:00.000Z" });
    const noiseEntry: StoredMessage = { source: noise, arrivedAt: "2026-07-11T10:00:01.000Z" };
    for (let uid = 2; uid <= 100; uid += 1) {
      mailbox.messages.set(uid, noiseEntry);
    }
    const exact = setup();
    await expect(claimMagicLink(exact.gateway)).resolves.toMatchObject({ action: "claim" });
    expect(exact.events.map((event) => event.action)).toEqual(["magic_link.claim"]);

    mailbox.downloaded = [];
    mailbox.messages.set(101, noiseEntry);
    const over = setup();
    const error = await claimMagicLink(over.gateway).catch((value) => value);
    expect(error).toBeInstanceOf(ReadableRefusal);
    expect(messageForAgents(error)).toContain("message limit");
    expect(over.events.map((event) => event.action)).toEqual(["magic_link.claim.refused.search_limited"]);
    expect(mailbox.downloaded).toEqual([]);
  }, 15_000);

  it("refuses to read or reply to an unparseable message, with an audit record", async () => {
    mailbox.messages.set(2, { source: UNPARSEABLE });
    const { events, gateway, messages } = setup();
    const { skipped } = (await messages("search")) as unknown as SearchResult;
    const message_ref = skipped![0]!.message_ref;
    events.length = 0;
    await expect(messages("read", { message_ref })).rejects.toThrow("cannot be read");
    await expect(
      gateway.callTool(principal, "send", { action: "reply", grant_id: "mailbox-1", idempotency_key: "k", body: "x", message_ref }),
    ).rejects.toThrow("cannot be read");
    expect(events.map((event) => event.action)).toEqual([
      "messages.read.refused.unparseable",
      "send.reply.refused.unparseable",
    ]);
  });

  it.each<[string, string, boolean]>([
    ["a mailing list", "List-Id: Synthetic <list.example.invalid>", true],
    ["a mailing list with a folded header", "LIST-ID:\r\n Synthetic\r\n <list.example.invalid>", true],
    ["a message with no return address", "Return-Path: <>", true],
    ["a message with an ordinary return address", "Return-Path: <sender@example.invalid>", false],
    ["an automatic reply", "Auto-Submitted: auto-replied; owner-email=x@example.invalid", true],
    ["an automatic reply with the header twice", "Auto-Submitted: no\r\nAuto-Submitted: auto-generated", true],
    ["a message marked as not automatic", "Auto-Submitted: no", false],
    ["a message marked as not automatic, with a comment", "Auto-Submitted: No (sent by a person)", false],
    ["bulk mail with the header twice", "Precedence: normal\r\nPrecedence: Bulk", true],
    ["junk mail", "Precedence: junk", true],
    ["a message whose empty return address has a space", "Return-Path: < >", true],
    ["a postmaster", "Subject: Notice\r\nFrom: Mail <postmaster@example.invalid>", true],
    ["an out-of-office reply", "X-Autoreply: yes", true],
    ["an automatic answer", "X-Autorespond: yes", true],
    ["a bounce", "Subject: Undelivered\r\nFrom: Mail <MAILER-DAEMON@example.invalid>", true],
    ["an ordinary message", "Subject: Hello", false],
  ])("decides from the real headers whether a reply may go to %s", async (_name, headers, automatic) => {
    const from = headers.includes("From:") ? "" : "From: sender@example.invalid\r\n";
    mailbox.messages.set(5, { source: `${from}${headers}\r\nTo: owner@example.invalid\r\n\r\nx` });
    const { events, gateway, messages, provider } = setup();
    const { messages: found } = (await messages("search")) as unknown as SearchResult;
    const reply = vi.spyOn(provider, "reply").mockResolvedValue({ messageId: "reply-1" });
    const answer = gateway.callTool(principal, "send", {
      action: "reply", grant_id: "mailbox-1", idempotency_key: "reply-0001", body: "x", message_ref: found[0]!.message_ref, to: ["sender@example.invalid"],
    });
    if (automatic) {
      await expect(answer).rejects.toThrow("refused an automatic response target");
      expect(events.at(-1)?.action).toBe("send.reply.refused.automatic");
      // It says so before it asks for a recipient.
      await expect(gateway.callTool(principal, "send", {
        action: "reply", grant_id: "mailbox-1", idempotency_key: "reply-0002", body: "x", message_ref: found[0]!.message_ref,
      })).rejects.toThrow("refused an automatic response target");
    } else await expect(answer).resolves.toMatchObject({ success: true });
    expect(reply).toHaveBeenCalledTimes(automatic ? 0 : 1);
  });

  it("still reads details and downloads attachments through the parser process", async () => {
    mailbox.messages.set(5, {
      source:
        "From: A <sender@example.invalid>\r\nTo: owner@example.invalid\r\nCc: c@example.invalid\r\nSubject: files\r\nMessage-ID: <m@example.invalid>\r\nReferences: <r@example.invalid>\r\nPrecedence: list\r\nDate: Sat, 11 Jul 2026 10:00:00 +0000\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nHello there\r\n--b\r\nContent-Type: text/csv; name=a.csv\r\nContent-Disposition: attachment; filename=a.csv\r\nContent-Transfer-Encoding: base64\r\n\r\nYSxiCg==\r\n--b--\r\n",
    });
    const { messages, provider } = setup();
    const { messages: found } = (await messages("search")) as unknown as SearchResult;
    const messageRef = found[0]!.message_ref;
    const detail = await provider.read({ folder: "INBOX", messageRef });
    expect(detail).toMatchObject({
      from: expect.stringContaining("sender@example.invalid"),
      to: ["owner@example.invalid"],
      cc: ["c@example.invalid"],
      subject: "files",
      messageId: "<m@example.invalid>",
      references: ["<r@example.invalid>"],
      receivedAt: "2026-07-11T10:00:00.000Z",
      autoSubmitted: true,
      attachments: [{ filename: "a.csv", contentType: "text/csv", size: 4 }],
    });
    expect(detail.text).toContain("Hello there");
    const attachment = await provider.downloadAttachment({
      folder: "INBOX",
      messageRef,
      attachmentRef: detail.attachments[0]!.attachmentRef!,
    });
    expect(attachment).toEqual({ filename: "a.csv", contentType: "text/csv", content: Buffer.from("a,b\n") });
    // Only the reference that the gateway gave out counts. Another spelling would be a second copy of the same file.
    const spelling = (reference: string) => {
      const [prefix, body] = [reference.slice(0, reference.lastIndexOf(":") + 1), reference.slice(reference.lastIndexOf(":") + 1)];
      return `${prefix}${Buffer.from(`${Buffer.from(body, "base64url").toString("utf8")} `).toString("base64url")}`;
    };
    await expect(provider.downloadAttachment({
      folder: "INBOX", messageRef, attachmentRef: spelling(detail.attachments[0]!.attachmentRef!),
    })).rejects.toThrow("reference is invalid");
    await expect(provider.read({ folder: "INBOX", messageRef: spelling(messageRef) })).rejects.toThrow("reference is invalid");
  });
});
