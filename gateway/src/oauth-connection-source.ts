import { isIP } from "node:net";
import { isDeepStrictEqual } from "node:util";

import { CheckFailure, type CheckReason } from "./connection-check.js";
import type { MailServerEndpoint, MailboxConnection, MailboxConnectionSource } from "./imap-smtp-provider.js";
import { CredentialVault, type JsonValue, type MailboxSecret } from "./vault.js";

const TOKEN_REFRESH_BUFFER_MS = 5 * 60 * 1_000;

interface PasswordAuth {
  type: "password";
  password: string;
}

interface OAuthAuth {
  type: "oauth2";
  tokenEndpoint: string;
  clientId: string;
  clientSecret?: string;
  refreshToken: string;
}

export interface ParsedMailboxSecret {
  mailboxAddress: string;
  username: string;
  smtpUsername?: string;
  displayName?: string;
  sendAs?: string;
  sendAsOptions: string[];
  labels: string[];
  imap: MailServerEndpoint;
  smtp: MailServerEndpoint;
  auth: PasswordAuth | OAuthAuth;
}

interface CachedAccessToken {
  value: string;
  expiresAt: number;
}

/** A sign-in server that does not answer must not hold up mail operations. */
const TOKEN_TIMEOUT_MS = 15_000;
const REFRESH_FAILED = "mailbox OAuth token refresh failed";

function refreshFailure(status: number, body: unknown): CheckReason {
  const code = body && typeof body === "object" ? (body as { error?: unknown }).error : undefined;
  if (code === "invalid_grant" || code === "interaction_required") return "consent_ended";
  if (code === "invalid_client" || code === "unauthorized_client") return "registration_refused";
  if (status === 429) return "asked_to_wait";
  return status >= 500 ? "unreachable" : "other";
}

export interface VaultMailboxConnectionSourceOptions {
  vault: CredentialVault;
  /** Where an account can move to while its token is renewed. */
  other?: CredentialVault;
  fetch?: typeof globalThis.fetch;
  now?: () => Date;
  tokenTimeoutMs?: number;
}

function requiredString(value: JsonValue | undefined, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`mailbox ${label} is invalid`);
  return value;
}

export function storedEndpoint(value: JsonValue | undefined, label: string): MailServerEndpoint {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`mailbox ${label} is invalid`);
  const host = requiredString(value.host, `${label}.host`);
  const port = value.port;
  const secure = value.secure;
  if (!Number.isSafeInteger(port) || (port as number) <= 0 || (port as number) > 65_535 || typeof secure !== "boolean") {
    throw new Error(`mailbox ${label} is invalid`);
  }
  return { host, port: port as number, secure };
}

function parseAuth(value: JsonValue | undefined): PasswordAuth | OAuthAuth {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("mailbox auth is invalid");
  if (value.type === "password") {
    return { type: "password", password: requiredString(value.password, "auth.password") };
  }
  if (value.type === "oauth2") {
    const tokenEndpoint = requiredString(value.tokenEndpoint, "auth.tokenEndpoint");
    const parsedUrl = new URL(tokenEndpoint);
    if (
      parsedUrl.protocol !== "https:" ||
      parsedUrl.username ||
      parsedUrl.password ||
      parsedUrl.hostname === "localhost" ||
      isIP(parsedUrl.hostname) !== 0
    ) {
      throw new Error("mailbox OAuth token endpoint must be a public HTTPS hostname");
    }
    return {
      type: "oauth2",
      tokenEndpoint,
      clientId: requiredString(value.clientId, "auth.clientId"),
      ...(typeof value.clientSecret === "string" && value.clientSecret
        ? { clientSecret: value.clientSecret }
        : {}),
      refreshToken: requiredString(value.refreshToken, "auth.refreshToken"),
    };
  }
  throw new Error("mailbox auth type is invalid");
}

const SIMPLE_EMAIL = /^[^\s@"<>(),:;\\[\]]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/i;

function optionalDisplayName(value: JsonValue | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 120 || /[\p{Cc}\p{Cf}]/u.test(trimmed)) return undefined;
  return trimmed;
}

function parseSendAsOptions(value: JsonValue | undefined, mailboxAddress: string): string[] {
  const seen = new Set<string>([mailboxAddress.toLowerCase()]);
  const result = [mailboxAddress];
  if (!Array.isArray(value)) return result;
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > 254 || /[\p{Cc}\p{Cf}]/u.test(trimmed) || !SIMPLE_EMAIL.test(trimmed)) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(trimmed);
  }
  return result;
}

function parseLabels(value: JsonValue | undefined): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > 40 || /[\p{Cc}\p{Cf}]/u.test(trimmed)) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(trimmed);
    if (result.length >= 20) break;
  }
  return result;
}

export function parseSecret(secret: MailboxSecret): ParsedMailboxSecret {
  const mailboxAddress = requiredString(secret.mailboxAddress, "mailboxAddress");
  const sendAsOptions = parseSendAsOptions(secret.sendAsOptions, mailboxAddress);
  const rawSendAs = typeof secret.sendAs === "string" ? secret.sendAs.trim() : undefined;
  const sendAs = rawSendAs
    ? sendAsOptions.find((candidate) => candidate.toLowerCase() === rawSendAs.toLowerCase())
    : undefined;
  const displayName = optionalDisplayName(secret.displayName);
  return {
    mailboxAddress,
    username: requiredString(secret.username, "username"),
    ...(secret.smtpUsername === undefined ? {} : { smtpUsername: requiredString(secret.smtpUsername, "smtpUsername") }),
    ...(displayName === undefined ? {} : { displayName }),
    ...(sendAs === undefined ? {} : { sendAs }),
    sendAsOptions,
    labels: parseLabels(secret.labels),
    imap: storedEndpoint(secret.imap, "imap"),
    smtp: storedEndpoint(secret.smtp, "smtp"),
    auth: parseAuth(secret.auth),
  };
}

export class VaultMailboxConnectionSource implements MailboxConnectionSource {
  readonly #cache = new Map<string, CachedAccessToken>();
  /** A provider may accept a refresh token only once, so calls at the same time share one renewal. */
  readonly #renewals = new Map<string, Promise<string>>();
  readonly #fetch: typeof globalThis.fetch;
  readonly #now: () => Date;
  readonly #tokenTimeoutMs: number;
  readonly #vault: CredentialVault;
  readonly #other: CredentialVault | undefined;

  constructor(options: VaultMailboxConnectionSourceOptions) {
    this.#vault = options.vault;
    this.#other = options.other;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#now = options.now ?? (() => new Date());
    const tokenTimeoutMs = options.tokenTimeoutMs ?? TOKEN_TIMEOUT_MS;
    if (!Number.isSafeInteger(tokenTimeoutMs) || tokenTimeoutMs <= 0 || tokenTimeoutMs > 2_147_483_647) {
      throw new Error("tokenTimeoutMs must be a positive integer");
    }
    this.#tokenTimeoutMs = tokenTimeoutMs;
  }

  /** Makes the next connection get a new access token. A renewal that is running counts as one. */
  renewNext(grantId: string): void {
    this.#cache.delete(grantId);
  }

  /** Drops everything of a login that was replaced or moved. */
  forget(grantId: string): void {
    this.#cache.delete(grantId);
    this.#renewals.delete(grantId);
  }

  async getConnection(grantId: string): Promise<MailboxConnection> {
    const rawSecret = this.#vault.get(grantId);
    if (!rawSecret) throw new Error("mailbox grant credentials were not found");
    const secret = parseSecret(rawSecret);
    const identityFields = {
      ...(secret.displayName ? { displayName: secret.displayName } : {}),
      ...(secret.sendAs ? { sendAs: secret.sendAs } : {}),
    };
    if (secret.auth.type === "password") {
      return {
        mailboxAddress: secret.mailboxAddress,
        username: secret.username,
        ...(secret.smtpUsername ? { smtpUsername: secret.smtpUsername } : {}),
        ...identityFields,
        password: secret.auth.password,
        imap: secret.imap,
        smtp: secret.smtp,
      };
    }

    const cached = this.#cache.get(grantId);
    if (cached && cached.expiresAt - TOKEN_REFRESH_BUFFER_MS > this.#now().getTime()) {
      return {
        mailboxAddress: secret.mailboxAddress,
        username: secret.username,
        ...identityFields,
        accessToken: cached.value,
        imap: secret.imap,
        smtp: secret.smtp,
      };
    }

    let renewal = this.#renewals.get(grantId);
    if (!renewal) {
      renewal = this.#renew(grantId, rawSecret, secret.auth);
      this.#renewals.set(grantId, renewal);
      const done = () => {
        if (this.#renewals.get(grantId) === renewal) this.#renewals.delete(grantId);
      };
      renewal.then(done, done);
    }
    return {
      mailboxAddress: secret.mailboxAddress,
      username: secret.username,
      ...identityFields,
      accessToken: await renewal,
      imap: secret.imap,
      smtp: secret.smtp,
    };
  }

  async #renew(grantId: string, rawSecret: MailboxSecret, auth: OAuthAuth): Promise<string> {
    const form = new URLSearchParams({
      grant_type: "refresh_token",
      client_id: auth.clientId,
      refresh_token: auth.refreshToken,
    });
    if (auth.clientSecret) form.set("client_secret", auth.clientSecret);
    const response = await this.#fetch(auth.tokenEndpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form,
      redirect: "error",
      signal: AbortSignal.timeout(this.#tokenTimeoutMs),
    }).catch(() => {
      throw new CheckFailure("unreachable", REFRESH_FAILED);
    });
    if (!response.ok) throw new CheckFailure(refreshFailure(response.status, await response.json().catch(() => undefined)), REFRESH_FAILED);
    const token: unknown = await response.json();
    if (!token || typeof token !== "object") throw new Error("mailbox OAuth token response is invalid");
    const fields = token as { access_token?: unknown; expires_in?: unknown; refresh_token?: unknown };
    if (
      typeof fields.access_token !== "string" ||
      !fields.access_token ||
      typeof fields.expires_in !== "number" ||
      !Number.isFinite(fields.expires_in) ||
      fields.expires_in <= 0
    ) {
      throw new Error("mailbox OAuth token response is invalid");
    }
    // The operator may have connected the account again in the meantime. Then this answer belongs to the old login.
    const has = (vault: CredentialVault | undefined) => isDeepStrictEqual(vault?.get(grantId)?.auth, rawSecret.auth);
    const home = has(this.#vault) ? this.#vault : has(this.#other) ? this.#other : undefined;
    const renewed = typeof fields.refresh_token === "string" && fields.refresh_token && fields.refresh_token !== auth.refreshToken;
    if (home && renewed) this.#saveRefreshToken(home, grantId, fields.refresh_token as string);
    if (home !== this.#vault) throw new Error("mailbox login was replaced meanwhile; try again");
    this.#cache.set(grantId, {
      value: fields.access_token,
      expiresAt: this.#now().getTime() + fields.expires_in * 1_000,
    });

    return fields.access_token;
  }

  #saveRefreshToken(vault: CredentialVault, grantId: string, refreshToken: string): void {
    const summary = vault.list().find((grant) => grant.grantId === grantId);
    const secret = vault.get(grantId);
    if (!summary || !secret || !secret.auth || typeof secret.auth !== "object" || Array.isArray(secret.auth)) throw new Error("mailbox auth is invalid");
    vault.put({
      grantId, label: summary.label, provider: summary.provider, secret: { ...secret, auth: { ...secret.auth, refreshToken } }, laterThan: summary.updatedAt,
    });
  }
}
