import { connect as connectPlain, isIP, type Socket } from "node:net";
import { connect as connectTls } from "node:tls";

import { ImapFlow } from "imapflow";
import { createTransport } from "nodemailer";

import { isLoopbackHost, type MailboxConnection } from "./imap-smtp-provider.js";

/** Every way a test can end. The texts are fixed, because an error of a provider can hold addresses or tokens. */
export const checkReasons = {
  works: { state: "works", text: "Reading and sending both work." },
  signin_refused: { state: "needs_you", text: "The password is no longer accepted." },
  consent_ended: { state: "needs_you", text: "The sign-in has expired or was withdrawn. Sign in again." },
  registration_refused: { state: "needs_you", text: "The provider refuses this app registration. Its client secret may have expired." },
  sending_refused: { state: "needs_you", text: "Reading mail works, but the server refuses the sign-in for sending." },
  sending_unreachable: { state: "needs_you", text: "Reading mail works, but the server for sending can't be reached. Check its name and port." },
  sending_certificate: { state: "needs_you", text: "Reading mail works, but the certificate of the server for sending is not valid, so no login was sent to it." },
  sending_not_encrypted: { state: "needs_you", text: "Reading mail works, but the server for sending does not offer an encrypted connection, so no login was sent to it." },
  certificate: { state: "needs_you", text: "The server's certificate is not valid, so nothing was sent to it." },
  not_encrypted: { state: "needs_you", text: "The server does not offer an encrypted connection, so nothing was sent to it." },
  unreadable: { state: "needs_you", text: "The stored login is damaged. Add this account again with the admin command." },
  unreachable: { state: "unknown", text: "The server can't be reached." },
  no_such_server: { state: "unknown", text: "There is no server with this name." },
  asked_to_wait: { state: "unknown", text: "The provider asks us to wait before the next try." },
  other: { state: "unknown", text: "The test failed for a reason that is not known." },
} as const satisfies Record<string, { state: "works" | "needs_you" | "unknown"; text: string }>;

export type CheckReason = keyof typeof checkReasons;
/** Reasons that belong to the server and not to one account. */
export const serverReasons: ReadonlySet<CheckReason> = new Set(["certificate", "not_encrypted", "unreachable", "no_such_server"]);

export class CheckFailure extends Error {
  constructor(readonly reason: CheckReason, message: string = reason) {
    super(message);
  }
}

export interface ConnectionCheckOptions {
  /** For each single step. */
  timeoutMs?: number;
  /** For reading and for sending as a whole, so that a server cannot hold a test open with small answers. */
  totalMs?: number;
  /** Certificates to trust besides those of the system. Only tests set it. */
  ca?: string;
}

const NO_NAME = new Set(["ENOTFOUND", "EAI_AGAIN", "EAI_NODATA", "EAI_NONAME", "EDNS"]);
const UNREACHABLE = new Set([
  "CONNECT_TIMEOUT", "GREETING_TIMEOUT", "UPGRADE_TIMEOUT", "ECONNABORTED", "ECONNECTION", "ECONNREFUSED", "ECONNRESET", "EHOSTDOWN",
  "EHOSTUNREACH", "ENETUNREACH", "EPIPE", "ETIMEDOUT", "EConnectionClosed", "NoConnection", "ClosedAfterConnectTLS", "ClosedAfterConnectText",
]);
const WAIT = new Set(["ETHROTTLE", "LIMIT", "UNAVAILABLE", "INUSE"]);

function isCertificateCode(code: string): boolean {
  return /^(ERR_TLS_CERT|CERT_|DEPTH_ZERO|SELF_SIGNED|UNABLE_TO_|ERR_SSL_TLSV1_ALERT)/.test(code) || code === "HOSTNAME_MISMATCH";
}

/** Turns an error into one of the fixed reasons. Nothing of the error itself is kept. */
export function reasonOf(error: unknown, refused: CheckReason): CheckReason {
  if (error instanceof CheckFailure) return error.reason;
  const codes: string[] = [];
  let signIn = false;
  let noTls = false;
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth += 1) {
    const { authenticationFailed, cause, code, originalCode, responseCode, serverResponseCode, tlsFailed } = current as Record<string, unknown>;
    if (typeof code === "string") codes.push(code);
    if (typeof originalCode === "string") codes.push(originalCode);
    if (typeof serverResponseCode === "string") codes.push(serverResponseCode);
    // 421 and 454 are temporary answers to a sign-in.
    if (responseCode === 421 || responseCode === 454) codes.push("ETHROTTLE");
    if (authenticationFailed === true || code === "EAUTH") signIn = true;
    if (tlsFailed === true || code === "ETLS") noTls = true;
    current = cause;
  }
  if (codes.some(isCertificateCode)) return "certificate";
  if (codes.some((code) => WAIT.has(code))) return "asked_to_wait";
  if (signIn) return refused;
  if (codes.some((code) => NO_NAME.has(code))) return "no_such_server";
  if (noTls) return "not_encrypted";
  if (codes.some((code) => UNREACHABLE.has(code))) return "unreachable";
  return "other";
}

async function within(totalMs: number, work: Promise<void>, stop: () => void): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new CheckFailure("unreachable")), totalMs);
  });
  work.catch(() => undefined);
  try {
    await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
    stop();
  }
}

async function signInToImap(connection: MailboxConnection, timeoutMs: number, totalMs: number, ca: string | undefined): Promise<void> {
  const client = new ImapFlow({
    host: connection.imap.host,
    port: connection.imap.port,
    secure: connection.imap.secure,
    // Without this the library would go on in plain text where a server has no TLS. Agents may do that on this machine only.
    ...(connection.imap.secure ? {} : { doSTARTTLS: !isLoopbackHost(connection.imap.host) }),
    auth: connection.accessToken
      ? { user: connection.username, accessToken: connection.accessToken }
      : { user: connection.username, pass: connection.password ?? "" },
    logger: false,
    connectionTimeout: timeoutMs,
    greetingTimeout: timeoutMs,
    socketTimeout: timeoutMs,
    ...(ca ? { tls: { ca } } : {}),
  });
  client.on("error", () => undefined);
  const signIn = async () => {
    await client.connect();
    // Without a normal greeting, the server let us in before it saw the login, so nothing was tested.
    if (client.greeting === undefined) throw new CheckFailure("other");
    await client.logout().catch(() => undefined);
  };
  await within(totalMs, signIn(), () => client.close());
}

async function signInToSmtp(connection: MailboxConnection, timeoutMs: number, totalMs: number, ca: string | undefined): Promise<void> {
  const implicitTls = connection.smtp.secure || connection.smtp.port === 465;
  let socket: Socket | undefined;
  const transport = createTransport({
    // The library cannot end a test that is running, so the socket is ours.
    getSocket: (_options, done) => {
      const target = { host: connection.smtp.host, port: connection.smtp.port };
      socket = implicitTls ? connectTls({ ...target, ...(isIP(target.host) ? {} : { servername: target.host }), ...(ca ? { ca } : {}) }) : connectPlain(target);
      const failed = (error: Error) => done(error);
      const slow = setTimeout(() => socket?.destroy(new CheckFailure("unreachable")), timeoutMs);
      socket.once("error", failed);
      socket.once("close", () => clearTimeout(slow));
      socket.once(implicitTls ? "secureConnect" : "connect", () => {
        clearTimeout(slow);
        socket?.off("error", failed);
        done(null, { connection: socket, secured: implicitTls });
      });
    },
    host: connection.smtp.host,
    port: connection.smtp.port,
    secure: implicitTls,
    requireTLS: !implicitTls && !isLoopbackHost(connection.smtp.host),
    // Otherwise a server that asks for no login counts as one that accepted it.
    forceAuth: true,
    auth: connection.accessToken
      ? { type: "OAuth2" as const, user: connection.username, accessToken: connection.accessToken }
      : { user: connection.smtpUsername ?? connection.username, pass: connection.password ?? "" },
    connectionTimeout: timeoutMs,
    greetingTimeout: timeoutMs,
    socketTimeout: timeoutMs,
    ...(ca ? { tls: { ca } } : {}),
  });
  await within(totalMs, transport.verify().then(() => undefined), () => {
    transport.close();
    socket?.on("error", () => undefined);
    socket?.destroy();
  });
}

/** Signs in for reading and for sending, and signs out again. It reads no message and sends none. */
export async function checkConnection(connection: MailboxConnection, options: ConnectionCheckOptions = {}): Promise<CheckReason> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  const totalMs = options.totalMs ?? 30_000;
  const refused: CheckReason = connection.accessToken ? "consent_ended" : "signin_refused";
  try {
    await signInToImap(connection, timeoutMs, totalMs, options.ca);
  } catch (error) {
    // The same login would be refused for sending too, and a second refusal brings a lockout closer.
    return reasonOf(error, refused);
  }
  try {
    await signInToSmtp(connection, timeoutMs, totalMs, options.ca);
  } catch (error) {
    const reason = reasonOf(error, "sending_refused");
    // The page counts the plain ones for the server for reading.
    if (reason === "unreachable" || reason === "no_such_server") return "sending_unreachable";
    return reason === "certificate" ? "sending_certificate" : reason === "not_encrypted" ? "sending_not_encrypted" : reason;
  }
  return "works";
}

/** Signs in to IMAP and opens INBOX read-only to confirm live inbox index availability. Reads no message bodies. */
export async function syncInboxConnection(connection: MailboxConnection, options: ConnectionCheckOptions = {}): Promise<CheckReason> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  const totalMs = options.totalMs ?? 30_000;
  const refused: CheckReason = connection.accessToken ? "consent_ended" : "signin_refused";
  const client = new ImapFlow({
    host: connection.imap.host,
    port: connection.imap.port,
    secure: connection.imap.secure,
    ...(connection.imap.secure ? {} : { doSTARTTLS: !isLoopbackHost(connection.imap.host) }),
    auth: connection.accessToken
      ? { user: connection.username, accessToken: connection.accessToken }
      : { user: connection.username, pass: connection.password ?? "" },
    logger: false,
    connectionTimeout: timeoutMs,
    greetingTimeout: timeoutMs,
    socketTimeout: timeoutMs,
    ...(options.ca ? { tls: { ca: options.ca } } : {}),
  });
  client.on("error", () => undefined);
  const sync = async () => {
    await client.connect();
    if (client.greeting === undefined) throw new CheckFailure("other");
    const lock = await client.getMailboxLock("INBOX", { readOnly: true });
    try {
      if (
        !client.mailbox ||
        typeof client.mailbox.exists !== "number" ||
        typeof client.mailbox.uidValidity !== "bigint"
      ) {
        throw new CheckFailure("other");
      }
    } finally {
      lock.release();
    }
    await client.logout().catch(() => undefined);
  };
  try {
    await within(totalMs, sync(), () => client.close());
    return "works";
  } catch (error) {
    return reasonOf(error, refused);
  }
}
