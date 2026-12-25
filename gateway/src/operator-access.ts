import { createHash, createPublicKey, randomBytes, randomInt, timingSafeEqual, verify } from "node:crypto";
import { readFileSync } from "node:fs";

import { z } from "zod";

const base64url = z.string().regex(/^[A-Za-z0-9_-]+$/);
const passkey = z.object({
  id: base64url.max(1_400),
  /** SubjectPublicKeyInfo. */
  public_key: base64url.max(1_400),
  name: z.string().trim().min(1).max(40),
  added_at: z.string().max(40),
}).strict();
export type Passkey = z.infer<typeof passkey>;

const settingsSchema = z.object({
  origin: z.string().regex(/^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)+:[0-9]{2,5}$/),
  /** The operator chose it. The page shows it before anything is entered. */
  word: z.string().trim().min(3).max(60),
  /** The Tailscale user whose devices may open the page. The first registered device sets it. */
  owner: z.string().regex(/^[0-9]{1,30}$/).nullable(),
  passkeys: z.array(passkey).max(20),
}).strict();
export type PageSettings = z.infer<typeof settingsSchema>;

/** Throws if the service could not read them later. */
export function checkPageSettings(value: unknown): PageSettings {
  return settingsSchema.parse(value);
}

/** Root owns this file, and the service only reads it. Otherwise whoever takes over the service could add a passkey. */
export function readPageSettings(path: string): PageSettings {
  try {
    return checkPageSettings(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    throw new Error("the settings of the account page are invalid");
  }
}

export function sameSecret(left: string, right: string): boolean {
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(left), digest(right));
}

const FLAG_PRESENT = 0x01;
const FLAG_VERIFIED = 0x04;
const FLAG_HAS_KEY = 0x40;

function decode(value: unknown): Buffer {
  return Buffer.from(base64url.max(8_192).parse(value), "base64url");
}

/** The browser writes the origin and the challenge here, and the passkey signs them. */
function checkClientData(raw: Buffer, type: string, challenge: string, origin: string): void {
  const data = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
  if (data.type !== type || data.origin !== origin || data.crossOrigin === true || typeof data.challenge !== "string" || !sameSecret(data.challenge, challenge)) {
    throw new Error("passkey answer does not belong to this request");
  }
}

function checkAuthenticatorData(raw: Buffer, origin: string): number {
  const rpId = new URL(origin).hostname;
  if (raw.length < 37 || !raw.subarray(0, 32).equals(createHash("sha256").update(rpId).digest())) throw new Error("passkey belongs to another site");
  const flags = raw[32]!;
  // Verified means that the device checked a face, a fingerprint, or a PIN.
  if ((flags & FLAG_PRESENT) === 0 || (flags & FLAG_VERIFIED) === 0) throw new Error("the device did not check who uses it");
  return flags;
}

function publicKey(value: string) {
  const key = createPublicKey({ key: Buffer.from(value, "base64url"), format: "der", type: "spki" });
  const details = key.asymmetricKeyDetails;
  const accepted = (key.asymmetricKeyType === "ec" && details?.namedCurve === "prime256v1") ||
    (key.asymmetricKeyType === "rsa" && (details?.modulusLength ?? 0) >= 2_048);
  if (!accepted) throw new Error("passkey has an unsupported key");
  return key;
}

/** Checks a new passkey. The one-time code of the root command proves who registers it. */
export function newPasskey(answer: Record<string, unknown>, expected: { challenge: string; origin: string; name: string; now: Date }): Passkey {
  checkClientData(decode(answer.client_data), "webauthn.create", expected.challenge, expected.origin);
  const data = decode(answer.authenticator_data);
  if ((checkAuthenticatorData(data, expected.origin) & FLAG_HAS_KEY) === 0) throw new Error("passkey data is incomplete");
  const id = base64url.parse(answer.id);
  const length = data.readUInt16BE(53);
  if (!data.subarray(55, 55 + length).equals(Buffer.from(id, "base64url"))) throw new Error("passkey data is inconsistent");
  publicKey(base64url.parse(answer.public_key));
  return passkey.parse({ id, public_key: answer.public_key, name: expected.name, added_at: expected.now.toISOString() });
}

/** Checks a signature of a registered passkey, and returns that passkey. */
export function checkPasskey(answer: Record<string, unknown>, expected: { challenge: string; origin: string; passkeys: Passkey[] }): Passkey {
  const known = expected.passkeys.find((item) => item.id === answer.id);
  if (!known) throw new Error("passkey is not registered");
  const clientData = decode(answer.client_data);
  checkClientData(clientData, "webauthn.get", expected.challenge, expected.origin);
  const data = decode(answer.authenticator_data);
  checkAuthenticatorData(data, expected.origin);
  const signed = Buffer.concat([data, createHash("sha256").update(clientData).digest()]);
  if (!verify("sha256", signed, publicKey(known.public_key), decode(answer.signature))) throw new Error("passkey signature is wrong");
  return known;
}

const CODE_LETTERS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const CODE_LIFETIME_MS = 10 * 60_000;
const CODE_TRIES = 5;

/** A code that a root command shows once. A new one replaces the one before. */
export class OneTimeCode {
  readonly #now: () => number;
  #current: { code: string; purpose: "sign_in" | "register"; expiresAt: number; tries: number } | undefined;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  create(purpose: "sign_in" | "register"): string {
    const code = Array.from({ length: 12 }, () => CODE_LETTERS[randomInt(CODE_LETTERS.length)]).join("");
    this.#current = { code, purpose, expiresAt: this.#now() + CODE_LIFETIME_MS, tries: 0 };
    return code.replace(/(.{4})(?=.)/g, "$1-");
  }

  use(value: unknown, purpose: "sign_in" | "register"): boolean {
    const current = this.#current;
    if (!current || current.purpose !== purpose || current.expiresAt < this.#now() || typeof value !== "string") return false;
    current.tries += 1;
    const right = sameSecret(value.toUpperCase().replace(/[^A-Z0-9]/g, ""), current.code);
    if (right || current.tries >= CODE_TRIES) this.#current = undefined;
    return right;
  }
}

export interface Session {
  /** As the audit log records it. */
  operatorId: string;
  nodeId: string;
  expiresAt: number;
  /** Null where a code of the root command opened it. Then there is no passkey to ask again. */
  passkeyId: string | null;
}

const SESSION_MS = 15 * 60_000;

export class Sessions {
  readonly #now: () => number;
  readonly #sessions = new Map<string, Session & { pageToken: string }>();

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  /**
   * The browser sends the cookie to every port of this host name. So a session needs a second value too, which only the
   * open page knows.
   */
  open(session: Omit<Session, "expiresAt">): { cookie: string; pageToken: string } {
    this.#clean();
    if (this.#sessions.size >= 20) this.#sessions.delete(this.#sessions.keys().next().value!);
    const cookie = randomBytes(32).toString("base64url");
    const pageToken = randomBytes(32).toString("base64url");
    this.#sessions.set(createHash("sha256").update(cookie).digest("hex"), { ...session, pageToken, expiresAt: this.#now() + SESSION_MS });
    return { cookie, pageToken };
  }

  /** A session works only on the device that opened it, and only as long as its passkey is registered. */
  find(cookie: string | undefined, pageToken: string | undefined, nodeId: string, passkeys: Passkey[]): Session | undefined {
    this.#clean();
    const session = cookie ? this.#sessions.get(createHash("sha256").update(cookie).digest("hex")) : undefined;
    if (!session || session.nodeId !== nodeId || !pageToken || !sameSecret(pageToken, session.pageToken)) return undefined;
    return session.passkeyId === null || passkeys.some((item) => item.id === session.passkeyId) ? session : undefined;
  }

  end(token: string | undefined): void {
    if (token) this.#sessions.delete(createHash("sha256").update(token).digest("hex"));
  }

  endAll(): void {
    this.#sessions.clear();
  }

  #clean(): void {
    for (const [key, session] of this.#sessions) if (session.expiresAt <= this.#now()) this.#sessions.delete(key);
  }
}

/** Challenges for passkeys. Each one works once, for one minute or two, on one device, and for one purpose. */
export class Challenges {
  readonly #now: () => number;
  readonly #open = new Map<string, { nodeId: string; purpose: string; expiresAt: number }>();

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  create(nodeId: string, purpose: string): string {
    for (const [key, value] of this.#open) if (value.expiresAt <= this.#now()) this.#open.delete(key);
    if (this.#open.size >= 100) this.#open.delete(this.#open.keys().next().value!);
    const challenge = randomBytes(32).toString("base64url");
    this.#open.set(challenge, { nodeId, purpose, expiresAt: this.#now() + 120_000 });
    return challenge;
  }

  /** Ends everything that was begun for one purpose. */
  drop(purpose: string): void {
    for (const [key, value] of this.#open) if (value.purpose === purpose) this.#open.delete(key);
  }

  use(challenge: unknown, nodeId: string, purpose: string): string {
    const found = typeof challenge === "string" ? this.#open.get(challenge) : undefined;
    if (typeof challenge !== "string" || !found) throw new Error("the request took too long");
    this.#open.delete(challenge);
    if (found.nodeId !== nodeId || found.purpose !== purpose || found.expiresAt <= this.#now()) throw new Error("the request took too long");
    return challenge;
  }
}
