import { createHash } from "node:crypto";
import { chmod, rm } from "node:fs/promises";
import { readFileSync, statSync } from "node:fs";
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import type { AddressInfo } from "node:net";

import type { AccountManager, Operator } from "./account-manager.js";
import {
  Challenges, checkPasskey, newPasskey, OneTimeCode, readPageSettings, Sessions,
  type PageSettings, type Passkey, type Session,
} from "./operator-access.js";
import { launchpadMailScript, launchpadMailStyle } from "./launchpad-mail-assets.js";
import { guardedActions, isAction, runAction, type ApiAnswer } from "./operator-api.js";
import { oauthCallbackHtml, oauthCallbackScript, pageHtml, pageScript, pageStyle } from "./operator-page.js";
import type { GatewayAuditEvent } from "./gateway.js";
import type { TailnetPerson } from "./tailnet.js";

const MAX_BODY_BYTES = 32 * 1024;
const COOKIE = "__Host-mail-accounts";

const HEADERS = {
  "cache-control": "no-store",
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "permissions-policy": "camera=(), geolocation=(), microphone=(), publickey-credentials-create=(self), publickey-credentials-get=(self)",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
} as const;

const FILES: Record<string, { type: string; body: string }> = {
  "/": { type: "text/html; charset=utf-8", body: pageHtml },
  "/page.css": { type: "text/css; charset=utf-8", body: pageStyle },
  "/page.js": { type: "text/javascript; charset=utf-8", body: pageScript },
  "/launchpad-mail.css": { type: "text/css; charset=utf-8", body: launchpadMailStyle },
  "/launchpad-mail.js": { type: "text/javascript; charset=utf-8", body: launchpadMailScript },
  "/oauth-callback.js": { type: "text/javascript; charset=utf-8", body: oauthCallbackScript },
};

class Refusal extends Error {
  constructor(readonly status: number, readonly text: string) {
    super(text);
  }
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new Refusal(413, "The request is too large.");
    chunks.push(chunk as Buffer);
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // Refused below.
  }
  throw new Refusal(400, "The request is not valid.");
}

function answer(response: ServerResponse, status: number, body: Record<string, unknown>, headers: Record<string, string> = {}): void {
  response.writeHead(status, { ...HEADERS, "content-type": "application/json; charset=utf-8", ...headers }).end(JSON.stringify(body));
}

/** The same text for the same content, whatever the order of its fields is. */
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (!value || typeof value !== "object") return JSON.stringify(value) ?? "null";
  const fields = Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => (a < b ? -1 : 1));
  return `{${fields.map(([key, item]) => `${JSON.stringify(key)}:${stable(item)}`).join(",")}}`;
}

/** A passkey confirms one action with exactly this content. The password is left out, because it is sent only once. */
function confirmPurpose(action: unknown, input: unknown): string {
  const { password: _password, ...shown } = input && typeof input === "object" ? input as Record<string, unknown> : {};
  return `confirm ${createHash("sha256").update(stable([action, shown])).digest("base64url")}`;
}

/** What the root command and the page share: the code of the terminal, and a new passkey that waits for the terminal. */
export class OperatorDesk {
  readonly code: OneTimeCode;
  pending: { passkey: Passkey; owner: string; device: string; person: string } | undefined;
  /** Ends registrations that began with an earlier code. */
  endRegistrations: () => void = () => undefined;
  /** Signs everyone out of the page. */
  endSessions: () => void = () => undefined;

  constructor(now?: () => number) {
    this.code = new OneTimeCode(now);
  }
}

export interface OperatorPageOptions {
  manager: AccountManager;
  desk: OperatorDesk;
  settingsPath: string;
  certificatePath: string;
  keyPath: string;
  host: string;
  tailnet: {
    isPeer(peerIp: string): boolean;
    identifyPerson(peerIp: string): Promise<TailnetPerson>;
    identifyLocal(): Promise<{ nodeId: string }>;
  };
  audit: (event: GatewayAuditEvent) => void;
  now?: () => number;
  /** Instead of the port in the settings. Only tests set it. */
  port?: number;
}

/** The page of the operator. It answers only their own devices, and only after a passkey or a code of a root command. */
export class OperatorPageServer {
  readonly #sessions: Sessions;
  readonly #challenges: Challenges;
  readonly #people = new WeakMap<object, Promise<TailnetPerson>>();
  #server: HttpsServer | undefined;
  #certificateTime = 0;
  /** When refusals were recorded. Somebody who tries again and again must not fill the audit log. */
  readonly #refusals: number[] = [];
  #timer: NodeJS.Timeout | undefined;

  readonly #options: OperatorPageOptions;

  constructor(options: OperatorPageOptions) {
    this.#options = options;
    this.#sessions = new Sessions(options.now);
    this.#challenges = new Challenges(options.now);
    options.desk.endSessions = () => this.#sessions.endAll();
    options.desk.endRegistrations = () => this.#challenges.drop("register");
  }

  async start(): Promise<number> {
    const { certificatePath, host, keyPath, settingsPath } = this.#options;
    const port = this.#options.port ?? Number(new URL(readPageSettings(settingsPath).origin).port);
    this.#certificateTime = statSync(certificatePath).mtimeMs;
    const server = createHttpsServer({
      cert: readFileSync(certificatePath), key: readFileSync(keyPath), minVersion: "TLSv1.2", handshakeTimeout: 10_000,
    }, (request, response) => {
      void this.#route(request, response).catch((error: unknown) => {
        if (response.headersSent) response.destroy();
        else if (error instanceof Refusal) answer(response, error.status, { problem: "refused", text: error.text });
        else answer(response, 500, { problem: "internal", text: "Something went wrong here." });
      });
    });
    // Before TLS, so that programs on this machine cannot use up the connections.
    server.on("connection", (socket) => {
      const { localAddress, remoteAddress } = socket;
      if (!remoteAddress || remoteAddress === localAddress || !this.#options.tailnet.isPeer(remoteAddress)) socket.destroy();
    });
    server.maxConnections = 64;
    server.requestTimeout = 30_000;
    this.#server = server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, resolve);
    });
    // A timer of the system renews the certificate.
    this.#timer = setInterval(() => this.renewCertificate(), 60 * 60_000);
    this.#timer.unref();
    return (server.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    clearInterval(this.#timer);
    this.#sessions.endAll();
    const server = this.#server;
    this.#server = undefined;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  /** Takes over a renewed certificate. Connections that are open keep the old one. */
  renewCertificate(): void {
    try {
      const { certificatePath, keyPath } = this.#options;
      const time = statSync(certificatePath).mtimeMs;
      if (time === this.#certificateTime) return;
      this.#server?.setSecureContext({ cert: readFileSync(certificatePath), key: readFileSync(keyPath), minVersion: "TLSv1.2" });
      this.#certificateTime = time;
    } catch {
      // The old certificate stays in use, and the next hour tries again.
    }
  }

  /** A connection keeps its peer, so one lookup for each connection is enough. */
  #person(request: IncomingMessage): Promise<TailnetPerson> {
    const known = this.#people.get(request.socket);
    if (known) return known;
    const person = (async () => {
      const { localAddress, remoteAddress } = request.socket;
      if (!remoteAddress || remoteAddress === localAddress) throw new Error("request came from this machine");
      const [peer, local] = await Promise.all([this.#options.tailnet.identifyPerson(remoteAddress), this.#options.tailnet.identifyLocal()]);
      // Agents run on this machine.
      if (peer.nodeId === local.nodeId) throw new Error("request came from this machine");
      return peer;
    })();
    this.#people.set(request.socket, person);
    return person;
  }

  async #route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    let settings = readPageSettings(this.#options.settingsPath);
    if (request.headers.host !== new URL(settings.origin).host) throw new Refusal(421, "This page has another address.");
    const person = await this.#person(request).catch(() => {
      throw new Refusal(403, "This page opens only on the operator's own devices, and not on the server itself.");
    });
    if (settings.owner && settings.owner !== person.userId) throw new Refusal(403, "This page opens only on the operator's own devices, and not on the server itself.");

    const parsedUrl = new URL(request.url ?? "/", settings.origin);
    const path = parsedUrl.pathname;
    if (request.method === "GET") {
      if (path === "/oauth/google/callback") {
        const state = parsedUrl.searchParams.get("state") ?? "";
        const code = parsedUrl.searchParams.get("code") ?? undefined;
        const oauthError = parsedUrl.searchParams.get("error") ?? undefined;
        if (!state) throw new Refusal(400, "The sign-in callback is missing state.");
        await this.#options.manager
          .completeGoogleOAuth({ state, ...(code ? { code } : {}), ...(oauthError ? { error: oauthError } : {}) }, { id: "operator:oauth", nodeId: person.nodeId })
          .catch(() => undefined);
        // Never reflect OAuth parameters or errors into HTML; the opener reads completion via authenticated /api/do/oauth/google/status.
        response.writeHead(200, { ...HEADERS, "content-type": "text/html; charset=utf-8" }).end(oauthCallbackHtml);
        return;
      }
      if (path === "/favicon.ico") {
        response.writeHead(204, HEADERS).end();
        return;
      }
      const file = Object.hasOwn(FILES, path) ? FILES[path] : undefined;
      if (!file) throw new Refusal(404, "There is nothing here.");
      response.writeHead(200, { ...HEADERS, "content-type": file.type }).end(file.body);
      return;
    }
    if (request.method !== "POST" || !path.startsWith("/api/")) throw new Refusal(405, "This is not possible here.");
    // Another site can neither set these nor send JSON without asking first, and nobody allows that here.
    const site = request.headers["sec-fetch-site"];
    if (request.headers.origin !== settings.origin || (site !== undefined && site !== "same-origin") || !/^application\/json\b/.test(request.headers["content-type"] ?? "")) {
      throw new Refusal(403, "The request did not come from this page.");
    }
    const token = (request.headers.cookie ?? "").split(/; */).find((item) => item.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
    const body = await readJson(request);
    // A device may have been removed while the request came in.
    settings = readPageSettings(this.#options.settingsPath);
    const pageToken = request.headers["x-page-token"];
    const session = this.#sessions.find(token, typeof pageToken === "string" ? pageToken : undefined, person.nodeId, settings.passkeys);
    await this.#api(path.slice("/api/".length), body, { response, settings, person, session, token });
  }

  async #api(
    name: string, body: Record<string, unknown>,
    { response, settings, person, session, token }: {
      response: ServerResponse; settings: PageSettings; person: TailnetPerson; session: Session | undefined; token: string | undefined;
    },
  ): Promise<void> {
    const passkeyRequest = (purpose: string) => ({
      challenge: this.#challenges.create(person.nodeId, purpose),
      rp_id: new URL(settings.origin).hostname,
      passkeys: settings.passkeys.map((item) => item.id),
    });
    const signedBy = (value: unknown, purpose: string): Passkey => {
      try {
        const given = value && typeof value === "object" ? value as Record<string, unknown> : {};
        return checkPasskey(given, { challenge: this.#challenges.use(given.challenge, person.nodeId, purpose), origin: settings.origin, passkeys: settings.passkeys });
      } catch {
        recordRefusal("page.passkey.refused");
        throw new Refusal(403, "The passkey was not accepted. Try again.");
      }
    };
    const record = (action: string, operatorId = "operator:unknown") => this.#options.audit({
      occurredAt: new Date(this.#options.now?.() ?? Date.now()).toISOString(), runId: operatorId, nodeId: person.nodeId, grantId: "account-page", action,
    });
    const open = (operatorId: string, passkeyId: string | null) => {
      record("page.sign_in", operatorId);
      const { cookie, pageToken } = this.#sessions.open({ operatorId, nodeId: person.nodeId, passkeyId });
      answer(response, 200, { page_token: pageToken }, { "set-cookie": `${COOKIE}=${cookie}; Path=/; Secure; HttpOnly; SameSite=Strict` });
    };
    const recordRefusal = (action: string) => {
      const now = this.#options.now?.() ?? Date.now();
      while (this.#refusals[0] !== undefined && this.#refusals[0] <= now - 60_000) this.#refusals.shift();
      if (this.#refusals.length >= 5) return;
      this.#refusals.push(now);
      record(action);
    };
    const useCode = (purpose: "sign_in" | "register") => {
      if (this.#options.desk.code.use(body.code, purpose)) return;
      recordRefusal("page.code.refused");
      throw new Refusal(403, "The code is wrong or no longer valid. Get a new one on the server.");
    };

    switch (name) {
      case "welcome":
        // Before a first device is registered, nobody is known to be the operator, so the word stays hidden.
        return answer(response, 200, { word: settings.owner ? settings.word : null, passkeys: settings.passkeys.length > 0, signed_in: session !== undefined });
      case "sign-in/request":
        return answer(response, 200, passkeyRequest("sign-in"));
      case "sign-in": {
        const { id } = signedBy(body, "sign-in");
        return open(`operator:${id.slice(0, 12)}`, id);
      }
      case "sign-in/code":
        useCode("sign_in");
        return open("operator:code", null);
      case "sign-out":
        this.#sessions.end(token);
        return answer(response, 200, {}, { "set-cookie": `${COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0` });
      case "register/request":
        useCode("register");
        return answer(response, 200, passkeyRequest("register"));
      case "register": {
        let passkey: Passkey;
        try {
          passkey = newPasskey(body, {
            challenge: this.#challenges.use(body.challenge, person.nodeId, "register"),
            origin: settings.origin,
            name: typeof body.name === "string" ? body.name : "",
            now: new Date(this.#options.now?.() ?? Date.now()),
          });
        } catch {
          throw new Refusal(400, "This device could not be registered. Get a new code on the server and try again.");
        }
        this.#options.desk.pending = { passkey, owner: person.userId, device: person.device, person: person.person };
        record("page.device.asked");
        return answer(response, 200, {});
      }
    }

    if (!session) throw new Refusal(401, "Sign in first.");
    const operator: Operator = { id: session.operatorId, nodeId: session.nodeId };
    if (name === "confirm/request") {
      return answer(response, 200, session.passkeyId === null ? { by_code: true } : passkeyRequest(confirmPurpose(body.action, body.input)));
    }
    const action = name.replace(/^do\//, "");
    if (!name.startsWith("do/") || !isAction(action)) throw new Refusal(404, "There is nothing here.");
    if (guardedActions.has(action) && session.passkeyId !== null) signedBy(body.confirm, confirmPurpose(action, body.input));
    const result = await runAction(this.#options.manager, action, body.input ?? {}, operator, {
      googleRedirectUri: `${settings.origin}/oauth/google/callback`,
    });
    return answer(response, result.status, result.body);
  }
}

/** The same actions for the root command, on a socket in a directory that only the service and root may list. */
export class OperatorSocketServer {
  readonly #server: Server;

  constructor(private readonly options: { manager: AccountManager; desk: OperatorDesk; socketPath: string; audit: (event: GatewayAuditEvent) => void }) {
    this.#server = createHttpServer((request, response) => {
      void this.#route(request, response).catch(() => {
        if (!response.headersSent) answer(response, 500, { problem: "internal", text: "Something went wrong here." });
      });
    });
  }

  async start(): Promise<void> {
    await rm(this.options.socketPath, { force: true });
    await new Promise<void>((resolve, reject) => {
      this.#server.once("error", reject);
      this.#server.listen(this.options.socketPath, resolve);
    });
    await chmod(this.options.socketPath, 0o600);
  }

  async stop(): Promise<void> {
    this.#server.closeAllConnections();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
    await rm(this.options.socketPath, { force: true });
  }

  async #route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const name = (request.url ?? "/").slice(1);
    const { desk, manager } = this.options;
    if (request.method !== "POST") return answer(response, 405, {});
    const body = await readJson(request);
    if (name === "code/sign-in") return answer(response, 200, { code: desk.code.create("sign_in") });
    if (name === "code/register") {
      desk.pending = undefined;
      desk.endRegistrations();
      return answer(response, 200, { code: desk.code.create("register") });
    }
    if (name === "pending") {
      const pending = desk.pending;
      desk.pending = undefined;
      return answer(response, 200, pending ? { ...pending } : {});
    }
    if (name === "devices/added" || name === "devices/removed") {
      if (name === "devices/removed") desk.endSessions();
      this.options.audit({
        occurredAt: new Date().toISOString(), runId: "operator:terminal", nodeId: "owner-admin", grantId: "account-page", action: `page.device.${name.slice(8)}`,
      });
      return answer(response, 200, {});
    }
    if (!isAction(name)) return answer(response, 404, {});
    const result: ApiAnswer = await runAction(manager, name, body, { id: "operator:terminal", nodeId: "owner-admin" });
    answer(response, result.status, result.body);
  }
}
