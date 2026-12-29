import { describe, expect, it, vi } from "vitest";

import { HostMailGateway, type GatewayAuditEvent } from "./gateway.js";
import { MessageParser } from "./message-parser.js";
import type { MailboxProvider } from "./provider.js";
import { describeSender, recipientAddress, type SenderInfo } from "./recipients.js";

const principal = { tokenId: "token-1", runId: "run-1", nodeId: "node-1", expiresAt: "2026-07-11T18:00:00.000Z" };

function setup(sender?: SenderInfo) {
  const events: GatewayAuditEvent[] = [];
  const reply = vi.fn<NonNullable<MailboxProvider["reply"]>>(async () => ({ messageId: "reply-1" }));
  const send = vi.fn<NonNullable<MailboxProvider["send"]>>(async () => ({ messageId: "send-1" }));
  const createDraft = vi.fn<NonNullable<MailboxProvider["createDraft"]>>(async () => ({ draftRef: "draft-1", folder: "Drafts" }));
  const gateway = new HostMailGateway({
    providers: [{
      grant: { grantId: "mailbox-1", label: "Synthetic", provider: "fake" },
      listFolders: async () => [],
      search: async () => [],
      read: async ({ folder, messageRef }) => ({
        messageRef,
        folder,
        subject: "Synthetic",
        from: "Shown name",
        ...(sender === undefined ? {} : { sender }),
        to: [],
        receivedAt: "2026-07-11T10:00:00.000Z",
        text: "",
        attachments: [],
      }),
      reply,
      send,
      createDraft,
    }],
    audit: (event) => {
      events.push(event);
    },
  });
  const call = (input: Record<string, unknown>) =>
    gateway.callTool(principal, "send", { grant_id: "mailbox-1", idempotency_key: "send-0001", body: "Synthetic", ...input });
  return { call, createDraft, events, reply, send };
}

describe("Reply recipients", () => {
  it.each([
    ["an ordinary sender", { address: "a@example.invalid" }],
    ["an unusual sender", { address: "a@example.invalid", warning: "Confirm it." }],
    ["no clear sender", { warning: "Confirm it." }],
    ["no sender information", undefined],
  ])("never chooses the recipient of a reply to a message with %s", async (_name, sender) => {
    const { call, events, reply } = setup(sender);
    const input = { action: "reply", message_ref: "message-1" };
    const result = await call(input);
    expect(result).toMatchObject({ success: false, outcome: "recipient_needed" });
    expect(result.sender).toEqual(sender);
    expect(reply).not.toHaveBeenCalled();
    expect(events.map((event) => event.action)).toEqual(["send.reply.refused.recipient_needed"]);
    expect(JSON.stringify(events)).not.toContain("a@example.invalid");
    // Nothing was reserved, so the same key works once the caller names a recipient.
    await expect(call({ ...input, to: ["b@example.invalid"] })).resolves.toMatchObject({ success: true });
    expect(reply.mock.calls[0]![0].to).toEqual(["b@example.invalid"]);
  });
});

describe("Sender of a real message", () => {
  it.each<[string, string | Buffer, string | undefined]>([
    ["a plain address", "a@example.invalid", "a@example.invalid"],
    ["an encoded name with a second address", "=?utf-8?Q?b=40example.invalid=2C_x?= <a@example.invalid>", undefined],
    ["a quoted name with a comma and an address", '"b@example.invalid, x" <a@example.invalid>', undefined],
    ["a name that is the address itself", '"a@example.invalid" <a@example.invalid>', "a@example.invalid"],
    ["a name that is almost the address", '"a@example.invalid.two" <a@example.invalid>', undefined],
    ["a name whose address goes on where the real one ends", '"boss@example.invalid" <boss@example.inv>', undefined],
    ["an invisible character in the address of a name", '"b\u200b@example.invalid" <a@example.invalid>', undefined],
    ["a name with one more at sign", '"@boss@example.invalid" <a@example.invalid>', undefined],
    ["the own address after an at sign as the name", '"@a@example.invalid" <a@example.invalid>', "a@example.invalid"],
    ["a name joined to the own address by a vertical bar", '"Jane|a@example.invalid" <a@example.invalid>', "a@example.invalid"],
    ["the own address joined to a word by a vertical bar", '"a@example.invalid|Sales" <a@example.invalid>', "a@example.invalid"],
    ["another address joined to the own one by a vertical bar", '"a@example.invalid|boss@example.invalid" <a@example.invalid>', undefined],
    ["a vertical bar that passes for a letter in another address", '"boss@examp|e.invalid" <a@example.invalid>', undefined],
    ["a vertical bar beside the at sign of another address", '"boss@|example.invalid" <a@example.invalid>', undefined],
    ["a vertical bar in the mailbox name", "a|b@example.invalid", "a|b@example.invalid"],
    ["a full-width at sign in a name", '"b\uff20example.invalid" <a@example.invalid>', undefined],
    ["a name with a company after the at sign", '"Login@Example" <a@example.invalid>', "a@example.invalid"],
    ["a name with an at sign that is no address", '"Shop @ Example" <a@example.invalid>', "a@example.invalid"],
    ["a name that turns the text around", "\u202eelpmaxe <a@example.invalid>", undefined],
    ["a comment with an address", "a@example.invalid (b@example.invalid)", undefined],
    ["a non-ASCII name and domain", "J\u00fcrgen <a@ex\u00e4mple.invalid>", "a@xn--exmple-cua.invalid"],
    ["two addresses", "a@example.invalid, b@example.invalid", undefined],
    ["two From lines", "a@example.invalid\r\nFrom: b@example.invalid", undefined],
    ["two senders, then one more line", "a@example.invalid, b@example.invalid\r\nFrom: c@example.invalid", undefined],
    ["a byte that is not UTF-8", Buffer.from("j\xfcrgen@one.invalid", "latin1"), undefined],
    ["a second From line after a bare carriage return", "a@one.invalid\rFrom: b@two.invalid", undefined],
    ["a second From line with a null byte", "a@one.invalid\r\nFrom\0: b@two.invalid", undefined],
    ["a second From line with a space", "a@one.invalid\r\nFrom : b@two.invalid", undefined],
    ["a group", "team: a@example.invalid, b@example.invalid;", undefined],
    ["a second address inside a quoted name", '"x\\" <b@example.invalid>, \\"y" <a@example.invalid>', undefined],
    ["encoded text that hides two addresses", "=?utf-8?Q?a=40example.invalid=2Cb=40example.invalid?=", undefined],
    ["an invisible character", "a\u200b@example.invalid", undefined],
    ["a folded name", "Jane\r\n Doe <a@example.invalid>", "a@example.invalid"],
    ["a comment before the address", "Jane (Sales) <a@example.invalid>", "a@example.invalid"],
    ["the address as its own name", "a@example.invalid <a@example.invalid>", "a@example.invalid"],
    ["another address as an unquoted name", "b@example.invalid <a@example.invalid>", undefined],
    ["an unquoted label", "Jane Doe [EXT] <a@example.invalid>", "a@example.invalid"],
    ["capital letters in the domain", "a@Example.INVALID", "a@example.invalid"],
    ["an encoded domain", "a@xn--exmple-cua.invalid", "a@xn--exmple-cua.invalid"],
    ["an encoded domain as its own name", '"a@xn--exmple-cua.invalid" <a@ex\u00e4mple.invalid>', "a@xn--exmple-cua.invalid"],
    ["a name joined to an encoded own address", '"Jane|a@xn--exmple-cua.invalid" <a@xn--exmple-cua.invalid>', "a@xn--exmple-cua.invalid"],
    ["another encoded domain in the name", '"b@xn--exmple-cua.invalid" <a@xn--exmple-cua.invalid>', undefined],
    ["a distinct encoded domain in the name", '"a@xn--bcher-kva.invalid" <a@xn--exmple-cua.invalid>', undefined],
    ["an ASCII lookalike in the name of an encoded domain", '"a@example.invalid" <a@xn--exmple-cua.invalid>', undefined],
    ["a nested comment", '"Real" (x (y) <evil@two.invalid>) <real@one.invalid>', undefined],
    ["an escaped parenthesis in a comment", "Real (x \\) <evil@two.invalid>) <real@one.invalid>", undefined],
    ["a comment that hides more of the domain", "real@one.invalid(\\).evil.invalid x)", undefined],
    ["a comment that hides a second sender", '<u1@h1.invalid>(\\)"\\\\]), <u2@h2.invalid>', undefined],
    ["an encoded domain that decodes to another one", "a@xn--bankinvalid-7e3j", undefined],
    ["an encoded domain that does not survive decoding", "a@xn--b-5da", undefined],
    ["a path after the domain", "a@evil.invalid/one.invalid", undefined],
    ["an escaped dot", "a@evil%2einvalid", undefined],
    ["a number as the domain", "a@0x7f000001", undefined],
    ["an address as the domain", "a@127.0.0.1", undefined],
    ["a quote that ends the name early", '"evil@two.invalid\\" (via Real" <real@one.invalid>', undefined],
    ["a name that ends in a backslash before a second sender", '"x\\\\" <real@one.invalid>, "\\"" <evil@two.invalid>', undefined],
    ["quotes as names around three senders", '"\\"" <a@one.invalid>, b@one.invalid, "\\"" <evil@two.invalid>', undefined],
    ["an encoded name that looks like an address", "=?utf-8?Q?=22evil=40two.invalid?=", undefined],
    ["a quote in an ordinary name", '"6\\" pipe" <real@one.invalid>', "real@one.invalid"],
    ["a handle in an ordinary name", '"J \\"@jane\\" D" <real@one.invalid>', "real@one.invalid"],
    ["a space in the mailbox name", 'From: "a b"@two.invalid', undefined],
    ["a variation selector in the domain", "a@o\ufe0fne.invalid", undefined],
    ["full-width letters in the domain", "a@\uff4fne.invalid", undefined],
    ["a filler character", "a\u3164@one.invalid", undefined],
    ["an address beside a name without one", "real@one.invalid, Someone", undefined],
  ])("reads %s", async (_name, from, expected) => {
    const parser = new MessageParser();
    try {
      const parsed = await parser.parse(Buffer.concat([Buffer.from("From: "), Buffer.from(from as string), Buffer.from("\r\nSubject: x\r\n\r\nx")]));
      const sender = describeSender(parsed.fromLine, parsed.sender, parsed.from);
      if (expected) expect(sender).toEqual({ address: expected });
      else expect(sender.warning).toContain("Confirm");
    } finally {
      await parser.close();
    }
  });
});

describe("Sender of a message whose first line is malformed", () => {
  it("warns when the parser dropped a From line", async () => {
    const parser = new MessageParser();
    try {
      const parsed = await parser.parse(Buffer.from("From : a@one.invalid\r\nFrom: b@two.invalid\r\n\r\nx"));
      expect(describeSender(parsed.fromLine, parsed.sender).warning).toContain("Confirm");
    } finally {
      await parser.close();
    }
  });
});

describe("Recipient entries", () => {
  it("sends to the bare addresses it counted", async () => {
    const { call, send } = setup();
    const input = { to: ['"b@example.invalid, x" <a@example.invalid>'], cc: ["C <c@example.invalid>"], subject: "Synthetic" };
    await call({ ...input, action: "new" });
    expect(send.mock.calls[0]![0]).toMatchObject({ to: ["a@example.invalid"], cc: ["c@example.invalid"], bcc: [] });
  });

  it.each(["to", "cc", "bcc"])("refuses a %s entry that is not exactly one address", async (field) => {
    for (const entry of [
      "a@example.invalid, b@example.invalid",
      "a@example.invalid; b@example.invalid",
      "team: a@example.invalid, b@example.invalid;",
      "a@example.invalid\r\nBcc: b@example.invalid",
      "<a@example.invalid> <b@example.invalid>",
      "not an address",
      '"evil@two.invalid" (via Real" <real@one.invalid>',
      '"x\\" <real@one.invalid>, """ <evil@two.invalid>',
      '""" <a@one.invalid>, b@one.invalid, """ <evil@two.invalid>',
      'a@example.invalid <b@example.invalid>',
      "a@o\ufe0fne.invalid",
      "\u00fc@xn--ab-su3n",
      "a@evil.invalid?one.invalid",
      `${"a".repeat(2_000)}@example.invalid`,
    ]) {
      const { call, createDraft, reply, send } = setup();
      const input = { to: ["ok@example.invalid"], subject: "Synthetic", [field]: [entry] };
      for (const action of ["new", "draft"]) await expect(call({ ...input, action })).rejects.toThrow("exactly one address");
      await expect(call({ ...input, action: "reply", message_ref: "message-1" })).rejects.toThrow("exactly one address");
      expect([send, reply, createDraft].every((method) => method.mock.calls.length === 0)).toBe(true);
    }
  });

  it("refuses a hostile entry quickly", () => {
    const started = performance.now();
    for (const entry of [`${" ".repeat(999)}<`, `<${" ".repeat(999)}`, `"${"\\".repeat(998)}`, `${"(".repeat(999)}>`, `${"a ".repeat(499)}<`]) {
      for (let round = 0; round < 100; round += 1) {
        expect(recipientAddress(entry)).toBeUndefined();
        expect(describeSender(entry, "a@example.invalid").warning).toBeDefined();
      }
    }
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("counts every recipient against the limit", async () => {
    const { call, send } = setup();
    const list = (count: number) => Array.from({ length: count }, (_, index) => `"Name, ${index}" <u${index}@example.invalid>`);
    await expect(call({ action: "new", subject: "x", to: list(26) })).rejects.toThrow("recipient limit");
    await expect(call({ action: "new", subject: "x", to: list(25) })).resolves.toMatchObject({ success: true });
    expect(send).toHaveBeenCalledTimes(1);
  });
});
