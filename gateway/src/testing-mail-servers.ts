/** Made-up mail servers and a software passkey for tests. It is not part of the installed program. */
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TLSSocket } from "node:tls";

export interface TestCertificate { cert: string; key: string }

export function testCertificate(name = "localhost"): TestCertificate {
  const directory = mkdtempSync(join(tmpdir(), "mail-test-certificate-"));
  try {
    execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2", "-subj", `/CN=${name}`,
      "-addext", `subjectAltName=DNS:${name},IP:127.0.0.1`, "-keyout", join(directory, "k"), "-out", join(directory, "c")], { stdio: "ignore" });
    return { cert: readFileSync(join(directory, "c"), "utf8"), key: readFileSync(join(directory, "k"), "utf8") };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export interface MailServerOptions {
  certificate: TestCertificate;
  /** starttls: plain at first. none: never encrypted. silent: accepts and says nothing. */
  tls: "implicit" | "starttls" | "none" | "silent";
  /** Which user names a secret (password or access token) opens. */
  accept: (user: string, secret: string) => boolean;
  /** Lets everybody in without asking for a login. */
  open?: boolean;
  /** Answers with one more small line every 50 ms, and never finishes. */
  drip?: boolean;
  /** Sent with a refusal. Real servers put addresses and more in here. */
  refusal?: string;
}

export interface TestMailServer { port: number; received: string; signIns: number; connected: number; stop(): Promise<void> }

function bearer(value: string): { user: string; secret: string } {
  const [, user = "", secret = ""] = /user=([^\x01]*)\x01auth=Bearer ([^\x01]*)/.exec(Buffer.from(value, "base64").toString("utf8")) ?? [];
  return { user, secret };
}
function unquote(value: string): string {
  return value.replace(/^"|"$/g, "").replace(/\\(.)/g, "$1");
}

interface Session {
  write: (line: string) => void;
  encrypted: boolean;
  upgrade: () => void;
  end: () => void;
  check: (user: string, secret: string) => boolean;
  /** The tag of a sign-in whose second line is still to come. */
  waiting?: string | undefined;
}

async function serve(options: MailServerOptions, greet: (write: (line: string) => void, encrypted: boolean) => void, handle: (line: string, session: Session) => void): Promise<TestMailServer> {
  const sockets = new Set<Socket>();
  const state = { received: "", signIns: 0 };
  const server: Server = createServer((raw) => {
    sockets.add(raw);
    raw.on("error", () => undefined);
    raw.once("close", () => sockets.delete(raw));
    if (options.tls === "silent") return;
    const talk = (socket: Socket, encrypted: boolean) => {
      let buffer = "";
      const write = (line: string) => { if (socket.writable) socket.write(`${line}\r\n`); };
      const session: Session = {
        write, encrypted,
        upgrade: () => { socket.off("data", onData); secure(raw); },
        end: () => socket.end(),
        check: (user, secret) => { state.signIns += 1; return options.accept(user, secret); },
      };
      const onData = (chunk: Buffer) => {
        state.received += chunk.toString("utf8");
        buffer += chunk.toString("utf8");
        for (let end = buffer.indexOf("\r\n"); end >= 0; end = buffer.indexOf("\r\n")) {
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          handle(line, session);
        }
      };
      socket.on("data", onData);
      return write;
    };
    const secure = (socket: Socket): TLSSocket => {
      const encrypted = new TLSSocket(socket, { isServer: true, cert: options.certificate.cert, key: options.certificate.key });
      encrypted.on("error", () => undefined);
      const write = talk(encrypted, true);
      if (options.tls === "implicit") greet(write, true);
      return encrypted;
    };
    if (options.tls === "implicit") secure(raw);
    else greet(talk(raw, false), false);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    get received() { return state.received; },
    get signIns() { return state.signIns; },
    get connected() { return sockets.size; },
    stop: () => new Promise((resolve) => { for (const socket of sockets) socket.destroy(); server.close(() => resolve()); }),
  };
}

export function imapServer(options: MailServerOptions): Promise<TestMailServer> {
  const capabilities = (encrypted: boolean) => `IMAP4rev1 AUTH=PLAIN AUTH=XOAUTH2 SASL-IR ID${!encrypted && options.tls === "starttls" ? " STARTTLS LOGINDISABLED" : ""}`;
  return serve(options, (write, encrypted) => {
    if (options.drip) setInterval(() => write("* OK still here"), 50).unref();
    write(`* ${options.open ? "PREAUTH" : "OK"} [CAPABILITY ${capabilities(encrypted)}] ready`);
  }, (line, session) => {
    const [tag = "", command = "", ...rest] = session.waiting ? [session.waiting, "PLAIN", line] : line.split(" ");
    session.waiting = undefined;
    if (options.drip) return;
    const finish = (ok: boolean) => session.write(ok ? `${tag} OK [CAPABILITY ${capabilities(true)}] done` : `${tag} NO ${options.refusal ?? "[AUTHENTICATIONFAILED] refused"}`);
    switch (command.toUpperCase()) {
      case "CAPABILITY": session.write(`* CAPABILITY ${capabilities(session.encrypted)}`); session.write(`${tag} OK done`); return;
      case "STARTTLS": if (options.tls !== "starttls") { session.write(`${tag} BAD no`); return; } session.write(`${tag} OK go`); session.upgrade(); return;
      case "LOGIN": { const [user = "", secret = ""] = rest.join(" ").match(/"(?:\\.|[^"\\])*"|\S+/g) ?? []; finish(session.check(unquote(user), unquote(secret))); return; }
      case "AUTHENTICATE": {
        if (rest[0]?.toUpperCase() === "PLAIN") { session.waiting = tag; session.write("+ "); return; }
        const { user, secret } = bearer(rest[1] ?? ""); finish(session.check(user, secret)); return;
      }
      case "PLAIN": { const [, user = "", secret = ""] = Buffer.from(rest[0] ?? "", "base64").toString("utf8").split("\0"); finish(session.check(user, secret)); return; }
      case "LOGOUT": session.write("* BYE"); session.write(`${tag} OK done`); session.end(); return;
      default: if (tag) session.write(`${tag} OK done`);
    }
  });
}

export function smtpServer(options: MailServerOptions): Promise<TestMailServer> {
  return serve(options, (write) => {
    write("220 test ESMTP");
  }, (line, session) => {
    const [command = "", kind = "", value = ""] = line.split(" ");
    const finish = (ok: boolean) => session.write(ok ? "235 2.7.0 accepted" : options.refusal ?? "535 5.7.8 refused");
    switch (command.toUpperCase()) {
      case "EHLO":
        session.write("250-test");
        if (options.drip) {
          const timer = setInterval(() => session.write("250-still here"), 50).unref();
          setTimeout(() => { clearInterval(timer); session.write("250 AUTH PLAIN XOAUTH2"); }, 1_500).unref();
          return;
        }
        if (!session.encrypted && options.tls === "starttls") session.write("250-STARTTLS"); session.write(options.open ? "250 HELP" : "250 AUTH PLAIN XOAUTH2"); return;
      case "STARTTLS": if (options.tls !== "starttls") { session.write("502 no"); return; } session.write("220 go"); session.upgrade(); return;
      case "AUTH": {
        if (options.open) { session.write("503 not here"); return; }
        if (kind.toUpperCase() === "PLAIN") { const [, user = "", secret = ""] = Buffer.from(value, "base64").toString("utf8").split("\0"); finish(session.check(user, secret)); return; }
        const { user, secret } = bearer(value); finish(session.check(user, secret)); return;
      }
      case "QUIT": session.write("221 bye"); session.end(); return;
      default: session.write("250 ok");
    }
  });
}

/** Answers like the passkey of a phone. */
export class SoftwarePasskey {
  readonly id = createHash("sha256").update(String(Math.random())).digest("base64url");
  readonly #key: { privateKey: KeyObject; publicKey: KeyObject };

  constructor() {
    this.#key = generateKeyPairSync("ec", { namedCurve: "P-256" });
  }

  #data(origin: string, flags: number, extra = Buffer.alloc(0)): Buffer {
    return Buffer.concat([createHash("sha256").update(new URL(origin).hostname).digest(), Buffer.from([flags, 0, 0, 0, 0]), extra]);
  }

  create(challenge: string, origin: string, change: { flags?: number; type?: string } = {}) {
    const id = Buffer.from(this.id, "base64url");
    const length = Buffer.alloc(2);
    length.writeUInt16BE(id.length);
    return {
      id: this.id, challenge, name: "Test phone",
      client_data: Buffer.from(JSON.stringify({ type: change.type ?? "webauthn.create", challenge, origin, crossOrigin: false })).toString("base64url"),
      authenticator_data: this.#data(origin, change.flags ?? 0x45, Buffer.concat([Buffer.alloc(16), length, id])).toString("base64url"),
      public_key: this.#key.publicKey.export({ format: "der", type: "spki" }).toString("base64url"),
    };
  }

  get(challenge: string, origin: string, change: { flags?: number; type?: string; rpOrigin?: string } = {}) {
    const clientData = Buffer.from(JSON.stringify({ type: change.type ?? "webauthn.get", challenge, origin, crossOrigin: false }));
    const data = this.#data(change.rpOrigin ?? origin, change.flags ?? 0x05);
    return {
      id: this.id, challenge, client_data: clientData.toString("base64url"), authenticator_data: data.toString("base64url"),
      signature: sign("sha256", Buffer.concat([data, createHash("sha256").update(clientData).digest()]), this.#key.privateKey).toString("base64url"),
    };
  }
}
