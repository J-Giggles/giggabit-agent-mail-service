import { createHash, randomBytes } from "node:crypto";
import { createSocket, type Socket } from "node:dgram";
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

import type { AccountStore, PendingRevocation } from "./account-store.js";
import { checkConnection, checkReasons, reasonOf, serverReasons, syncInboxConnection, type CheckReason } from "./connection-check.js";
import type { GatewayAuditEvent } from "./gateway.js";
import type { MailboxConnection } from "./imap-smtp-provider.js";
import { microsoftOAuthBase } from "./microsoft-tenant.js";
import { parseSecret, storedEndpoint, type ParsedMailboxSecret, type VaultMailboxConnectionSource } from "./oauth-connection-source.js";
import type { OAuthProviderConfig } from "./operator-config.js";
import { defaultOutboundLimits } from "./outbound-limits.js";
import type { CredentialVault, MailboxGrantSummary, MailboxSecret } from "./vault.js";

/** Who asked, as the audit log records it. */
export interface Operator {
  id: string;
  nodeId: string;
}

const MOVED = "If the mailboxes have moved to another provider, reconnect them with its servers.";
const NO_SERVER = "The mail server of this account is not stored. Choose Reconnect and enter it.";
const problems = {
  unknown_account: "This account does not exist.",
  wrong_kind: "This account signs in another way.",
  invalid_server: "Enter the server's name, such as mail.example.com, and a port between 1 and 65535.",
  password_missing: "Enter the password.",
  too_soon: "This account was tested a moment ago. Wait a little, so that the provider does not lock it.",
  too_many: "There were too many sign-ins. Wait 15 minutes, so that the provider does not lock the account.",
  invalid_username: "Enter the login name of this account.",
  no_server: NO_SERVER,
  invalid_address: "Enter the whole mail address, such as name@example.com, and a name for the account.",
  invalid_settings: "One or more account settings are invalid.",
  exists: "This address is connected already. Look for it in the list and reconnect it there.",
  unreadable: checkReasons.unreadable.text,
  replaced: "This account was changed meanwhile. Nothing was changed now. Try again.",
  oauth_not_configured: "This OAuth provider is not configured on this server.",
  oauth_expired: "This sign-in flow expired or was already used. Start again.",
  oauth_failed: "The provider sign-in could not be completed. Try again.",
  pending_not_found: "This reminder was already dismissed.",
} as const;
export type ManagerProblem = keyof typeof problems;

/** Its message is fixed and holds nothing private. */
export class ManagerError extends Error {
  constructor(readonly problem: ManagerProblem) {
    super(problems[problem]);
  }
}

export interface AccountView {
  id: string;
  label: string;
  address: string;
  provider: "google" | "microsoft" | "password";
  state: "works" | "needs_you" | "unknown";
  reason: CheckReason | "not_tested" | "no_server";
  text: string;
  tested_at: string | null;
  last_sync_at: string | null;
  display_name: string;
  send_as: string;
  send_as_options: string[];
  labels: string[];
  revision: string;
  /** Whether agents may use this account. It is all of them or none. */
  agents: boolean;
  /** Whether Email Manager has active scoped access to this connected account. */
  email_manager: boolean;
  /** Only for accounts with a password. The host of a server that is not stored is empty. */
  servers?: { imap: MailServer; smtp: MailServer };
  /** The login name, for accounts with a password. */
  username?: string;
  /** The stored server is one that only the admin command accepts. */
  local_server?: true;
}
export interface MailServer {
  host: string;
  port: number;
  /** TLS from the first byte. Otherwise the connection switches to TLS before the sign-in. */
  implicit_tls: boolean;
}
export interface PasswordLogin {
  imap: MailServer;
  smtp: MailServer;
  password: string;
  /** Without one, a reconnected account keeps its login name, and a new one uses its address. */
  username?: string | undefined;
  /** Optimistic concurrency revision when supplied by the UI. */
  revision?: string | undefined;
}
export interface NewAccount extends PasswordLogin {
  label: string;
  address: string;
}
export interface AccountUpdateInput {
  revision: string;
  label: string;
  display_name: string;
  send_as: string;
  labels: string[];
}
export interface ReconnectResult {
  connected: boolean;
  text: string;
  reason?: CheckReason;
}
export interface SyncResult {
  synced: boolean;
  last_sync_at?: string;
  reason?: CheckReason;
  text?: string;
}
export interface RemoveResult {
  pending: boolean;
  text: string;
}
export type OAuthStartInput =
  | { label: string; address: string }
  | { account: string; revision: string };
export interface GoogleOAuthStartResult {
  auth_url: string;
  state: string;
  expires_at: string;
}
export interface MicrosoftOAuthStartResult {
  flow_id: string;
  verification_uri: string;
  user_code: string;
  expires_at: string;
  interval: number;
}
export interface OAuthPollResult {
  status: "pending" | "complete" | "failed";
  interval?: number;
  connected?: boolean;
  account?: string;
  reason?: CheckReason;
  text?: string;
}

const PROVIDERS: Record<string, AccountView["provider"]> = { "google-oauth": "google", "microsoft-oauth": "microsoft", "imap-smtp": "password" };
const WINDOW_MS = 15 * 60_000;
const MIN_PAUSE_MS = 10_000;
const MAX_PER_ACCOUNT = 6;
/** Three accounts at one host can each be tried a few times, and still far less often than hosts tolerate. */
const MAX_REFUSED_PER_HOST = 12;
const ADDRESS = /^[^\s@"<>(),:;\\[\]]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/i;
const HOST = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/i;

/** Stored logins, and the source that signs in with them. */
export interface AccountShelf {
  vault: CredentialVault;
  connections: VaultMailboxConnectionSource;
}

export interface AccountManagerOptions extends AccountShelf {
  /**
   * Accounts that agents may not use. They are in a file of their own, which only a version that knows about closed
   * accounts opens.
   */
  closed: AccountShelf;
  /** Tells the running gateway which accounts agents may use from now on. */
  onAgents?: (grantId: string, allowed: boolean) => void;
  /** Tells the running gateway when a new account is connected (available to Email Manager). */
  onConnected?: (grantId: string) => void;
  /** Tells the running gateway when an existing account's settings or login changed. */
  onAccountChanged?: (grantId: string) => void;
  /** Tells the running gateway to immediately revoke all live access (agents and Email Manager). */
  onRemove?: (grantId: string) => void;
  /** Whether Email Manager scoped bot access is enabled by operator policy. */
  emailManagerEnabled?: boolean;
  /** Operator-owned Google/Microsoft OAuth registrations (never bundled). */
  oauthProviders?: OAuthProviderConfig;
  store: AccountStore;
  audit: (event: GatewayAuditEvent) => void;
  check?: (connection: MailboxConnection) => Promise<CheckReason>;
  sync?: (connection: MailboxConnection) => Promise<CheckReason>;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  /** The addresses behind the name of a server. */
  resolve?: (host: string) => Promise<string[]>;
}

/**
 * Leaves each account in one place. Both have it where the service stopped while an account moved, or where an older
 * version added a closed one again. The newer copy is what the operator wanted last. In doubt, the account is closed.
 */
export function settleAccounts(vault: CredentialVault, closed: CredentialVault): void {
  const open = new Map(vault.list().map((grant) => [grant.grantId, grant.updatedAt]));
  for (const grant of closed.list()) {
    const updatedAt = open.get(grant.grantId);
    if (updatedAt !== undefined) (updatedAt > grant.updatedAt ? closed : vault).revoke(grant.grantId);
  }
}

function accepted(value: MailServer): boolean {
  try {
    endpoint(value);
    return true;
  } catch {
    return false;
  }
}

/** The servers of a readable login that lacks one. A missing one stays empty, because nobody but the operator knows it. */
function incompleteServers(secret: MailboxSecret): AccountView["servers"] {
  if (![secret.mailboxAddress, secret.username].every((value) => typeof value === "string" && value)) return undefined;
  const found = (["imap", "smtp"] as const).map((name) => {
    try {
      return server(storedEndpoint(secret[name], name));
    } catch {
      return { host: "", port: name === "imap" ? 993 : 465, implicit_tls: true };
    }
  }) as [MailServer, MailServer];
  return found.every(({ host }) => host) ? undefined : { imap: found[0], smtp: found[1] };
}

const OAUTH_FLOW_TTL_MS = 10 * 60_000;
const OAUTH_RESULT_TTL_MS = 2 * 60_000;
const MAX_OAUTH_FLOWS = 32;
const OAUTH_HTTP_TIMEOUT_MS = 15_000;
const GOOGLE_IMAP = { host: "imap.gmail.com", port: 993, secure: true } as const;
const GOOGLE_SMTP = { host: "smtp.gmail.com", port: 465, secure: true } as const;
const MICROSOFT_IMAP = { host: "outlook.office365.com", port: 993, secure: true } as const;
const MICROSOFT_SMTP = { host: "smtp.office365.com", port: 587, secure: false } as const;

interface PendingGoogleFlow {
  state: string;
  verifier: string;
  redirectUri: string;
  operatorId: string;
  nodeId: string;
  expiresAt: number;
  inFlight?: boolean;
  target:
    | { kind: "add"; label: string; address: string }
    | { kind: "reconnect"; account: string; revision: string };
}

interface PendingMicrosoftFlow {
  flowId: string;
  deviceCode: string;
  tenant: string;
  clientId: string;
  interval: number;
  inFlight: boolean;
  nextPollAt: number;
  operatorId: string;
  nodeId: string;
  expiresAt: number;
  target:
    | { kind: "add"; label: string; address: string }
    | { kind: "reconnect"; account: string; revision: string };
}

function validateVerificationUri(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new ManagerError("oauth_failed");
  }
  const host = parsed.hostname.toLowerCase();
  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    !host.includes(".") ||
    isIP(host) !== 0 ||
    /\.(local|localhost|internal|localdomain)$/.test(host)
  ) {
    throw new ManagerError("oauth_failed");
  }
  return parsed.toString();
}

interface CompletedOAuthFlow {
  nodeId: string;
  expiresAt: number;
  result: OAuthPollResult;
}

function accountRevision(
  grant: MailboxGrantSummary,
  agents: boolean,
  secret?: Pick<ParsedMailboxSecret, "displayName" | "sendAs" | "sendAsOptions" | "labels">,
): string {
  return createHash("sha256")
    .update(JSON.stringify([
      grant.updatedAt,
      grant.label,
      agents,
      secret?.displayName ?? "",
      secret?.sendAs ?? "",
      secret?.sendAsOptions ?? [],
      secret?.labels ?? [],
    ]))
    .digest("hex")
    .slice(0, 16);
}

function normalizeLabels(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length > 20) throw new ManagerError("invalid_settings");
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") throw new ManagerError("invalid_settings");
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > 40 || /[\p{Cc}\p{Cf}]/u.test(trimmed)) throw new ManagerError("invalid_settings");
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(trimmed);
  }
  return result;
}

function normalizeDisplayName(raw: unknown): string {
  if (typeof raw !== "string") throw new ManagerError("invalid_settings");
  const trimmed = raw.trim();
  if (trimmed.length > 120 || /[\p{Cc}\p{Cf}]/u.test(trimmed)) throw new ManagerError("invalid_settings");
  return trimmed;
}

export class AccountManager {
  readonly #options: AccountManagerOptions;
  readonly #check: NonNullable<AccountManagerOptions["check"]>;
  readonly #sync: NonNullable<AccountManagerOptions["sync"]>;
  readonly #fetch: typeof globalThis.fetch;
  readonly #now: () => number;
  readonly #attempts = new Map<string, number[]>();
  readonly #refusals = new Map<string, number[]>();
  readonly #busy = new Set<string>();
  readonly #resolve: NonNullable<AccountManagerOptions["resolve"]>;
  readonly #googleFlows = new Map<string, PendingGoogleFlow>();
  readonly #microsoftFlows = new Map<string, PendingMicrosoftFlow>();
  readonly #completedOAuth = new Map<string, CompletedOAuthFlow>();

  constructor(options: AccountManagerOptions) {
    this.#options = options;
    this.#check = options.check ?? ((connection) => checkConnection(connection));
    this.#sync = options.sync ?? ((connection) => syncInboxConnection(connection));
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#now = options.now ?? Date.now;
    this.#resolve = options.resolve ?? (async (host) => (await lookup(host, { all: true })).map(({ address }) => address));
    settleAccounts(options.vault, options.closed.vault);
    options.store.keepOnly(this.#all().map(({ grant }) => grant.grantId));
  }

  list(): { accounts: AccountView[]; notices: string[]; pending_revocations: PendingRevocation[] } {
    const hosts = new Map<string, { reasons: CheckReason[] }>();
    const emailManager = Boolean(this.#options.emailManagerEnabled);
    const accounts = this.#all().map(({ grant, shelf }) => {
      const agents = shelf !== this.#options.closed;
      const provider = PROVIDERS[grant.provider] ?? "password";
      const lastSyncAt = this.#options.store.sync(grant.grantId);
      let secret: ParsedMailboxSecret | undefined;
      let stored: MailboxSecret = {};
      try {
        stored = shelf.vault.get(grant.grantId) ?? {};
        secret = parseSecret(stored);
      } catch {
        const servers = provider === "password" ? incompleteServers(stored) : undefined;
        const rev = accountRevision(grant, agents);
        if (servers) {
          const address = String(stored.mailboxAddress);
          return {
            id: grant.grantId, label: grant.label, address, username: String(stored.username), provider,
            state: "needs_you" as const, reason: "no_server" as const, text: NO_SERVER,
            tested_at: null, last_sync_at: lastSyncAt,
            display_name: "", send_as: address, send_as_options: [address], labels: [], revision: rev,
            agents, email_manager: false, servers,
          };
        }
        return {
          id: grant.grantId, label: grant.label, address: "", provider, ...view("unreadable"),
          tested_at: null, last_sync_at: lastSyncAt,
          display_name: "", send_as: "", send_as_options: [], labels: [], revision: rev,
          agents, email_manager: false,
        };
      }
      const check = this.#options.store.check(grant.grantId);
      if (check) {
        const host = hosts.get(secret.imap.host) ?? { reasons: [] };
        host.reasons.push(check.reason);
        hosts.set(secret.imap.host, host);
      }
      const status = check ? view(check.reason) : { state: "unknown" as const, reason: "not_tested" as const, text: "This account was not tested yet." };
      return {
        id: grant.grantId,
        label: grant.label,
        address: secret.mailboxAddress,
        provider,
        ...status,
        tested_at: check?.testedAt ?? null,
        last_sync_at: lastSyncAt,
        display_name: secret.displayName ?? "",
        send_as: secret.sendAs ?? secret.mailboxAddress,
        send_as_options: secret.sendAsOptions,
        labels: secret.labels,
        revision: accountRevision(grant, agents, secret),
        agents,
        email_manager: emailManager && status.state === "works",
        ...(provider === "password" ? { servers: { imap: server(secret.imap), smtp: server(secret.smtp) }, username: secret.username } : {}),
        ...(provider === "password" && [secret.imap, secret.smtp].some((item) => !accepted(server(item))) ? { local_server: true as const } : {}),
      };
    });
    const notices: string[] = [];
    for (const [host, { reasons }] of hosts) {
      // One broken server is one problem, not one for each account.
      for (const reason of serverReasons) {
        const count = reasons.filter((item) => item === reason).length;
        if (count > 1) notices.push(`${serverNotice(host, reason)} ${count} accounts are affected. Their passwords are probably fine. ${MOVED}`);
      }
      const refused = reasons.filter((reason) => reason === "signin_refused").length;
      if (refused > 1) {
        notices.push(`${host} refuses the password of ${refused} accounts. The host may have changed something, so try one password on its website first. ${MOVED}`);
      }
    }
    const pending_revocations = this.#options.store.listPendingRevocations();
    for (const pending of pending_revocations) {
      notices.push(pending.text);
    }
    return { accounts, notices, pending_revocations };
  }

  async test(grantId: string, operator: Operator): Promise<void> {
    const { shelf } = this.#find(grantId);
    const host = this.#hostOf(grantId);
    await this.#alone(grantId, async () => {
      this.#allow(grantId, host);
      let reason: CheckReason;
      try {
        shelf.connections.renewNext(grantId);
        reason = await this.#check(await shelf.connections.getConnection(grantId));
      } catch (error) {
        reason = reasonOf(error, "other");
      }
      // The account moved during the test, so the result says nothing.
      if (this.#find(grantId).shelf !== shelf) return;
      this.#remember(grantId, host, reason);
      this.#record(operator, grantId, `accounts.test.${reason}`);
    });
  }

  /** Verifies live IMAP INBOX availability and updates last_sync_at without storing message content. */
  async sync(grantId: string, operator: Operator): Promise<SyncResult> {
    const { shelf } = this.#find(grantId);
    const host = this.#hostOf(grantId);
    return this.#alone(grantId, async () => {
      this.#allow(grantId, host);
      let reason: CheckReason;
      try {
        reason = await this.#sync(await shelf.connections.getConnection(grantId));
      } catch (error) {
        reason = reasonOf(error, "other");
      }
      if (this.#find(grantId).shelf !== shelf) throw new ManagerError("replaced");
      const nowIso = new Date(this.#now()).toISOString();
      this.#record(operator, grantId, `accounts.sync.${reason}`);
      if (reason === "works") {
        // IMAP-only sync updates last_sync_at without overwriting the full IMAP+SMTP connection check state.
        this.#options.store.saveSync(grantId, nowIso);
        return { synced: true, last_sync_at: nowIso };
      }
      this.#remember(grantId, host, reason);
      return { synced: false, reason, text: checkReasons[reason].text };
    });
  }

  /** Tests one account after the other, and leaves out those that were tested a moment ago. */
  async testAll(operator: Operator): Promise<void> {
    for (const { grant } of this.#all()) {
      try {
        await this.test(grant.grantId, operator);
      } catch (error) {
        if (!(error instanceof ManagerError)) throw error;
      }
    }
  }

  /** Updates editable account metadata with optimistic revision checking. */
  update(grantId: string, input: AccountUpdateInput, operator: Operator): void {
    const { grant, shelf } = this.#find(grantId);
    const agents = shelf !== this.#options.closed;
    const raw = this.#read(shelf, grantId);
    let parsed: ParsedMailboxSecret;
    try {
      parsed = parseSecret(raw);
    } catch {
      throw new ManagerError("unreadable");
    }
    if (accountRevision(grant, agents, parsed) !== input.revision) throw new ManagerError("replaced");
    const label = typeof input.label === "string" ? input.label.trim() : "";
    if (!label || label.length > 60 || /[\p{Cc}\p{Cf}]/u.test(label)) throw new ManagerError("invalid_settings");
    const displayName = normalizeDisplayName(input.display_name);
    const labels = normalizeLabels(input.labels);
    const rawSendAs = typeof input.send_as === "string" ? input.send_as.trim() : "";
    const matchedSendAs = parsed.sendAsOptions.find((candidate) => candidate.toLowerCase() === rawSendAs.toLowerCase());
    if (!matchedSendAs) throw new ManagerError("invalid_settings");

    const next: MailboxSecret = { ...raw, sendAs: matchedSendAs, labels };
    if (displayName) next.displayName = displayName;
    else delete next.displayName;
    this.#record(operator, grantId, "accounts.update");
    shelf.vault.put({ grantId, label, provider: grant.provider, secret: next, laterThan: grant.updatedAt });
    shelf.connections.forget(grantId);
    this.#options.onAccountChanged?.(grantId);
  }

  /** Immediately revokes local gateway access and vault grant; tracks provider revocation if manual or unreachable. */
  async remove(grantId: string, revision: string, operator: Operator): Promise<RemoveResult> {
    return this.#alone(grantId, async () => {
      const { grant, shelf } = this.#find(grantId);
      const agents = shelf !== this.#options.closed;
      let address = "";
      let currentRev = accountRevision(grant, agents);
      let googleRefreshToken: string | undefined;
      let unreadableSecret = false;
      try {
        const parsed = parseSecret(shelf.vault.get(grantId) ?? {});
        address = parsed.mailboxAddress;
        currentRev = accountRevision(grant, agents, parsed);
        if (grant.provider === "google-oauth" && parsed.auth.type === "oauth2") {
          googleRefreshToken = parsed.auth.refreshToken;
        }
      } catch {
        // Unreadable grants still allow removal using fallback revision.
        unreadableSecret = true;
      }
      if (currentRev !== revision) throw new ManagerError("replaced");
      const provider = PROVIDERS[grant.provider] ?? "password";

      this.#record(operator, grantId, "accounts.remove");
      // Revoke live access AND remove stored credentials from both vaults synchronously before any network call
      // so a crash or concurrent operation can never resurrect or re-open the removed account.
      this.#options.onRemove?.(grantId);
      this.#options.onAgents?.(grantId, false);
      this.#options.connections.forget(grantId);
      this.#options.closed.connections.forget(grantId);
      this.#options.store.forgetCheck(grantId);
      this.#options.vault.revoke(grantId);
      this.#options.closed.vault.revoke(grantId);

      let pending = false;
      let text = "The account was disconnected and removed locally.";
      if (grant.provider === "google-oauth") {
        if (unreadableSecret || !googleRefreshToken) {
          pending = true;
          text = "Removed locally. The stored Google token was unreadable; revoke access in your Google Account settings.";
        } else {
          try {
            const response = await this.#fetch("https://oauth2.googleapis.com/revoke", {
              method: "POST",
              headers: { "content-type": "application/x-www-form-urlencoded" },
              body: new URLSearchParams({ token: googleRefreshToken }),
              redirect: "error",
              signal: AbortSignal.timeout(OAUTH_HTTP_TIMEOUT_MS),
            });
            if (!response.ok) {
              pending = true;
              text = "Removed locally, but Google revocation could not be completed. Revoke access in your Google Account settings.";
            } else {
              text = "Disconnected, removed locally, and revoked with Google.";
            }
          } catch {
            pending = true;
            text = "Removed locally, but Google revocation could not be completed. Revoke access in your Google Account settings.";
          }
        }
      } else {
        pending = true;
        text = grant.provider === "microsoft-oauth"
          ? "Removed locally. Revoke app consent in your Microsoft Account settings to end provider-side access."
          : "Removed locally. Change or revoke the mailbox password or app password at your mail host to end provider-side access.";
      }
      if (pending) {
        this.#options.store.savePendingRevocation({
          id: grantId,
          label: grant.label,
          address,
          provider,
          removed_at: new Date(this.#now()).toISOString(),
          text,
        });
      }
      return { pending, text };
    });
  }

  dismissPendingRevocation(id: string, operator: Operator): void {
    if (!this.#options.store.dismissPendingRevocation(id)) throw new ManagerError("pending_not_found");
    this.#record(operator, id, "accounts.pending.dismissed");
  }

  async reconnectPassword(grantId: string, login: PasswordLogin, operator: Operator): Promise<ReconnectResult> {
    const { grant, shelf } = this.#find(grantId);
    if (PROVIDERS[grant.provider] !== "password") throw new ManagerError("wrong_kind");
    const imap = endpoint(login.imap);
    const smtp = endpoint(login.smtp);
    if (typeof login.password !== "string" || !login.password || login.password.length > 1_024) throw new ManagerError("password_missing");
    const secret = this.#read(shelf, grantId);
    if (login.revision !== undefined) {
      const agents = shelf !== this.#options.closed;
      let currentRev = accountRevision(grant, agents);
      try {
        currentRev = accountRevision(grant, agents, parseSecret(secret));
      } catch {
        // Incomplete/unreadable secret uses fallback revision.
      }
      if (currentRev !== login.revision) throw new ManagerError("replaced");
    }
    const username = login.username === undefined ? secret.username : login.username.trim();
    if (typeof username !== "string" || !username || username.length > 254 || /[\p{Cc}\p{Cf}]/u.test(username)) throw new ManagerError("invalid_username");
    // Another name for sending belongs to the login name and the server that it was stored with.
    const sameSender = username === secret.username && String((secret.smtp as { host?: unknown } | undefined)?.host).toLowerCase() === smtp.host;
    const smtpUsername = sameSender ? secret.smtpUsername : undefined;
    const changes: MailboxSecret = { username, imap: { ...imap }, smtp: { ...smtp }, auth: { type: "password", password: login.password } };
    let parsed: ParsedMailboxSecret;
    try {
      const { smtpUsername: _old, ...others } = secret;
      parsed = parseSecret({ ...others, ...(smtpUsername === undefined ? {} : { smtpUsername }), ...changes });
    } catch {
      throw new ManagerError("unreadable");
    }
    return this.#alone(grantId, async () => {
      await this.#refuseOwnMachine(imap.host, smtp.host);
      this.#allow(grantId, imap.host);
      const reason = await this.#check({
        mailboxAddress: parsed.mailboxAddress, username: parsed.username, ...(parsed.smtpUsername ? { smtpUsername: parsed.smtpUsername } : {}),
        password: login.password, imap, smtp,
      });
      return this.#settle(grantId, imap.host, reason, operator, secret, changes, smtpUsername === undefined, login.revision);
    });
  }

  /** Saves a new account only if it works, keeping general agents off by default (Email Manager follows operator policy). */
  async add(account: NewAccount, operator: Operator): Promise<ReconnectResult & { account?: string }> {
    const label = typeof account.label === "string" ? account.label.trim() : "";
    const address = typeof account.address === "string" ? account.address.trim() : "";
    const username = account.username?.trim() || address;
    if (!label || label.length > 60 || !ADDRESS.test(address) || address.length > 254 || /[\p{Cc}\p{Cf}]/u.test(label + address + username) || username.length > 254) {
      throw new ManagerError("invalid_address");
    }
    const imap = endpoint(account.imap);
    const smtp = endpoint(account.smtp);
    if (typeof account.password !== "string" || !account.password || account.password.length > 1_024) throw new ManagerError("password_missing");
    const key = `new ${address.toLowerCase()}`;
    return this.#alone(key, async () => {
      if (this.list().accounts.some((item) => item.address.toLowerCase() === address.toLowerCase())) throw new ManagerError("exists");
      await this.#refuseOwnMachine(imap.host, smtp.host);
      this.#allow(key, imap.host);
      let reason: CheckReason = "other";
      let names: { username: string; smtpUsername?: string } = { username };
      for (names of loginNames(imap.host, address, username)) {
        reason = await this.#check({ mailboxAddress: address, ...names, password: account.password, imap, smtp });
        this.#countRefusal(imap.host, reason);
        if (reason !== "signin_refused") break;
      }
      if (reason !== "works") {
        this.#record(operator, "new", `accounts.add.failed.${reason}`);
        return { connected: false, reason, text: `${passwordText(reason)} Nothing was saved.` };
      }
      const grantId = this.#newId(label);
      this.#record(operator, grantId, "accounts.add.saved");
      this.#options.closed.vault.put({
        grantId, label, provider: "imap-smtp",
        secret: {
          mailboxAddress: address, ...names, imap: { ...imap }, smtp: { ...smtp }, auth: { type: "password", password: account.password },
          outboundLimits: { ...defaultOutboundLimits("imap-smtp") },
        },
      });
      this.#options.store.saveCheck(grantId, { reason: "works", testedAt: new Date(this.#now()).toISOString() });
      this.#options.onConnected?.(grantId);
      const text = this.#options.emailManagerEnabled
        ? "The account is connected. Email Manager may use it; general agents may not use it yet."
        : "The account is connected. No agent may use it yet.";
      return { connected: true, text, account: grantId };
    });
  }

  /** Starts a server-side Google OAuth PKCE flow bound to the owner's device. */
  startGoogleOAuth(input: OAuthStartInput, redirectUri: string, operator: Operator): GoogleOAuthStartResult {
    const google = this.#options.oauthProviders?.google;
    if (!google) throw new ManagerError("oauth_not_configured");
    this.#pruneOAuthFlows();
    if (this.#googleFlows.size >= MAX_OAUTH_FLOWS) throw new ManagerError("too_many");
    const target = this.#validateOAuthTarget("google", input);
    const state = randomBytes(24).toString("base64url");
    const verifier = randomBytes(48).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const expiresAt = this.#now() + OAUTH_FLOW_TTL_MS;
    this.#googleFlows.set(state, {
      state, verifier, redirectUri, operatorId: operator.id, nodeId: operator.nodeId, expiresAt, target,
    });
    const loginHint = target.kind === "add" ? target.address : this.#addressOf(target.account);
    const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    url.searchParams.set("client_id", google.clientId);
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", "https://mail.google.com/");
    url.searchParams.set("access_type", "offline");
    url.searchParams.set("prompt", "consent");
    url.searchParams.set("code_challenge", challenge);
    url.searchParams.set("code_challenge_method", "S256");
    url.searchParams.set("state", state);
    if (loginHint) url.searchParams.set("login_hint", loginHint);
    return { auth_url: url.toString(), state, expires_at: new Date(expiresAt).toISOString() };
  }

  /** Completes a pending Google OAuth callback server-side without ever exposing tokens to the browser. */
  async completeGoogleOAuth(params: { state: string; code?: string; error?: string }, operator: Operator): Promise<OAuthPollResult> {
    this.#pruneOAuthFlows();
    const flow = this.#googleFlows.get(params.state);
    if (!flow || flow.inFlight || flow.nodeId !== operator.nodeId || flow.expiresAt <= this.#now()) {
      throw new ManagerError("oauth_expired");
    }
    // Keep the flow visible as pending in #googleFlows until finish() atomically moves it to #completedOAuth
    // so concurrent /api/do/oauth/google/status polls do not fail with oauth_expired while token/IMAP checks run.
    flow.inFlight = true;
    // Preserve the passkey operator attribution that initiated this OAuth flow.
    const flowOperator: Operator = { id: flow.operatorId, nodeId: flow.nodeId };
    const finish = (result: OAuthPollResult): OAuthPollResult => {
      this.#googleFlows.delete(params.state);
      this.#completedOAuth.set(params.state, {
        nodeId: flow.nodeId,
        expiresAt: this.#now() + OAUTH_RESULT_TTL_MS,
        result,
      });
      return result;
    };
    try {
      const google = this.#options.oauthProviders?.google;
      if (!google) {
        return finish({ status: "failed", connected: false, text: problems.oauth_not_configured });
      }
      if (params.error || !params.code) {
        this.#record(flowOperator, flow.target.kind === "reconnect" ? flow.target.account : "new", "accounts.oauth.google.failed.consent_ended");
        return finish({ status: "failed", connected: false, reason: "consent_ended", text: "Google sign-in was cancelled or refused. Nothing was changed." });
      }
      let tokenBody: Record<string, unknown>;
      try {
        const response = await this.#fetch("https://oauth2.googleapis.com/token", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            client_id: google.clientId,
            client_secret: google.clientSecret,
            code: params.code,
            code_verifier: flow.verifier,
            grant_type: "authorization_code",
            redirect_uri: flow.redirectUri,
          }),
          redirect: "error",
          signal: AbortSignal.timeout(OAUTH_HTTP_TIMEOUT_MS),
        });
        const parsed: unknown = await response.json().catch(() => undefined);
        if (!response.ok || !parsed || typeof parsed !== "object") {
          this.#record(flowOperator, flow.target.kind === "reconnect" ? flow.target.account : "new", "accounts.oauth.google.failed.token");
          return finish({ status: "failed", connected: false, reason: "consent_ended", text: "Google did not accept the sign-in code. Try again." });
        }
        tokenBody = parsed as Record<string, unknown>;
      } catch {
        this.#record(flowOperator, flow.target.kind === "reconnect" ? flow.target.account : "new", "accounts.oauth.google.failed.unreachable");
        return finish({ status: "failed", connected: false, reason: "unreachable", text: "Google could not be reached to finish sign-in. Try again." });
      }

      const accessToken = typeof tokenBody.access_token === "string" ? tokenBody.access_token : "";
      let refreshToken = typeof tokenBody.refresh_token === "string" ? tokenBody.refresh_token : "";
      if (!refreshToken && flow.target.kind === "reconnect") {
        try {
          const existing = parseSecret(this.#read(this.#find(flow.target.account).shelf, flow.target.account));
          if (existing.auth.type === "oauth2") refreshToken = existing.auth.refreshToken;
        } catch {
          // Handled below.
        }
      }
      if (!accessToken || !refreshToken) {
        this.#record(flowOperator, flow.target.kind === "reconnect" ? flow.target.account : "new", "accounts.oauth.google.failed.no_refresh");
        return finish({ status: "failed", connected: false, reason: "consent_ended", text: "Google did not grant offline mail access. Try again." });
      }

      return finish(await this.#finalizeOAuth({
        provider: "google-oauth",
        target: flow.target,
        accessToken,
        auth: {
          type: "oauth2",
          tokenEndpoint: "https://oauth2.googleapis.com/token",
          clientId: google.clientId,
          clientSecret: google.clientSecret,
          refreshToken,
        },
        imap: GOOGLE_IMAP,
        smtp: GOOGLE_SMTP,
        operator: flowOperator,
      }));
    } catch (error) {
      if (error instanceof ManagerError) {
        return finish({ status: "failed", connected: false, text: error.message });
      }
      return finish({ status: "failed", connected: false, text: "Google sign-in could not be completed. Try again." });
    } finally {
      this.#googleFlows.delete(params.state);
    }
  }

  googleOAuthStatus(state: string, operator: Operator): OAuthPollResult {
    this.#pruneOAuthFlows();
    const pending = this.#googleFlows.get(state);
    if (pending && pending.nodeId === operator.nodeId) return { status: "pending" };
    const done = this.#completedOAuth.get(state);
    if (done && done.nodeId === operator.nodeId) {
      this.#completedOAuth.delete(state);
      return done.result;
    }
    throw new ManagerError("oauth_expired");
  }

  /** Starts a server-side Microsoft OAuth device-code flow bound to the owner's device. */
  async startMicrosoftOAuth(input: OAuthStartInput, operator: Operator): Promise<MicrosoftOAuthStartResult> {
    const microsoft = this.#options.oauthProviders?.microsoft;
    if (!microsoft) throw new ManagerError("oauth_not_configured");
    this.#pruneOAuthFlows();
    if (this.#microsoftFlows.size >= MAX_OAUTH_FLOWS) throw new ManagerError("too_many");
    const target = this.#validateOAuthTarget("microsoft", input);
    const base = microsoftOAuthBase(microsoft.tenant);
    const scope = "offline_access https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send";
    let device: Record<string, unknown>;
    try {
      const response = await this.#fetch(`${base}/devicecode`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ client_id: microsoft.clientId, scope }),
        redirect: "error",
        signal: AbortSignal.timeout(OAUTH_HTTP_TIMEOUT_MS),
      });
      const parsed: unknown = await response.json().catch(() => undefined);
      if (!response.ok || !parsed || typeof parsed !== "object") throw new ManagerError("oauth_failed");
      device = parsed as Record<string, unknown>;
    } catch (error) {
      if (error instanceof ManagerError) throw error;
      throw new ManagerError("oauth_failed");
    }
    if (
      typeof device.device_code !== "string" ||
      typeof device.user_code !== "string" ||
      typeof device.verification_uri !== "string" ||
      typeof device.expires_in !== "number" ||
      !Number.isFinite(device.expires_in) ||
      device.expires_in <= 0
    ) {
      throw new ManagerError("oauth_failed");
    }
    const verificationUri = validateVerificationUri(device.verification_uri);
    const flowId = randomBytes(18).toString("base64url");
    const interval = typeof device.interval === "number" && Number.isFinite(device.interval) && device.interval >= 1 ? Math.ceil(device.interval) : 5;
    const expiresAt = this.#now() + Math.min(device.expires_in * 1_000, OAUTH_FLOW_TTL_MS);
    this.#microsoftFlows.set(flowId, {
      flowId,
      deviceCode: device.device_code,
      tenant: microsoft.tenant,
      clientId: microsoft.clientId,
      interval,
      inFlight: false,
      nextPollAt: 0,
      operatorId: operator.id,
      nodeId: operator.nodeId,
      expiresAt,
      target,
    });
    return {
      flow_id: flowId,
      verification_uri: verificationUri,
      user_code: device.user_code,
      expires_at: new Date(expiresAt).toISOString(),
      interval,
    };
  }

  /** Polls a pending Microsoft device-code flow once server-side. */
  async pollMicrosoftOAuth(flowId: string, operator: Operator): Promise<OAuthPollResult> {
    this.#pruneOAuthFlows();
    const flow = this.#microsoftFlows.get(flowId);
    if (!flow || flow.nodeId !== operator.nodeId || flow.expiresAt <= this.#now()) {
      throw new ManagerError("oauth_expired");
    }
    if (flow.inFlight || this.#now() < flow.nextPollAt) {
      return { status: "pending", interval: flow.interval };
    }
    flow.inFlight = true;
    const base = microsoftOAuthBase(flow.tenant);
    let response: Response;
    let body: Record<string, unknown>;
    try {
      try {
        response = await this.#fetch(`${base}/token`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "urn:ietf:params:oauth:grant-type:device_code",
            client_id: flow.clientId,
            device_code: flow.deviceCode,
          }),
          redirect: "error",
          signal: AbortSignal.timeout(OAUTH_HTTP_TIMEOUT_MS),
        });
        const parsed: unknown = await response.json().catch(() => undefined);
        body = parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : {};
      } catch {
        return { status: "pending", interval: flow.interval };
      }
      if (!response.ok) {
        if (body.error === "authorization_pending") return { status: "pending", interval: flow.interval };
        if (body.error === "slow_down") {
          flow.interval += 5;
          return { status: "pending", interval: flow.interval };
        }
        this.#microsoftFlows.delete(flowId);
        this.#record(operator, flow.target.kind === "reconnect" ? flow.target.account : "new", "accounts.oauth.microsoft.failed");
        return { status: "failed", connected: false, reason: "consent_ended", text: "Microsoft sign-in was refused or expired. Try again." };
      }
      this.#microsoftFlows.delete(flowId);
      const accessToken = typeof body.access_token === "string" ? body.access_token : "";
      const refreshToken = typeof body.refresh_token === "string" ? body.refresh_token : "";
      if (!accessToken || !refreshToken) {
        this.#record(operator, flow.target.kind === "reconnect" ? flow.target.account : "new", "accounts.oauth.microsoft.failed.no_refresh");
        return { status: "failed", connected: false, reason: "consent_ended", text: "Microsoft did not grant offline mail access. Try again." };
      }
      return this.#finalizeOAuth({
        provider: "microsoft-oauth",
        target: flow.target,
        accessToken,
        auth: {
          type: "oauth2",
          tokenEndpoint: `${base}/token`,
          clientId: flow.clientId,
          refreshToken,
        },
        imap: MICROSOFT_IMAP,
        smtp: MICROSOFT_SMTP,
        operator,
      });
    } finally {
      flow.inFlight = false;
      flow.nextPollAt = this.#now() + flow.interval * 1_000;
    }
  }

  /** Lets all agents use an account, or none. It waits for nothing, so a test that is running cannot hold it up. */
  setAgents(grantId: string, allowed: boolean, operator: Operator): void {
    const { grant, shelf } = this.#find(grantId);
    if ((shelf !== this.#options.closed) === allowed) return;
    const secret = this.#read(shelf, grantId);
    const target = allowed ? this.#options : this.#options.closed;
    this.#record(operator, grantId, allowed ? "accounts.agents.allowed" : "accounts.agents.stopped");
    if (!allowed) this.#options.onAgents?.(grantId, false);
    target.vault.put({ grantId, label: grant.label, provider: grant.provider, secret, laterThan: grant.updatedAt });
    shelf.vault.revoke(grantId);
    shelf.connections.forget(grantId);
    if (allowed) this.#options.onAgents?.(grantId, true);
    // Rebind the connected provider map to whichever vault shelf now holds the grant so Email Manager stays working.
    this.#options.onAccountChanged?.(grantId);
  }

  /** A name can lead to this machine too, where the gateway could reach what others cannot. */
  async #refuseOwnMachine(...hosts: string[]): Promise<void> {
    const own = new BlockList();
    own.addSubnet("127.0.0.0", 8, "ipv4");
    own.addSubnet("0.0.0.0", 8, "ipv4");
    own.addSubnet("169.254.0.0", 16, "ipv4");
    own.addAddress("::1", "ipv6");
    own.addAddress("::", "ipv6");
    own.addSubnet("fe80::", 10, "ipv6");
    for (const host of new Set(hosts)) {
      // A name that leads nowhere gets its own sentence from the test.
      for (const found of await this.#resolve(host).catch(() => [])) {
        const address = found.replace(/^::ffff:(?=\d+\.)/i, "");
        if (own.check(address, isIP(address) === 6 ? "ipv6" : "ipv4") || await isOwnAddress(address)) throw new ManagerError("invalid_server");
      }
    }
  }

  /** Saves the login only if it works. Everything that is not named here stays: ID, label, provider, address, and limits. */
  #settle(
    grantId: string, host: string, reason: CheckReason, operator: Operator, before: MailboxSecret, changes: MailboxSecret, dropSender: boolean, expectedRevision?: string,
  ): ReconnectResult {
    this.#countRefusal(host, reason);
    if (reason !== "works") {
      this.#record(operator, grantId, `accounts.reconnect.failed.${reason}`);
      return { connected: false, reason, text: `${passwordText(reason)} Nothing was changed.` };
    }
    const { grant, shelf } = this.#find(grantId);
    const now = shelf.vault.get(grantId);
    // A token that was renewed meanwhile is no change. Another server or another kind of login is.
    if (!now || JSON.stringify([now.imap, now.smtp, now.username]) !== JSON.stringify([before.imap, before.smtp, before.username])) {
      throw new ManagerError("replaced");
    }
    if (expectedRevision !== undefined) {
      const agents = shelf !== this.#options.closed;
      let currentRev = accountRevision(grant, agents);
      try {
        currentRev = accountRevision(grant, agents, parseSecret(now));
      } catch {
        // Fallback revision for incomplete secrets.
      }
      if (currentRev !== expectedRevision) throw new ManagerError("replaced");
    }
    // Recorded first, because a change without a record must not happen.
    this.#record(operator, grantId, "accounts.reconnect.saved");
    const next: MailboxSecret = { ...now, ...changes };
    if (dropSender) delete next.smtpUsername;
    shelf.vault.put({ grantId, label: grant.label, provider: grant.provider, secret: next });
    shelf.connections.forget(grantId);
    this.#options.store.saveCheck(grantId, { reason: "works", testedAt: new Date(this.#now()).toISOString() });
    this.#options.onAccountChanged?.(grantId);
    return { connected: true, text: "Connected again. Reading and sending both work." };
  }

  #validateOAuthTarget(
    provider: "google" | "microsoft",
    input: OAuthStartInput,
  ): { kind: "add"; label: string; address: string } | { kind: "reconnect"; account: string; revision: string } {
    if ("account" in input) {
      const { grant, shelf } = this.#find(input.account);
      if (PROVIDERS[grant.provider] !== provider) throw new ManagerError("wrong_kind");
      const agents = shelf !== this.#options.closed;
      let currentRev = accountRevision(grant, agents);
      try {
        currentRev = accountRevision(grant, agents, parseSecret(this.#read(shelf, grant.grantId)));
      } catch {
        // Allow reconnecting unreadable OAuth accounts with their fallback revision.
      }
      if (currentRev !== input.revision) throw new ManagerError("replaced");
      return { kind: "reconnect", account: grant.grantId, revision: input.revision };
    }
    const label = typeof input.label === "string" ? input.label.trim() : "";
    const address = typeof input.address === "string" ? input.address.trim() : "";
    if (!label || label.length > 60 || !ADDRESS.test(address) || address.length > 254 || /[\p{Cc}\p{Cf}]/u.test(label + address)) {
      throw new ManagerError("invalid_address");
    }
    if (this.list().accounts.some((item) => item.address.toLowerCase() === address.toLowerCase())) {
      throw new ManagerError("exists");
    }
    return { kind: "add", label, address };
  }

  async #finalizeOAuth(input: {
    provider: "google-oauth" | "microsoft-oauth";
    target: { kind: "add"; label: string; address: string } | { kind: "reconnect"; account: string; revision: string };
    accessToken: string;
    auth: { type: "oauth2"; tokenEndpoint: string; clientId: string; clientSecret?: string; refreshToken: string };
    imap: { host: string; port: number; secure: boolean };
    smtp: { host: string; port: number; secure: boolean };
    operator: Operator;
  }): Promise<OAuthPollResult> {
    const lockKey = input.target.kind === "add" ? `new ${input.target.address.toLowerCase()}` : input.target.account;
    return this.#alone(lockKey, async () => {
      const providerTag = input.provider === "google-oauth" ? "google" : "microsoft";
      if (input.target.kind === "add") {
        const { label, address } = input.target;
        if (this.list().accounts.some((item) => item.address.toLowerCase() === address.toLowerCase())) {
          return { status: "failed", connected: false, text: problems.exists };
        }
        const reason = await this.#check({
          mailboxAddress: address, username: address, accessToken: input.accessToken, imap: input.imap, smtp: input.smtp,
        });
        if (reason !== "works") {
          this.#record(input.operator, "new", `accounts.oauth.${providerTag}.failed.${reason}`);
          return { status: "failed", connected: false, reason, text: `${checkReasons[reason].text} Nothing was saved.` };
        }
        const grantId = this.#newId(label);
        this.#record(input.operator, grantId, `accounts.oauth.${providerTag}.saved`);
        this.#options.closed.vault.put({
          grantId,
          label,
          provider: input.provider,
          secret: {
            mailboxAddress: address,
            username: address,
            imap: { ...input.imap },
            smtp: { ...input.smtp },
            auth: input.auth,
            outboundLimits: { ...defaultOutboundLimits(input.provider) },
          },
        });
        this.#options.store.saveCheck(grantId, { reason: "works", testedAt: new Date(this.#now()).toISOString() });
        this.#options.onConnected?.(grantId);
        const text = this.#options.emailManagerEnabled
          ? "The account is connected. Email Manager may use it; general agents may not use it yet."
          : "The account is connected. No agent may use it yet.";
        return { status: "complete", connected: true, account: grantId, text };
      }

      const { grant, shelf } = this.#find(input.target.account);
      const agents = shelf !== this.#options.closed;
      const raw = this.#read(shelf, grant.grantId);
      let parsed: ParsedMailboxSecret;
      try {
        parsed = parseSecret(raw);
      } catch {
        return { status: "failed", connected: false, reason: "unreadable", text: problems.unreadable };
      }
      if (accountRevision(grant, agents, parsed) !== input.target.revision) {
        return { status: "failed", connected: false, text: problems.replaced };
      }
      const reason = await this.#check({
        mailboxAddress: parsed.mailboxAddress, username: parsed.username, accessToken: input.accessToken, imap: input.imap, smtp: input.smtp,
      });
      if (reason !== "works") {
        this.#record(input.operator, grant.grantId, `accounts.oauth.${providerTag}.failed.${reason}`);
        return { status: "failed", connected: false, reason, text: `${checkReasons[reason].text} Nothing was changed.` };
      }
      // Re-resolve the active shelf and verify revision after the async network check so concurrent
      // setAgents(false), accounts/update, or accounts/remove are never clobbered or duplicated.
      let current: { grant: MailboxGrantSummary; shelf: AccountShelf };
      try {
        current = this.#find(input.target.account);
      } catch {
        return { status: "failed", connected: false, text: problems.replaced };
      }
      const currentAgents = current.shelf !== this.#options.closed;
      const currentRaw = current.shelf.vault.get(current.grant.grantId);
      if (!currentRaw) {
        return { status: "failed", connected: false, text: problems.replaced };
      }
      let currentParsed: ParsedMailboxSecret;
      try {
        currentParsed = parseSecret(currentRaw);
      } catch {
        return { status: "failed", connected: false, reason: "unreadable", text: problems.unreadable };
      }
      if (accountRevision(current.grant, currentAgents, currentParsed) !== input.target.revision) {
        return { status: "failed", connected: false, text: problems.replaced };
      }
      this.#record(input.operator, current.grant.grantId, `accounts.oauth.${providerTag}.saved`);
      current.shelf.vault.put({
        grantId: current.grant.grantId,
        label: current.grant.label,
        provider: current.grant.provider,
        secret: { ...currentRaw, imap: { ...input.imap }, smtp: { ...input.smtp }, auth: input.auth },
        laterThan: current.grant.updatedAt,
      });
      current.shelf.connections.forget(current.grant.grantId);
      this.#options.store.saveCheck(current.grant.grantId, { reason: "works", testedAt: new Date(this.#now()).toISOString() });
      this.#options.onAccountChanged?.(current.grant.grantId);
      return { status: "complete", connected: true, account: current.grant.grantId, text: "Connected again. Reading and sending both work." };
    });
  }

  #addressOf(grantId: string): string | undefined {
    try {
      return parseSecret(this.#read(this.#find(grantId).shelf, grantId)).mailboxAddress;
    } catch {
      return undefined;
    }
  }

  #pruneOAuthFlows(): void {
    const now = this.#now();
    for (const [key, flow] of this.#googleFlows) if (!flow.inFlight && flow.expiresAt <= now) this.#googleFlows.delete(key);
    for (const [key, flow] of this.#microsoftFlows) if (!flow.inFlight && flow.expiresAt <= now) this.#microsoftFlows.delete(key);
    for (const [key, done] of this.#completedOAuth) if (done.expiresAt <= now) this.#completedOAuth.delete(key);
  }

  #all(): Array<{ grant: MailboxGrantSummary; shelf: AccountShelf }> {
    return [this.#options, this.#options.closed].flatMap((shelf) => shelf.vault.list().map((grant) => ({ grant, shelf })));
  }

  #find(grantId: string): { grant: MailboxGrantSummary; shelf: AccountShelf } {
    const found = this.#all().find(({ grant }) => grant.grantId === grantId);
    if (!found) throw new ManagerError("unknown_account");
    return found;
  }

  #read(shelf: AccountShelf, grantId: string): MailboxSecret {
    try {
      return shelf.vault.get(grantId) ?? {};
    } catch {
      throw new ManagerError("unreadable");
    }
  }

  /** Agents name an account by this. The end is random, so that it never takes over the policy or history of a former one. */
  #newId(label: string): string {
    const name = label.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "account";
    return `${name}-${randomBytes(3).toString("hex")}`;
  }

  #hostOf(grantId: string): string {
    const secret = this.#read(this.#find(grantId).shelf, grantId);
    try {
      return parseSecret(secret).imap.host;
    } catch {
      throw new ManagerError(incompleteServers(secret) ? "no_server" : "unreadable");
    }
  }

  async #alone<Result>(grantId: string, work: () => Promise<Result>): Promise<Result> {
    if (this.#busy.has(grantId)) throw new ManagerError("too_soon");
    this.#busy.add(grantId);
    try {
      return await work();
    } finally {
      this.#busy.delete(grantId);
    }
  }

  #recent(times: Map<string, number[]>, key: string): number[] {
    const recent = (times.get(key) ?? []).filter((time) => time > this.#now() - WINDOW_MS);
    times.set(key, recent);
    return recent;
  }

  #allow(grantId: string, host: string): void {
    const attempts = this.#recent(this.#attempts, grantId);
    if (attempts.length > 0 && attempts.at(-1)! > this.#now() - MIN_PAUSE_MS) throw new ManagerError("too_soon");
    if (attempts.length >= MAX_PER_ACCOUNT || this.#recent(this.#refusals, host.toLowerCase()).length >= MAX_REFUSED_PER_HOST) throw new ManagerError("too_many");
    attempts.push(this.#now());
  }

  #countRefusal(host: string, reason: CheckReason): void {
    if (reason === "signin_refused" || reason === "sending_refused" || reason === "consent_ended") this.#recent(this.#refusals, host.toLowerCase()).push(this.#now());
  }

  #remember(grantId: string, host: string, reason: CheckReason): void {
    this.#countRefusal(host, reason);
    this.#options.store.saveCheck(grantId, { reason, testedAt: new Date(this.#now()).toISOString() });
  }

  #record(operator: Operator, grantId: string, action: string): void {
    this.#options.audit({ occurredAt: new Date(this.#now()).toISOString(), runId: operator.id, nodeId: operator.nodeId, grantId, action });
  }
}

/** Whether something succeeds with a socket for this address. It sends nothing. */
function trySocket(address: string, start: (socket: Socket, done: () => void) => void, succeeded: (socket: Socket) => boolean): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createSocket(isIP(address) === 6 ? "udp6" : "udp4");
    const end = (result: boolean) => {
      socket.close();
      resolve(result);
    };
    socket.once("error", () => end(false));
    start(socket, () => end(succeeded(socket)));
  });
}
const canBind = (address: string) => trySocket(address, (socket, done) => socket.bind(0, address, done), () => true);

/**
 * Whether an address belongs to this machine. The system then answers from the same address, or at least lets a program
 * use it. This works under the rules of the service's unit, which do not allow a list of the interfaces.
 */
export async function isOwnAddress(address: string): Promise<boolean> {
  if (await trySocket(address, (socket, done) => socket.connect(9, address, done), (socket) => socket.address().address === address)) return true;
  // Some systems let a program use any address. Then this proves nothing.
  return (await canBind(address)) && !(await canBind(isIP(address) === 6 ? "2001:db8::1" : "192.0.2.1"));
}

function passwordText(reason: CheckReason): string {
  return reason === "signin_refused" ? "The server does not accept this login name and password." : checkReasons[reason].text;
}

const ICLOUD_IMAP = "imap.mail.me.com";
/** For reading, iCloud usually wants only the name before the @, and sometimes the whole address. For sending, always that. */
function* loginNames(host: string, address: string, username: string): Generator<{ username: string; smtpUsername?: string }> {
  const [name = "", domain = ""] = address.split("@");
  if (host === ICLOUD_IMAP && username === address && /^(icloud|me|mac)\.com$/i.test(domain)) yield { username: name, smtpUsername: address };
  yield { username };
}

function view(reason: CheckReason): Pick<AccountView, "state" | "reason" | "text"> {
  return { reason, ...checkReasons[reason] };
}

function serverNotice(host: string, reason: CheckReason): string {
  switch (reason) {
    case "certificate": return `The certificate of ${host} is not valid.`;
    case "not_encrypted": return `${host} does not offer an encrypted connection.`;
    case "no_such_server": return `There is no server named ${host}.`;
    default: return `The server ${host} isn't answering.`;
  }
}

function server(value: { host: string; port: number; secure: boolean }): MailServer {
  return { host: value.host, port: value.port, implicit_tls: value.secure };
}

/** Only real names: the gateway must not be led to its own machine, where connections may go unencrypted. */
function endpoint(value: MailServer): { host: string; port: number; secure: boolean } {
  const host = typeof value?.host === "string" ? value.host.trim().toLowerCase() : "";
  if (!HOST.test(host) || isIP(host) !== 0 || /(^|\.)(localhost|localdomain|local|internal)$/.test(host) || /^[0-9.]+$/.test(host)) throw new ManagerError("invalid_server");
  if (!Number.isSafeInteger(value.port) || value.port < 1 || value.port > 65_535 || typeof value.implicit_tls !== "boolean") throw new ManagerError("invalid_server");
  return { host, port: value.port, secure: value.implicit_tls };
}
