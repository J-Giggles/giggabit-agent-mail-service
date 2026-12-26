import dns from "node:dns";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { checkConnection, checkReasons, reasonOf } from "./connection-check.js";
import { imapServer, smtpServer, testCertificate, type MailServerOptions, type TestCertificate, type TestMailServer } from "./testing-mail-servers.js";

const USER = "owner@example.com";
const PASSWORD = "PLANTED-password";

describe("testing a connection", () => {
  /** A name that leads to the made-up servers. Other rules apply to this machine's own names. */
  const HOST = "mail.example.com";
  let certificate: TestCertificate;
  const running: TestMailServer[] = [];
  beforeAll(() => {
    certificate = testCertificate(HOST);
    const real = dns.lookup;
    vi.spyOn(dns, "lookup").mockImplementation(((host: string, ...others: unknown[]) => (real as unknown as (...values: unknown[]) => void)(host === HOST ? "localhost" : host, ...others)) as typeof dns.lookup);
  });
  afterAll(() => { vi.restoreAllMocks(); });
  afterEach(async () => { await Promise.all(running.splice(0).map((server) => server.stop())); });

  async function check(imap: Partial<MailServerOptions> = {}, smtp: Partial<MailServerOptions> = {}, login: { password?: string; accessToken?: string } = { password: PASSWORD }, ca: string | null = certificate.cert, totalMs = 5_000, host = HOST) {
    const defaults: MailServerOptions = { certificate, tls: "implicit", accept: (user, secret) => user === USER && secret === (login.accessToken ?? PASSWORD) };
    const servers = await Promise.all([imapServer({ ...defaults, ...imap }), smtpServer({ ...defaults, ...smtp })]);
    running.push(...servers);
    const reason = await checkConnection({
      mailboxAddress: USER, username: USER, ...login,
      imap: { host, port: servers[0].port, secure: (imap.tls ?? "implicit") !== "starttls" && imap.tls !== "none" },
      smtp: { host, port: servers[1].port, secure: (smtp.tls ?? "implicit") !== "starttls" && smtp.tls !== "none" },
    }, { timeoutMs: 700, totalMs, ...(ca ? { ca } : {}) });
    return { reason, imap: servers[0], smtp: servers[1] };
  }

  it("signs in for reading and sending, with either way to start TLS, and sends no mail", async () => {
    for (const tls of ["implicit", "starttls"] as const) {
      const { reason, imap, smtp } = await check({ tls }, { tls });
      expect(reason).toBe("works");
      expect([imap.signIns, smtp.signIns]).toEqual([1, 1]);
      expect(smtp.received).not.toMatch(/MAIL FROM|RCPT TO|DATA/i);
      expect(imap.received).not.toMatch(/SELECT|EXAMINE|FETCH/i);
    }
  });

  it("works with an access token", async () => {
    expect((await check({}, {}, { accessToken: "PLANTED-token" })).reason).toBe("works");
  });

  it("does not try a refused login a second time for sending", async () => {
    const { reason, smtp } = await check({ accept: () => false, refusal: `[AUTHENTICATIONFAILED] ${USER} PLANTED` });
    expect(reason).toBe("signin_refused");
    expect(smtp.signIns).toBe(0);
    expect((await check({ accept: () => false }, {}, { accessToken: "x" })).reason).toBe("consent_ended");
  });

  it("tells sending from reading", async () => {
    expect((await check({}, { accept: () => false, refusal: `535 5.7.8 ${USER}` })).reason).toBe("sending_refused");
    expect((await check({}, { tls: "silent" })).reason).toBe("sending_unreachable");
    expect((await check({}, { accept: () => false, refusal: "454 4.7.0 later" })).reason).toBe("asked_to_wait");
    expect((await check({ accept: () => false, refusal: "[LIMIT] later" })).reason).toBe("asked_to_wait");
  });

  it("never sends a password without encryption or to an unknown certificate", async () => {
    for (const [imap, smtp, ca, expected] of [
      [{ tls: "none" }, {}, certificate.cert, "not_encrypted"],
      [{}, { tls: "none" }, certificate.cert, "sending_not_encrypted"],
      [{}, {}, null, "certificate"],
      [{ tls: "starttls" }, {}, null, "certificate"],
      [{ certificate: testCertificate("other.example") }, {}, certificate.cert, "certificate"],
    ] as const) {
      const result = await check(imap, smtp, { password: PASSWORD }, ca);
      expect(result.reason).toBe(expected);
      const unsafe = "tls" in smtp ? result.smtp : result.imap;
      expect(unsafe.signIns).toBe(0);
      expect(unsafe.received).not.toContain("PLANTED");
      expect(unsafe.received).not.toContain(Buffer.from(`\0${USER}\0${PASSWORD}`).toString("base64"));
    }
  });

  it("needs no encryption for a mail server on this machine, as agents need none there", async () => {
    const plain = { tls: "none" } as const;
    const { reason, imap, smtp } = await check(plain, plain, { password: PASSWORD }, certificate.cert, 5_000, "localhost");
    expect([reason, imap.signIns, smtp.signIns]).toEqual(["works", 1, 1]);
    expect((await check(plain, plain)).reason).toBe("not_encrypted");
  });

  it("tells a silent, a closed, and an unknown server apart from a wrong password", async () => {
    expect((await check({ tls: "silent" })).reason).toBe("unreachable");
    const closed = await imapServer({ certificate, tls: "implicit", accept: () => true });
    await closed.stop();
    const at = (host: string) => checkConnection({ mailboxAddress: USER, username: USER, password: PASSWORD, imap: { host, port: closed.port, secure: true }, smtp: { host, port: closed.port, secure: true } }, { timeoutMs: 700 });
    expect(await at(HOST)).toBe("unreachable");
    expect(reasonOf(Object.assign(new Error("PLANTED"), { code: "ENOTFOUND" }), "signin_refused")).toBe("no_such_server");
    expect(reasonOf(new Error("PLANTED"), "signin_refused")).toBe("other");
  });

  it("tests a server that is stored with its address instead of a name", async () => {
    const options: MailServerOptions = { certificate, tls: "implicit", accept: (user, secret) => user === USER && secret === PASSWORD };
    const [imap, smtp] = await Promise.all([imapServer(options), smtpServer(options)]);
    running.push(imap, smtp);
    const at = (port: number) => ({ host: "127.0.0.1", port, secure: true });
    expect(await checkConnection({ mailboxAddress: USER, username: USER, password: PASSWORD, imap: at(imap.port), smtp: at(smtp.port) }, { timeoutMs: 700, ca: certificate.cert })).toBe("works");
  });

  it("does not call a login tested that nobody asked for", async () => {
    const wrong = { password: "PLANTED-wrong" };
    expect((await check({ open: true }, { open: true }, wrong)).reason).toBe("other");
    expect((await check({}, { open: true })).reason).toBe("sending_refused");
  });

  it("names a wrong certificate of the server for sending too", async () => {
    for (const tls of ["implicit", "starttls"] as const) {
      const { reason, smtp } = await check({}, { tls, certificate: testCertificate("other.example") });
      expect(reason, tls).toBe("sending_certificate");
      expect(smtp.signIns).toBe(0);
    }
  });

  it("gives up on a server that keeps talking", async () => {
    const started = Date.now();
    expect((await check({ drip: true }, {}, { password: PASSWORD }, certificate.cert, 1_000)).reason).toBe("unreachable");
    const { reason, smtp } = await check({}, { drip: true }, { password: PASSWORD }, certificate.cert, 1_000);
    expect(reason).toBe("sending_unreachable");
    expect(Date.now() - started).toBeLessThan(5_000);
    // The connection is gone too. Otherwise it would send the password as soon as the server lets it.
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect([smtp.connected, smtp.signIns]).toEqual([0, 0]);
  });

  it("has a plain sentence for every reason", () => {
    for (const { text } of Object.values(checkReasons)) expect(text).toMatch(/^[A-Z].*\.$/);
  });
});
