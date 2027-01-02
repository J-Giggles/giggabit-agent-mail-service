import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { AccountView } from "./account-manager.js";
import type { PageSettings } from "./operator-access.js";
import { addAccount, addDevice, describeAccounts, pageFiles, reconnect, removeDevice, socketCall } from "./operator-cli.js";

const account: AccountView = {
  id: "main", label: "Main \u001b[2J", address: "owner@example.com", provider: "password", state: "needs_you", reason: "signin_refused", text: "The password is no longer accepted.",
  tested_at: "2026-01-02T03:04:05.000Z", last_sync_at: null, display_name: "", send_as: "owner@example.com", send_as_options: ["owner@example.com"], labels: [], revision: "rev-main-1",
  agents: true, email_manager: false, username: "owner",
  servers: { imap: { host: "mail.example.com", port: 993, implicit_tls: true }, smtp: { host: "mail.example.com", port: 587, implicit_tls: false } },
};

describe("commands of the operator", () => {
  let printed: string;
  let calls: Array<[string, unknown]>;
  let replies: Record<string, Array<Record<string, unknown>>>;
  let answers: Array<string | undefined>;
  let secrets: string[];
  let asked: string[];
  let directory: string;
  const settings: PageSettings = { origin: "https://mail.tailnet.example:45874", word: "blue heron", owner: null, passkeys: [] };
  const saved = () => JSON.parse(readFileSync(pageFiles(directory).settingsPath, "utf8")) as PageSettings;
  const passkey = { id: "abc", public_key: "def", name: "Phone", added_at: "2026-01-02T03:04:05.000Z" };
  const tools = {
    call: async (name: string, body: Record<string, unknown> = {}) => { calls.push([name, body]); return replies[name]?.shift() ?? {}; },
    prompt: {
      ask: async (label: string, fallback?: string) => { asked.push(label); const answer = answers.shift() ?? fallback; if (!answer) throw new Error("no answer"); return answer; },
      askSecret: async (label: string) => { asked.push(label); return secrets.shift()!; },
      close: () => undefined,
    },
    print: (text: string) => { printed += text; },
    wait: async () => undefined,
  };

  beforeEach(() => {
    asked = [];
    [printed, calls, replies, answers, secrets] = ["", [], { "accounts/list": [{ accounts: [account], notices: [] }] }, [], ["PLANTED-secret"]];
    directory = mkdtempSync(join(tmpdir(), "operator-cli-"));
    writeFileSync(pageFiles(directory).settingsPath, JSON.stringify(settings));
  });
  afterEach(() => rmSync(directory, { recursive: true, force: true }));

  it("lists accounts without letting a label control the terminal", () => {
    const text = describeAccounts({ accounts: [account], notices: ["The server mail.example.com isn't answering. 2 accounts are affected."] });
    expect(text).toContain("! The server mail.example.com isn't answering.");
    expect(text).toContain("NEEDS YOU: The password is no longer accepted.");
    expect(text).toContain("2026-01-02 03:04:05 UTC");
    expect(text).not.toContain("\u001b");
    expect(describeAccounts({ accounts: [], notices: [] })).toBe("No accounts are connected.\n");
  });

  it("reconnects with the stored servers as suggestions, and never prints the password", async () => {
    replies["reconnect/password"] = [{ connected: false, text: "The server does not accept this login name and password. Nothing was changed." }];
    expect(await reconnect(tools, "main")).toBe(false);
    expect(calls.at(-1)).toEqual(["reconnect/password", { account: "main", username: "owner", ...account.servers, password: "PLANTED-secret" }]);
    // The question about the servers comes before the one for the password.
    expect(asked).toEqual(["IMAP server", "IMAP port", "IMAP encrypted from the start, yes or no", "SMTP server", "SMTP port", "SMTP encrypted from the start, yes or no", "Login name", "Password or app password"]);
    expect(printed).toContain("If this mailbox has moved to another provider");
    expect(printed).toContain("Nothing was changed.");
    expect(printed).not.toContain("PLANTED");
  });

  it("asks for a server that is not stored, and says what to do with a damaged login", async () => {
    const empty = { host: "", port: 993, implicit_tls: true };
    replies["accounts/list"] = [{ accounts: [{ ...account, reason: "no_server", servers: { imap: empty, smtp: { ...empty, port: 465 } } }], notices: [] }];
    // An empty answer is no server.
    await expect(reconnect(tools, "main")).rejects.toThrow("no answer");
    expect(calls.map(([name]) => name)).toEqual(["accounts/list"]);
    const { servers: _servers, ...damaged } = account;
    replies["accounts/list"] = [{ accounts: [{ ...damaged, reason: "unreadable", text: "The stored login is damaged." }], notices: [] }];
    await expect(reconnect(tools, "main")).rejects.toThrow("The stored login is damaged. Its ID is main.");
  });

  it("says first that a new password will not help while the server is down", async () => {
    const down = { accounts: [{ ...account, state: "unknown", reason: "unreachable" }], notices: [] };
    replies["accounts/list"] = [down, down];
    replies["reconnect/password"] = [{ connected: true, text: "Connected again." }];
    await expect(reconnect(tools, "main")).rejects.toThrow("Nothing was changed.");
    expect(printed).toContain("A new password alone probably won't help.");
    expect(calls.map(([name]) => name)).toEqual(["accounts/list"]);
    answers = ["yes"];
    expect(await reconnect(tools, "main")).toBe(true);
  });

  it("adds an iCloud account with its known servers and a warning about the password", async () => {
    answers = ["icloud", undefined, "synthetic-owner@icloud.com"];
    replies["accounts/add"] = [{ connected: true, text: "The account is connected. No agent may use it yet.", account: "icloud-abcdef" }];
    expect(await addAccount(tools)).toBe(true);
    expect(calls.at(-1)![1]).toMatchObject({ label: "iCloud", imap: { host: "imap.mail.me.com", port: 993 }, smtp: { host: "smtp.mail.me.com", port: 587 } });
    expect(printed).toContain("Never enter your normal Apple password here.");
    expect(printed).toContain("allow-agents icloud-abcdef");
  });

  it("adds a device only after a yes in the terminal", async () => {
    replies["code/register"] = [{ code: "AAAA-BBBB-CCCC" }, { code: "AAAA-BBBB-CCCC" }];
    const pending = { passkey, owner: "1001", device: "phone", person: "operator@example.com" };
    replies.pending = [{}, pending, pending];
    await expect(addDevice(tools, directory)).rejects.toThrow("was not added");
    expect(saved()).toEqual(settings);
    answers = ["yes"];
    await addDevice(tools, directory);
    expect(saved()).toEqual({ ...settings, owner: "1001", passkeys: [passkey] });
    expect(statSync(pageFiles(directory).settingsPath).mode & 0o777).toBe(0o640);
  });

  it("refuses the device of another person", async () => {
    writeFileSync(pageFiles(directory).settingsPath, JSON.stringify({ ...settings, owner: "2002" }));
    replies["code/register"] = [{ code: "AAAA-BBBB-CCCC" }];
    replies.pending = [{ passkey, owner: "1001" }];
    answers = ["yes"];
    await expect(addDevice(tools, directory)).rejects.toThrow("another Tailscale user");
    expect(saved().passkeys).toEqual([]);
  });

  it("saves nothing that the service could not read later", async () => {
    replies["code/register"] = [{ code: "AAAA-BBBB-CCCC" }];
    replies.pending = [{ passkey: { ...passkey, id: "not base64!" }, owner: "x" }];
    answers = ["yes"];
    await expect(addDevice(tools, directory)).rejects.toThrow("Nothing was changed.");
    expect(saved()).toEqual(settings);
  });

  it("removes a device and signs everyone out", async () => {
    writeFileSync(pageFiles(directory).settingsPath, JSON.stringify({ ...settings, owner: "1001", passkeys: [passkey] }));
    answers = ["1"];
    await removeDevice(tools, directory);
    expect(saved().passkeys).toEqual([]);
    expect(calls.at(-1)![0]).toBe("devices/removed");
  });

  it("cleans everything that comes from the service", async () => {
    const path = join(directory, "test.sock");
    const server = createServer((_request, response) => { response.writeHead(409).end(JSON.stringify({ text: "bad \u001b[2J\u202e" })); });
    await new Promise<void>((resolve) => server.listen(path, resolve));
    try {
      await expect(socketCall(path)("accounts/list")).rejects.toThrow(/^bad  \[2J $/);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("says when the service is not there", async () => {
    await expect(socketCall(join(directory, "missing.sock"))("accounts/list")).rejects.toThrow("not running");
  });
});
