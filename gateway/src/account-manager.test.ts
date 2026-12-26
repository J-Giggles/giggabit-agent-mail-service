import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AccountManager, isOwnAddress, ManagerError, settleAccounts, type PasswordLogin } from "./account-manager.js";
import { AccountStore, openAccountStore } from "./account-store.js";
import type { CheckReason } from "./connection-check.js";
import type { GatewayAuditEvent } from "./gateway.js";
import type { MailboxConnection } from "./imap-smtp-provider.js";
import { VaultMailboxConnectionSource } from "./oauth-connection-source.js";
import { CredentialVault, type MailboxSecret } from "./vault.js";

const OPERATOR = { id: "operator:test", nodeId: "node-phone" };
const LIMITS = { perMinute: 2, perHour: 3, perDay: 4, maxRecipients: 1 };
const HOST = "mail.example.com";

function passwordSecret(user: string, host = HOST): MailboxSecret {
  return {
    mailboxAddress: `${user}@example.com`, username: `${user}@example.com`, outboundLimits: LIMITS,
    imap: { host, port: 993, secure: true }, smtp: { host, port: 465, secure: true }, auth: { type: "password", password: "PLANTED-old" },
  };
}
function oauthSecret(provider: "google" | "microsoft"): MailboxSecret {
  return {
    mailboxAddress: "owner@example.com", username: "owner@example.com", outboundLimits: LIMITS,
    imap: { host: `imap.${provider}.example`, port: 993, secure: true }, smtp: { host: `smtp.${provider}.example`, port: 465, secure: true },
    auth: {
      type: "oauth2", clientId: "client", refreshToken: "PLANTED-old-refresh", ...(provider === "google" ? { clientSecret: "PLANTED-client-secret" } : {}),
      tokenEndpoint: provider === "google" ? "https://oauth2.googleapis.com/token" : "https://login.microsoftonline.com/consumers/oauth2/v2.0/token",
    },
  };
}
const login = (password = "PLANTED-new", host = HOST): PasswordLogin => ({
  imap: { host, port: 993, implicit_tls: true }, smtp: { host, port: 587, implicit_tls: false }, password,
});

describe("accounts of the operator", () => {
  let directory: string;
  let vault: CredentialVault;
  let closed: CredentialVault;
  let switched: Array<[string, boolean]>;
  let store: AccountStore;
  let events: GatewayAuditEvent[];
  let tried: MailboxConnection[];
  let result: CheckReason | ((connection: MailboxConnection) => CheckReason);
  let answers: Array<(url: string, form: URLSearchParams) => { status?: number; body: unknown }>;
  let time: number;
  let addresses: string[];
  let connections: VaultMailboxConnectionSource;
  let manager: AccountManager;

  const request = (async (url: string | URL, init?: RequestInit) => {
    const answer = answers.shift();
    if (!answer) throw new Error("PLANTED unexpected request");
    const { status = 200, body } = answer(String(url), init?.body as URLSearchParams);
    return Response.json(body, { status });
  }) as typeof fetch;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "accounts-"));
    vault = new CredentialVault({ databasePath: join(directory, "vault.sqlite"), masterKey: Buffer.alloc(32, 7) });
    vault.put({ grantId: "one", label: "First", provider: "imap-smtp", secret: passwordSecret("one") });
    vault.put({ grantId: "two", label: "Second", provider: "imap-smtp", secret: passwordSecret("two") });
    vault.put({ grantId: "goo", label: "Google", provider: "google-oauth", secret: oauthSecret("google") });
    vault.put({ grantId: "mic", label: "Microsoft", provider: "microsoft-oauth", secret: oauthSecret("microsoft") });
    store = new AccountStore(join(directory, "accounts.sqlite"));
    [events, tried, answers, result, time, switched] = [[], [], [], "works", Date.now(), []];
    addresses = ["203.0.113.5"];
    closed = new CredentialVault({ databasePath: join(directory, "closed.sqlite"), masterKey: Buffer.alloc(32, 7) });
    connections = new VaultMailboxConnectionSource({ vault, fetch: request });
    manager = new AccountManager({
      vault, connections, store, closed: { vault: closed, connections: new VaultMailboxConnectionSource({ vault: closed }) },
      resolve: async () => addresses,
      onAgents: (id, allowed) => { switched.push([id, allowed]); }, audit: (event) => { events.push(event); }, now: () => time,
      check: async (connection) => { tried.push(connection); return typeof result === "function" ? result(connection) : result; },
    });
  });
  afterEach(() => {
    store.close();
    closed.close();
    vault.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const view = (id: string) => manager.list().accounts.find((account) => account.id === id)!;
  const problem = (work: () => unknown) => Promise.resolve().then(work).then(() => "none", (error: unknown) => (error as ManagerError).problem);

  it("lists every account with its last real test, and nothing secret", async () => {
    expect(view("one")).toMatchObject({ label: "First", address: "one@example.com", provider: "password", state: "unknown", reason: "not_tested", tested_at: null });
    result = "signin_refused";
    await manager.test("one", OPERATOR);
    expect(view("one")).toMatchObject({ state: "needs_you", text: "The password is no longer accepted.", tested_at: new Date(time).toISOString() });
    expect(JSON.stringify(manager.list())).not.toContain("PLANTED");
    expect(events.at(-1)).toMatchObject({ runId: "operator:test", nodeId: "node-phone", grantId: "one", action: "accounts.test.signin_refused" });
  });

  it("reports one broken server once, instead of asking for every password", async () => {
    result = "unreachable";
    await manager.testAll(OPERATOR);
    expect(manager.list().notices).toEqual([`The server ${HOST} isn't answering. 2 accounts are affected. Their passwords are probably fine. If the mailboxes have moved to another provider, reconnect them with its servers.`]);
    // A fault of the server for sending is not one of the server for reading, whose name the notice has.
    result = "sending_certificate";
    time += 60_000;
    await manager.testAll(OPERATOR);
    expect(manager.list().notices).toEqual([]);
    time += 60_000;
    result = "signin_refused";
    await manager.test("one", OPERATOR);
    await manager.test("two", OPERATOR);
    expect(manager.list().notices[0]).toContain("refuses the password of 2 accounts");
  });

  it("reconnects with a tested password, and keeps ID, label, address, and limits", async () => {
    const before = vault.list().find((grant) => grant.grantId === "one")!;
    expect(await manager.reconnectPassword("one", login(), OPERATOR)).toEqual({ connected: true, text: "Connected again. Reading and sending both work." });
    expect(tried[0]).toMatchObject({ username: "one@example.com", password: "PLANTED-new", smtp: { port: 587, secure: false } });
    expect(vault.get("one")).toEqual({
      ...passwordSecret("one"), smtp: { host: HOST, port: 587, secure: false }, auth: { type: "password", password: "PLANTED-new" },
    });
    expect(vault.list().find((grant) => grant.grantId === "one")).toMatchObject({ label: before.label, provider: before.provider, createdAt: before.createdAt });
    // The running service uses it at once.
    expect((await connections.getConnection("one")).password).toBe("PLANTED-new");
    expect(view("one").state).toBe("works");
  });

  it("changes nothing when the test fails", async () => {
    for (const reason of ["signin_refused", "sending_refused", "sending_unreachable", "certificate"] as const) {
      result = reason;
      time += 60_000;
      const answer = await manager.reconnectPassword("one", login(), OPERATOR);
      expect(answer.connected).toBe(false);
      expect(answer.text).toContain("Nothing was changed.");
      expect(vault.get("one")).toEqual(passwordSecret("one"));
    }
    expect(JSON.stringify(events)).not.toMatch(/PLANTED|example\.com/);
    for (const reason of ["unreachable", "no_such_server", "not_encrypted", "asked_to_wait", "other"] as const) {
      result = reason;
      time += 16 * 60_000;
      expect(await manager.reconnectPassword("one", login(), OPERATOR)).toMatchObject({ connected: false, text: expect.stringContaining("Nothing was changed.") });
      expect(vault.get("one")).toEqual(passwordSecret("one"));
    }
  });

  it("sends the password only to the servers that the operator confirmed, and keeps them", async () => {
    const moved = (username?: string): PasswordLogin => ({ ...login("PLANTED-new", "mail.new.example"), ...(username ? { username } : {}) });
    expect(view("one")).toMatchObject({ servers: { imap: { host: HOST }, smtp: { host: HOST } }, username: "one@example.com" });
    result = (connection) => (connection.username === "box-1" ? "works" : "signin_refused");
    expect(await manager.reconnectPassword("one", moved(), OPERATOR)).toMatchObject({ connected: false });
    expect(vault.get("one")).toEqual(passwordSecret("one"));
    time += 60_000;
    expect(await manager.reconnectPassword("one", moved(" box-1 "), OPERATOR)).toMatchObject({ connected: true });
    expect(tried.flatMap(({ imap, smtp }) => [imap.host, smtp.host])).toEqual(Array(4).fill("mail.new.example"));
    expect(vault.get("one")).toMatchObject({ mailboxAddress: "one@example.com", username: "box-1", imap: { host: "mail.new.example" }, smtp: { host: "mail.new.example" }, outboundLimits: LIMITS });
    for (const name of [" ", "a\nb", "x".repeat(255)]) expect(await problem(() => manager.reconnectPassword("one", { ...moved(), username: name }, OPERATOR)), name).toBe("invalid_username");
  });

  it("keeps the other name for sending only with the same server and login name", async () => {
    const sender = () => vault.get("one")!.smtpUsername;
    for (const [change, expected] of [[login(), "for-sending"], [login("PLANTED-new", "mail.new.example"), undefined], [{ ...login(), username: "another" }, undefined]] as const) {
      vault.put({ grantId: "one", label: "First", provider: "imap-smtp", secret: { ...passwordSecret("one"), smtpUsername: "for-sending" } });
      expect(await manager.reconnectPassword("one", change, OPERATOR)).toMatchObject({ connected: true });
      expect([sender(), tried.at(-1)!.smtpUsername]).toEqual([expected, expected]);
      time += 60_000;
    }
  });

  it("asks for a server that is not stored, and never guesses one", async () => {
    const { smtp: _smtp, ...withoutSending } = passwordSecret("one");
    vault.put({ grantId: "one", label: "First", provider: "imap-smtp", secret: withoutSending });
    expect(view("one")).toMatchObject({
      state: "needs_you", reason: "no_server", text: expect.stringContaining("is not stored"), address: "one@example.com",
      servers: { imap: { host: HOST, port: 993, implicit_tls: true }, smtp: { host: "" } },
    });
    expect(await problem(() => manager.test("one", OPERATOR))).toBe("no_server");
    expect(await problem(() => manager.reconnectPassword("one", { ...login(), smtp: { host: "", port: 465, implicit_tls: true } }, OPERATOR))).toBe("invalid_server");
    expect(tried).toEqual([]);
    expect(await manager.reconnectPassword("one", login(), OPERATOR)).toMatchObject({ connected: true });
    expect(view("one")).toMatchObject({ state: "works", servers: { smtp: { host: HOST } } });
    vault.put({ grantId: "two", label: "Second", provider: "imap-smtp", secret: { mailboxAddress: "two@example.com" } });
    expect(view("two")).toMatchObject({ reason: "unreadable" });
    expect(view("two")).not.toHaveProperty("servers");
  });

  it("marks an account whose stored server only the admin command accepts", () => {
    for (const host of ["localhost", "127.0.0.1", "203.0.113.7"]) {
      vault.put({ grantId: "one", label: "First", provider: "imap-smtp", secret: passwordSecret("one", host) });
      expect(view("one"), host).toMatchObject({ local_server: true, servers: { imap: { host } } });
    }
    expect(view("two")).not.toHaveProperty("local_server");
    expect(view("goo")).not.toHaveProperty("local_server");
  });

  it("refuses servers on this machine and incomplete forms, before anything is sent", async () => {
    for (const host of ["localhost", "127.0.0.1", "::1", "a.localhost", "10.0.0.1", "box.local", "mail", "2130706433", "mail.example.com/x", "", "x@mail.example.com"]) {
      expect(await problem(() => manager.reconnectPassword("one", login("x", host), OPERATOR)), host).toBe("invalid_server");
    }
    expect(await problem(() => manager.reconnectPassword("one", login(""), OPERATOR))).toBe("password_missing");
    expect(await problem(() => manager.reconnectPassword("goo", login(), OPERATOR))).toBe("wrong_kind");
    expect(await problem(() => manager.reconnectPassword("none", login(), OPERATOR))).toBe("unknown_account");
    expect(tried).toEqual([]);
  });

  it("refuses a name that leads to this machine", async () => {
    const interfaces = () => {
      // The rules of the service's unit forbid this list, and the tests also run under them.
      try { return networkInterfaces(); } catch { return {}; }
    };
    const here = Object.values(interfaces()).flatMap((item) => item ?? []).filter(({ address }) => !address.startsWith("fe80")).map(({ address }) => address);
    for (const own of [...here, "127.0.0.1", "127.8.8.8", "::1", "0.0.0.0", "169.254.1.1", "fe80::1"]) {
      addresses = ["203.0.113.5", own];
      expect(await problem(() => manager.reconnectPassword("one", login(), OPERATOR)), own).toBe("invalid_server");
    }
    expect(tried).toEqual([]);
    for (const address of here) expect(await isOwnAddress(address.split("%")[0]!), address).toBe(true);
    for (const address of ["203.0.113.5", "192.0.2.1", "2001:db8::1"]) expect(await isOwnAddress(address), address).toBe(false);
  });

  it("limits sign-ins for an account and for a host", async () => {
    result = "signin_refused";
    await manager.test("one", OPERATOR);
    expect(await problem(() => manager.test("one", OPERATOR))).toBe("too_soon");
    for (let attempt = 1; attempt < 6; attempt += 1) { time += 11_000; await manager.test("one", OPERATOR); }
    time += 11_000;
    expect(await problem(() => manager.reconnectPassword("one", login(), OPERATOR))).toBe("too_many");
    for (let attempt = 0; attempt < 6; attempt += 1) { time += 11_000; await manager.test("two", OPERATOR); }
    vault.put({ grantId: "three", label: "Third", provider: "imap-smtp", secret: passwordSecret("three") });
    expect(await problem(() => manager.test("three", OPERATOR))).toBe("too_many");
    expect(tried).toHaveLength(12);
    time += 16 * 60_000;
    expect(await problem(() => manager.test("three", OPERATOR))).toBe("none");
  });

  it("does not run two sign-ins of one account at once", async () => {
    const both = await Promise.all([problem(() => manager.reconnectPassword("one", login("PLANTED-a"), OPERATOR)), problem(() => manager.reconnectPassword("one", login("PLANTED-b"), OPERATOR))]);
    expect(both).toEqual(["none", "too_soon"]);
  });

  it("does not let a token renewal overwrite a login that was replaced meanwhile", async () => {
    answers.push(() => {
      const secret = vault.get("goo")!;
      vault.put({ grantId: "goo", label: "Google", provider: "google-oauth", secret: { ...secret, auth: { ...(secret.auth as object), refreshToken: "PLANTED-replaced" } } });
      return { body: { access_token: "a", expires_in: 3600, refresh_token: "PLANTED-renewed-old" } };
    });
    await expect(connections.getConnection("goo")).rejects.toThrow("replaced meanwhile");
    expect(vault.get("goo")!.auth).toMatchObject({ refreshToken: "PLANTED-replaced" });
  });

  it("keeps a renewed token when the account moves meanwhile, and lets a test join a renewal", async () => {
    const source = new VaultMailboxConnectionSource({ vault, other: closed, fetch: request });
    answers.push(() => {
      manager.setAgents("goo", false, OPERATOR);
      return { body: { access_token: "a", expires_in: 3600, refresh_token: "PLANTED-renewed" } };
    });
    await expect(source.getConnection("goo")).rejects.toThrow("replaced meanwhile");
    expect([vault.get("goo"), closed.get("goo")!.auth]).toMatchObject([null, { refreshToken: "PLANTED-renewed" }]);

    answers.push(() => ({ body: { access_token: "b", expires_in: 3600, refresh_token: "PLANTED-mic" } }));
    const first = source.getConnection("mic");
    source.renewNext("mic");
    expect((await Promise.all([first, source.getConnection("mic")])).map((connection) => connection.accessToken)).toEqual(["b", "b"]);
  });

  it("replaces damaged results, and nothing else", () => {
    const path = join(directory, "results.sqlite");
    const results = openAccountStore(path);
    // Long names fill several pages with few entries.
    for (let index = 0; index < 40; index += 1) results.saveCheck(`account-${index}-${"x".repeat(300)}`, { reason: "works", testedAt: "2026-01-01T00:00:00.000Z" });
    results.close();
    const whole = readFileSync(path);
    openAccountStore(path).close();
    expect(readFileSync(path).equals(whole)).toBe(true);
    for (const damaged of [Buffer.from("garbage".repeat(1_000)), Buffer.concat([whole.subarray(0, 8_192), Buffer.alloc(4_096, 0xff), whole.subarray(12_288)])]) {
      writeFileSync(path, damaged);
      const fresh = openAccountStore(path);
      expect(fresh.check(`account-1-${"x".repeat(300)}`)).toBeUndefined();
      fresh.keepOnly([]);
      fresh.close();
    }
  });

  it("names an ended sign-in and a refused registration", async () => {
    for (const [error, status, state, text] of [
      ["invalid_grant", 400, "needs_you", "expired or was withdrawn"], ["invalid_client", 401, "needs_you", "app registration"], ["x", 503, "unknown", "can't be reached"],
    ] as const) {
      time += 60_000;
      answers.push(() => ({ status, body: { error, error_description: "PLANTED owner@example.com" } }));
      await manager.test("goo", OPERATOR);
      expect(view("goo").state).toBe(state);
      expect(view("goo").text).toContain(text);
    }
    expect(tried).toEqual([]);
  });

  describe("adding an account", () => {
    const account = (change: Record<string, unknown> = {}) => ({ ...login(), label: "My mail", address: "new@example.com", ...change });
    const added = () => manager.list().accounts.find((item) => item.address.startsWith("new@"));

    it("tests it, saves it out of the reach of agents, and opens it only on request", async () => {
      const answer = await manager.add(account(), OPERATOR);
      expect(answer).toMatchObject({ connected: true, text: "The account is connected. No agent may use it yet.", account: expect.stringMatching(/^my-mail-[0-9a-f]{6}$/) });
      const id = answer.account!;
      expect(added()).toMatchObject({ id, state: "works", agents: false });
      expect(view("one").agents).toBe(true);
      // The vault holds only what agents may use, whatever version reads it.
      expect(vault.get(id)).toBeNull();
      expect(switched).toEqual([]);
      time += 60_000;
      await manager.test(id, OPERATOR);
      expect((await manager.reconnectPassword(id, login("PLANTED-later"), OPERATOR).catch((error: ManagerError) => error)) instanceof ManagerError).toBe(true);

      await manager.setAgents(id, true, OPERATOR);
      expect([closed.get(id), switched]).toEqual([null, [[id, true]]]);
      expect(vault.get(id)).toMatchObject({ mailboxAddress: "new@example.com", outboundLimits: { perMinute: 10, maxRecipients: 25 } });
      await manager.setAgents(id, false, OPERATOR);
      expect([vault.get(id), switched.at(-1), added()!.agents]).toEqual([null, [id, false], false]);
      expect(events.map((event) => event.action)).toEqual(["accounts.add.saved", "accounts.test.works", "accounts.agents.allowed", "accounts.agents.stopped"]);
      expect(JSON.stringify(events)).not.toMatch(/PLANTED|example\.com/);
    });

    it("saves nothing that does not work, is incomplete, or is there already", async () => {
      result = "signin_refused";
      expect(await manager.add(account(), OPERATOR)).toMatchObject({ connected: false, text: expect.stringContaining("Nothing was saved.") });
      expect(events.at(-1)).toMatchObject({ grantId: "new", action: "accounts.add.failed.signin_refused" });
      result = "works";
      for (const [change, expected] of [
        [{ address: "new" }, "invalid_address"], [{ address: "a@example.com\r\nX: 1" }, "invalid_address"], [{ label: " " }, "invalid_address"], [{ label: "a\u202eb" }, "invalid_address"],
        [{ password: "" }, "password_missing"], [{ imap: { host: "localhost", port: 993, implicit_tls: true } }, "invalid_server"], [{ address: "ONE@example.com" }, "exists"],
      ] as const) expect(await problem(() => manager.add(account(change), OPERATOR)), JSON.stringify(change)).toBe(expected);
      expect([closed.list(), vault.list().length]).toEqual([[], 4]);
    });

    it("finds the login names that iCloud wants", async () => {
      const icloud = account({ address: "synthetic-new@icloud.com", imap: { host: "imap.mail.me.com", port: 993, implicit_tls: true }, smtp: { host: "smtp.mail.me.com", port: 587, implicit_tls: false } });
      result = (connection) => (connection.username.includes("@") ? "works" : "signin_refused");
      expect((await manager.add(icloud, OPERATOR)).connected).toBe(true);
      expect(tried.map(({ username, smtpUsername }) => [username, smtpUsername])).toEqual([["synthetic-new", "synthetic-new@icloud.com"], ["synthetic-new@icloud.com", undefined]]);
      result = "works";
      const other = await manager.add({ ...icloud, address: "synthetic-newer@icloud.com" }, OPERATOR);
      expect(closed.get(other.account!)).toMatchObject({ username: "synthetic-newer", smtpUsername: "synthetic-newer@icloud.com" });
    });

    it("keeps what the operator wanted last after a stop in the middle of a move", () => {
      const at = (iso: string, name: string) => new CredentialVault({ databasePath: join(directory, name), masterKey: Buffer.alloc(32, 7), now: () => new Date(iso) });
      for (const [openAt, closedAt, stays] of [
        ["2026-01-01T00:00:00.000Z", "2026-01-01T00:00:01.000Z", "closed"],
        ["2026-01-01T00:00:01.000Z", "2026-01-01T00:00:00.000Z", "open"],
        ["2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", "closed"],
      ] as const) {
        const [first, second] = [at(openAt, "first.sqlite"), at(closedAt, "second.sqlite")];
        for (const shelf of [first, second]) shelf.put({ grantId: "x", label: "X", provider: "imap-smtp", secret: passwordSecret("x") });
        settleAccounts(first, second);
        expect([first.list().length, second.list().length]).toEqual(stays === "open" ? [1, 0] : [0, 1]);
        for (const shelf of [first, second]) { shelf.revoke("x"); shelf.close(); }
      }
    });

    it("stays closed after a stop in the middle, also when the clock went back", () => {
      const late = new CredentialVault({ databasePath: join(directory, "late.sqlite"), masterKey: Buffer.alloc(32, 7), now: () => new Date("2100-01-01T00:00:00.000Z") });
      late.put({ grantId: "x", label: "X", provider: "imap-smtp", secret: passwordSecret("x") });
      const other = new AccountManager({ vault: late, connections, store, closed: { vault: closed, connections }, audit: () => undefined });
      const revoke = vi.spyOn(late, "revoke").mockImplementation(() => { throw new Error("the service was stopped"); });
      expect(() => other.setAgents("x", false, OPERATOR)).toThrow("the service was stopped");
      revoke.mockRestore();
      expect([late.list().length, closed.list().length]).toEqual([1, 1]);
      settleAccounts(late, closed);
      expect([late.list().length, closed.list()[0]!.updatedAt]).toEqual([0, "2100-01-01T00:00:00.001Z"]);
      late.close();
    });

    it("stops agents at once, also during a test, whose result then does not count", async () => {
      let finish: () => void = () => undefined;
      const slow = new AccountManager({
        vault, connections, store, closed: { vault: closed, connections: new VaultMailboxConnectionSource({ vault: closed }) }, audit: () => undefined,
        onAgents: (id, allowed) => { switched.push([id, allowed]); },
        check: () => new Promise((resolve) => { finish = () => resolve("signin_refused"); }),
      });
      const test = slow.test("one", OPERATOR);
      await new Promise((resolve) => setTimeout(resolve, 5));
      slow.setAgents("one", false, OPERATOR);
      expect([vault.get("one"), switched]).toEqual([null, [["one", false]]]);
      finish();
      await test;
      expect(slow.list().accounts.find((item) => item.id === "one")).toMatchObject({ agents: false, reason: "not_tested" });
    });
  });

  it("shows a damaged login without stopping the list", async () => {
    vault.close();
    vault = new CredentialVault({ databasePath: join(directory, "vault.sqlite"), masterKey: Buffer.alloc(32, 8) });
    const other = new AccountManager({ vault, connections: new VaultMailboxConnectionSource({ vault }), closed: { vault: closed, connections: new VaultMailboxConnectionSource({ vault: closed }) }, store, audit: () => undefined, check: async () => "works" });
    expect(other.list().accounts.every((account) => account.state === "needs_you" && account.text.includes("damaged"))).toBe(true);
    expect(await problem(() => other.reconnectPassword("one", login(), OPERATOR))).toBe("unreadable");
    await expect(other.reconnectPassword("one", login(), OPERATOR)).rejects.toThrow("The stored login is damaged.");
  });
});
