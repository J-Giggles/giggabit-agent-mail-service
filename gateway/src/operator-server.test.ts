import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Script } from "node:vm";

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { AccountManager } from "./account-manager.js";
import { AccountStore } from "./account-store.js";
import { SqliteGatewayAudit } from "./audit.js";
import { checkConnection } from "./connection-check.js";
import { VaultMailboxConnectionSource } from "./oauth-connection-source.js";
import type { PageSettings } from "./operator-access.js";
import { pageFiles, socketCall } from "./operator-cli.js";
import { pageHtml, pageScript, pageStyle } from "./operator-page.js";
import { OperatorDesk, OperatorPageServer, OperatorSocketServer } from "./operator-server.js";
import type { TailnetPerson } from "./tailnet.js";
import { imapServer, smtpServer, SoftwarePasskey, testCertificate, type TestCertificate, type TestMailServer } from "./testing-mail-servers.js";
import { CredentialVault } from "./vault.js";

const NAME = "mail.tailnet.example";
const ORIGIN = `https://${NAME}:45874`;
const OLD = "PLANTED-old-password";
const NEW = "PLANTED-new-password";
const TYPED_WRONG = "PLANTED-wrong-password";

interface Answer { status: number; headers: Record<string, string | string[] | undefined>; text: string; body: Record<string, any> }

describe("the page of the operator", () => {
  let certificate: TestCertificate;
  let directory: string;
  let port: number;
  let desk: OperatorDesk;
  let person: TailnetPerson | undefined;
  let page: OperatorPageServer;
  /** Another address than the one of the page, as from another device. */
  let from: string;
  let socket: OperatorSocketServer;
  let vault: CredentialVault;
  let closed: CredentialVault;
  let audit: SqliteGatewayAudit;
  let store: AccountStore;
  let mail: { imap: TestMailServer; smtp: TestMailServer };
  let time: number;
  let seen: string;
  const phone = new SoftwarePasskey();
  const phonePerson = { nodeId: "node-phone", userId: "1001", device: "phone", person: "operator@example.com" };
  /** What the open page keeps. Without a cookie, it sends nothing. */
  let pageToken: string | undefined;
  const settingsPath = () => pageFiles(directory).settingsPath;
  const settings = (): PageSettings => JSON.parse(readFileSync(settingsPath(), "utf8")) as PageSettings;
  const change = (values: Partial<PageSettings>) => writeFileSync(settingsPath(), JSON.stringify({ ...settings(), ...values }));

  beforeAll(() => { certificate = testCertificate(NAME); });
  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), "operator-page-"));
    const local = testCertificate();
    const accept = (user: string, secret: string) => user === "owner@example.com" && secret === NEW;
    mail = {
      imap: await imapServer({ certificate: local, tls: "implicit", accept, refusal: `[AUTHENTICATIONFAILED] owner@example.com PLANTED-by-server` }),
      smtp: await smtpServer({ certificate: local, tls: "implicit", accept, refusal: "535 5.7.8 owner@example.com PLANTED-by-server" }),
    };
    vault = new CredentialVault({ databasePath: join(directory, "vault.sqlite"), masterKey: Buffer.alloc(32, 3) });
    closed = new CredentialVault({ databasePath: join(directory, "closed.sqlite"), masterKey: Buffer.alloc(32, 3) });
    vault.put({ grantId: "main", label: "<img src=x onerror=alert(1)>", provider: "imap-smtp", secret: {
      mailboxAddress: "owner@example.com", username: "owner@example.com", imap: { host: "mail.example.com", port: 993, secure: true }, smtp: { host: "mail.example.com", port: 465, secure: true },
      auth: { type: "password", password: OLD },
    } });
    audit = new SqliteGatewayAudit({ path: join(directory, "audit.sqlite"), hashKey: Buffer.alloc(32, 1) });
    store = new AccountStore(join(directory, "accounts.sqlite"));
    time = Date.now();
    const manager = new AccountManager({
      vault, store, connections: new VaultMailboxConnectionSource({ vault }), closed: { vault: closed, connections: new VaultMailboxConnectionSource({ vault: closed }) },
      audit: (event) => audit.record(event), now: () => time, resolve: async () => ["203.0.113.5"],
      // The names lead to the made-up servers. Everything else is the real sign-in.
      check: (connection) => checkConnection({ ...connection, imap: { host: "localhost", port: mail.imap.port, secure: true }, smtp: { host: "localhost", port: mail.smtp.port, secure: true } }, { ca: local.cert, timeoutMs: 1_000 }),
    });
    const files = pageFiles(directory);
    writeFileSync(files.certificatePath, certificate.cert);
    writeFileSync(files.keyPath, certificate.key);
    writeFileSync(files.settingsPath, JSON.stringify({ origin: ORIGIN, word: "blue heron", owner: "1001", passkeys: [{
      id: phone.id, public_key: phone.create("x", ORIGIN).public_key, name: "Phone", added_at: new Date().toISOString(),
    }] } satisfies PageSettings));
    person = phonePerson;
    desk = new OperatorDesk(() => time);
    page = new OperatorPageServer({
      manager, desk, host: "127.0.0.1", ...files, now: () => time, port: 0,
      tailnet: { identifyPerson: async () => { if (!person) throw new Error("tagged"); return person; }, identifyLocal: async () => ({ nodeId: "node-server" }), isPeer: (ip) => ip !== "127.0.0.3" },
      audit: (event) => audit.record(event),
    });
    from = "127.0.0.2";
    port = await page.start();
    socket = new OperatorSocketServer({ manager, desk, socketPath: join(directory, "operator.sock"), audit: (event) => audit.record(event) });
    await socket.start();
    seen = "";
    for (const stream of [process.stdout, process.stderr]) vi.spyOn(stream, "write").mockImplementation((chunk) => { seen += String(chunk); return true; });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all([page.stop(), socket.stop(), mail.imap.stop(), mail.smtp.stop()]);
    for (const item of [audit, store, closed, vault]) item.close();
    rmSync(directory, { recursive: true, force: true });
  });

  /** between runs when half of the body has arrived. */
  function send(method: string, path: string, body?: unknown, headers: Record<string, string | undefined> = {}, between?: () => void): Promise<Answer> {
    const all = { host: `${NAME}:45874`, ...(method === "POST" ? { origin: ORIGIN, "content-type": "application/json" } : {}), ...headers };
    return new Promise((resolve, reject) => {
      const request = httpsRequest({ host: "127.0.0.1", localAddress: from, port, path, method, ca: certificate.cert, servername: NAME, agent: false,
        headers: Object.fromEntries(Object.entries(all).filter((entry): entry is [string, string] => entry[1] !== undefined)) }, (response) => {
        let text = "";
        response.setEncoding("utf8").on("data", (chunk: string) => { text += chunk; }).on("end", () => {
          seen += JSON.stringify(response.headers) + text;
          let parsed = {};
          try { parsed = JSON.parse(text) as object; } catch { /* a file */ }
          resolve({ status: response.statusCode ?? 0, headers: response.headers, text, body: parsed });
        });
      });
      request.once("error", reject);
      const text = body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body);
      if (!between) { request.end(text || undefined); return; }
      request.write(text.slice(0, 20));
      setTimeout(() => { between(); request.end(text.slice(20)); }, 100);
    });
  }
  const post = (path: string, body: unknown = {}, headers: Record<string, string | undefined> = {}) =>
    send("POST", `/api/${path}`, body, { ...(headers.cookie ? { "x-page-token": pageToken } : {}), ...headers });
  async function signIn(): Promise<{ cookie: string }> {
    const { body } = await post("sign-in/request");
    const answer = await post("sign-in", phone.get(body.challenge as string, ORIGIN));
    expect(answer.status).toBe(200);
    pageToken = answer.body.page_token as string;
    return { cookie: String(answer.headers["set-cookie"]).split(";")[0]! };
  }
  async function confirm(cookie: { cookie: string }, action: string, input: Record<string, unknown>, requested: Record<string, unknown> = { action, input: { ...input, password: undefined } }) {
    const { body } = await post("confirm/request", requested, cookie);
    return post(`do/${action}`, { input, confirm: phone.get(body.challenge as string, ORIGIN) }, cookie);
  }
  const servers = { imap: { host: "mail.example.com", port: 993, implicit_tls: true }, smtp: { host: "mail.example.com", port: 465, implicit_tls: true } };

  it("reconnects an account from sign-in to saved, and shows no secret anywhere", async () => {
    const cookie = await signIn();
    const list = await post("do/accounts/list", {}, cookie);
    expect(list.body.accounts[0]).toMatchObject({ id: "main", address: "owner@example.com", state: "unknown" });
    expect((await post("do/accounts/test", { input: { account: "main" } }, cookie)).body.accounts[0]).toMatchObject({ state: "needs_you", text: "The password is no longer accepted." });
    time += 11_000;
    expect((await confirm(cookie, "reconnect/password", { account: "main", ...servers, password: TYPED_WRONG })).body).toMatchObject({ connected: false });
    expect(vault.get("main")!.auth).toEqual({ type: "password", password: OLD });
    time += 11_000;
    expect((await confirm(cookie, "reconnect/password", { account: "main", ...servers, password: NEW })).body).toMatchObject({ connected: true });
    expect(vault.get("main")!.auth).toEqual({ type: "password", password: NEW });
    const added = await confirm(cookie, "accounts/add", { label: "Second", address: "other@example.com", ...servers, password: NEW });
    expect(added.body).toMatchObject({ connected: false });

    expect(seen).not.toContain("PLANTED");
    expect(JSON.stringify(audit.recent())).not.toMatch(/PLANTED|example\.com/);
    // Not in any file either: not in the encrypted vaults, and not in what the database keeps of older rows.
    for (const file of readdirSync(directory).filter((name) => name.endsWith(".sqlite"))) {
      expect(readFileSync(join(directory, file)).includes("PLANTED"), file).toBe(false);
    }
    expect(audit.recent().map((event) => event.action)).toEqual([
      "accounts.add.failed.signin_refused", "accounts.reconnect.saved", "accounts.reconnect.failed.signin_refused", "accounts.test.signin_refused", "page.sign_in",
    ]);
    expect(audit.recent()[0]).toMatchObject({ runId: `operator:${phone.id.slice(0, 12)}`, nodeId: "node-phone" });
  });

  it("opens only on devices of the operator, and never for the server itself", async () => {
    for (const other of [undefined, { ...phonePerson, nodeId: "node-server" }, { ...phonePerson, userId: "2002" }]) {
      person = other;
      for (const answer of [await send("GET", "/"), await post("welcome"), await post("sign-in/request")]) {
        expect(answer.status).toBe(403);
        expect(answer.text).not.toMatch(/heron|owner@/);
      }
    }
  });

  it("refuses a connection that comes from its own address, whatever Tailscale says", async () => {
    // Not even a TLS connection, so nobody on this machine can use up the places.
    for (from of ["127.0.0.1", "127.0.0.3"]) await expect(send("GET", "/")).rejects.toThrow();
  });

  it("does nothing for foreign pages", async () => {
    const cookie = await signIn();
    for (const headers of [
      { origin: "https://evil.example" }, { origin: undefined }, { origin: "null" }, { origin: `https://${NAME}` }, { "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" },
      { "content-type": "text/plain" }, { "content-type": "application/x-www-form-urlencoded" }, { "content-type": undefined },
    ]) expect((await post("do/accounts/test", { input: { account: "main" } }, { ...cookie, ...headers })).status, JSON.stringify(headers)).toBe(403);
    expect((await post("do/accounts/list", {}, { ...cookie, host: "evil.example:45874" })).status).toBe(421);
    expect((await send("GET", "/api/do/accounts/list", undefined, cookie)).status).toBe(404);
    expect(mail.imap.signIns).toBe(0);
  });

  it("cannot be framed, cached, or made to load anything from elsewhere", async () => {
    for (const path of ["/", "/page.js", "/page.css"]) {
      const { headers, status } = await send("GET", path);
      expect(status).toBe(200);
      expect(headers).toMatchObject({ "cache-control": "no-store", "x-frame-options": "DENY", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff" });
      expect(headers["content-security-policy"]).toMatch(/default-src 'none'.*frame-ancestors 'none'/);
      expect(headers["content-security-policy"]).not.toMatch(/unsafe|https?:/);
    }
    expect(pageHtml + pageStyle).not.toMatch(/https?:|url\(|@import|style=|onclick/);
    expect(() => new Script(pageScript)).not.toThrow();
    expect(pageScript).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|localStorage|sessionStorage|console\./);
    const cookie = String((await post("sign-in", phone.get((await post("sign-in/request")).body.challenge as string, ORIGIN))).headers["set-cookie"]);
    expect(cookie).toMatch(/^__Host-[a-z-]+=[\w-]{43}; Path=\/; Secure; HttpOnly; SameSite=Strict$/);
  });

  it("accepts a passkey only with a check of the person, for this site, once", async () => {
    const challenge = async () => (await post("sign-in/request")).body.challenge as string;
    const stranger = new SoftwarePasskey();
    const good = phone.get(await challenge(), ORIGIN);
    const wrong = [
      stranger.get(await challenge(), ORIGIN), { ...stranger.get(await challenge(), ORIGIN), id: phone.id },
      phone.get(await challenge(), ORIGIN, { flags: 0x01 }), phone.get(await challenge(), ORIGIN, { flags: 0x04 }),
      phone.get(await challenge(), "https://evil.example"), phone.get(await challenge(), ORIGIN, { rpOrigin: "https://evil.example" }),
      phone.get(await challenge(), ORIGIN, { type: "webauthn.create" }), phone.get("made-up", ORIGIN), { ...good, challenge: await challenge() }, {},
    ];
    for (const answer of wrong) expect((await post("sign-in", answer)).status).toBe(403);
    expect((await post("sign-in", good)).status).toBe(200);
    expect((await post("sign-in", good)).status).toBe(403);
    const late = phone.get(await challenge(), ORIGIN);
    time += 121_000;
    expect((await post("sign-in", late)).status).toBe(403);
  });

  it("asks for the passkey again before anything changes, for exactly that change", async () => {
    const cookie = await signIn();
    const input = { account: "main", ...servers, password: NEW };
    expect((await post("do/reconnect/password", { input }, cookie)).status).toBe(403);
    expect((await confirm(cookie, "reconnect/password", input, { action: "reconnect/password", input: { ...input, password: undefined, account: "other" } })).status).toBe(403);
    expect((await confirm(cookie, "reconnect/password", input, { action: "reconnect/password", input: { ...input, password: undefined, imap: { ...servers.imap, host: "other.example.com" } } })).status).toBe(403);
    expect((await confirm(cookie, "accounts/agents", { account: "main", allowed: true }, { action: "accounts/agents", input: { account: "main", allowed: false } })).status).toBe(403);
    expect((await confirm(cookie, "accounts/add", { label: "A", address: "a@example.com", ...servers, password: NEW }, { action: "accounts/add", input: { label: "A", address: "b@example.com", ...servers } })).status).toBe(403);
    expect((await confirm(cookie, "accounts/agents", { account: "main", allowed: false }, { action: "reconnect/password", input: { account: "main", allowed: false } })).status).toBe(403);
    // The sign-in itself confirms nothing.
    const { body } = await post("sign-in/request");
    expect((await post("do/reconnect/password", { input, confirm: phone.get(body.challenge as string, ORIGIN) }, cookie)).status).toBe(403);
    expect([mail.imap.signIns, vault.get("main")!.auth]).toEqual([0, { type: "password", password: OLD }]);
  });

  it("ends a session after 15 minutes, on another device, and on request", async () => {
    const cookie = await signIn();
    expect((await post("do/accounts/list")).status).toBe(401);
    person = { ...phonePerson, nodeId: "node-laptop" };
    expect((await post("do/accounts/list", {}, cookie)).status).toBe(401);
    person = phonePerson;
    expect((await post("do/accounts/list", {}, cookie)).status).toBe(200);
    // The cookie alone, as another service on this host name would get it.
    expect((await post("do/accounts/list", {}, { ...cookie, "x-page-token": undefined })).status).toBe(401);
    expect((await post("do/accounts/list", {}, { ...cookie, "x-page-token": "x".repeat(43) })).status).toBe(401);
    time += 15 * 60_000;
    expect((await post("do/accounts/list", {}, cookie)).status).toBe(401);
    const removed = await signIn();
    const passkeys = settings().passkeys;
    change({ passkeys: [] });
    expect((await post("do/accounts/list", {}, removed)).status).toBe(401);
    change({ passkeys });
    const second = await signIn();
    await post("sign-out", {}, second);
    expect((await post("do/accounts/list", {}, second)).status).toBe(401);
  });

  it("does not let a device in that is removed during its sign-in, and records only a few refusals", async () => {
    const { body } = await post("sign-in/request");
    const signed = phone.get(body.challenge as string, ORIGIN);
    expect((await send("POST", "/api/sign-in", signed, {}, () => change({ passkeys: [] }))).status).toBe(403);
    for (let attempt = 0; attempt < 20; attempt += 1) await post("sign-in/code", { code: "AAAA-AAAA-AAAA" });
    expect(audit.recent().length).toBe(5);
    time += 61_000;
    await post("sign-in/code", { code: "AAAA-AAAA-AAAA" });
    expect(audit.recent().length).toBe(6);
  });

  it("lets a code of the root command in once, and gives up after wrong tries", async () => {
    const call = socketCall(join(directory, "operator.sock"));
    expect(statSync(join(directory, "operator.sock")).mode & 0o777).toBe(0o600);
    const { code } = await call("code/sign-in") as { code: string };
    expect(code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect((await post("register/request", { code })).status).toBe(403);
    const answer = await post("sign-in/code", { code: code.toLowerCase().replaceAll("-", " ") });
    pageToken = answer.body.page_token as string;
    const cookie = { cookie: String(answer.headers["set-cookie"]).split(";")[0]! };
    expect((await post("sign-in/code", { code })).status).toBe(403);
    // There may be no passkey any more, so this session needs none.
    expect((await post("do/reconnect/password", { input: { account: "main", ...servers, password: NEW } }, cookie)).body.connected).toBe(true);
    // Removing a device signs out everyone, also a session without a passkey.
    await call("devices/removed");
    expect((await post("do/accounts/list", {}, cookie)).status).toBe(401);
    const next = await call("code/sign-in") as { code: string };
    for (let attempt = 0; attempt < 5; attempt += 1) expect((await post("sign-in/code", { code: "AAAA-AAAA-AAAA" })).status).toBe(403);
    expect((await post("sign-in/code", { code: next.code })).status).toBe(403);
    const late = await call("code/sign-in") as { code: string };
    time += 11 * 60_000;
    expect((await post("sign-in/code", { code: late.code })).status).toBe(403);
  });

  it("registers a device only with a code, and leaves the decision to the terminal", async () => {
    const call = socketCall(join(directory, "operator.sock"));
    change({ owner: null, passkeys: [] });
    expect((await post("welcome")).body).toEqual({ word: null, passkeys: false, signed_in: false });
    expect((await post("register/request", { code: "AAAA-AAAA-AAAA" })).status).toBe(403);
    const { code } = await call("code/register") as { code: string };
    const laptop = new SoftwarePasskey();
    const { body } = await post("register/request", { code });
    expect((await post("register", laptop.create(body.challenge as string, ORIGIN))).status).toBe(200);
    // The service cannot write the settings, and nothing is allowed yet.
    expect(settings().passkeys).toEqual([]);
    expect(await call("pending")).toMatchObject({ owner: "1001", device: "phone", person: "operator@example.com", passkey: { id: laptop.id, name: "Test phone" } });
    expect(await call("pending")).toEqual({});
    expect((await post("register", laptop.create(body.challenge as string, ORIGIN))).status).toBe(400);
    // A registration that began with an earlier code ends with a new one.
    const early = await call("code/register") as { code: string };
    const begun = await post("register/request", { code: early.code });
    await call("code/register");
    expect((await post("register", laptop.create(begun.body.challenge as string, ORIGIN))).status).toBe(400);
    expect(await call("pending")).toEqual({});
    await call("devices/added");
    expect(audit.recent().map((event) => event.action)).toEqual(["page.device.added", "page.device.asked", "page.code.refused"]);
  });

  it("takes over a renewed certificate while it runs", async () => {
    await send("GET", "/");
    const renewed = testCertificate(NAME), files = pageFiles(directory);
    writeFileSync(files.certificatePath, renewed.cert);
    writeFileSync(files.keyPath, renewed.key);
    utimesSync(files.certificatePath, new Date(), new Date(Date.now() + 60_000));
    page.renewCertificate();
    await expect(send("GET", "/")).rejects.toThrow();
    const former = certificate;
    try {
      certificate = renewed;
      expect((await send("GET", "/")).status).toBe(200);
      // A half-written one changes nothing.
      writeFileSync(files.certificatePath, "not a certificate");
      page.renewCertificate();
      expect((await send("GET", "/")).status).toBe(200);
    } finally {
      certificate = former;
    }
  });

  it("answers strange requests without details", async () => {
    const cookie = await signIn();
    expect((await post("do/accounts/test", { input: { account: "nobody" } }, cookie)).body).toEqual({ problem: "unknown_account", text: "This account does not exist." });
    expect((await post("do/constructor", {}, cookie)).status).toBe(404);
    expect((await send("GET", "/__proto__")).status).toBe(404);
    expect((await post("welcome", "not json")).status).toBe(400);
    expect((await post("welcome", { filler: "x".repeat(40_000) })).status).toBe(413);
    expect((await post("do/accounts/test", { input: { account: "main", extra: 1 } }, cookie)).status).toBe(400);
  });
});
