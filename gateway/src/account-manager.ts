import { randomBytes } from "node:crypto";
import { createSocket, type Socket } from "node:dgram";
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

import type { AccountStore } from "./account-store.js";
import { checkConnection, checkReasons, reasonOf, serverReasons, type CheckReason } from "./connection-check.js";
import type { GatewayAuditEvent } from "./gateway.js";
import type { MailboxConnection } from "./imap-smtp-provider.js";
import { parseSecret, storedEndpoint, type ParsedMailboxSecret, type VaultMailboxConnectionSource } from "./oauth-connection-source.js";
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
  exists: "This address is connected already. Look for it in the list and reconnect it there.",
  unreadable: checkReasons.unreadable.text,
  replaced: "This account was changed meanwhile. Nothing was changed now. Try again.",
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
  /** Whether agents may use this account. It is all of them or none. */
  agents: boolean;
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
}
export interface NewAccount extends PasswordLogin {
  label: string;
  address: string;
}
export interface ReconnectResult {
  connected: boolean;
  text: string;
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
  store: AccountStore;
  audit: (event: GatewayAuditEvent) => void;
  check?: (connection: MailboxConnection) => Promise<CheckReason>;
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

export class AccountManager {
  readonly #options: AccountManagerOptions;
  readonly #check: NonNullable<AccountManagerOptions["check"]>;
  readonly #now: () => number;
  readonly #attempts = new Map<string, number[]>();
  readonly #refusals = new Map<string, number[]>();
  readonly #busy = new Set<string>();
  readonly #resolve: NonNullable<AccountManagerOptions["resolve"]>;

  constructor(options: AccountManagerOptions) {
    this.#options = options;
    this.#check = options.check ?? ((connection) => checkConnection(connection));
    this.#now = options.now ?? Date.now;
    this.#resolve = options.resolve ?? (async (host) => (await lookup(host, { all: true })).map(({ address }) => address));
    settleAccounts(options.vault, options.closed.vault);
    options.store.keepOnly(this.#all().map(({ grant }) => grant.grantId));
  }

  list(): { accounts: AccountView[]; notices: string[] } {
    const hosts = new Map<string, { reasons: CheckReason[] }>();
    const accounts = this.#all().map(({ grant, shelf }) => {
      const agents = shelf !== this.#options.closed;
      const provider = PROVIDERS[grant.provider] ?? "password";
      let secret: ParsedMailboxSecret | undefined;
      let stored: MailboxSecret = {};
      try {
        stored = shelf.vault.get(grant.grantId) ?? {};
        secret = parseSecret(stored);
      } catch {
        const servers = provider === "password" ? incompleteServers(stored) : undefined;
        if (servers) {
          return {
            id: grant.grantId, label: grant.label, address: String(stored.mailboxAddress), username: String(stored.username), provider,
            state: "needs_you" as const, reason: "no_server" as const, text: NO_SERVER, tested_at: null, agents, servers,
          };
        }
        return { id: grant.grantId, label: grant.label, address: "", provider, ...view("unreadable"), tested_at: null, agents };
      }
      const check = this.#options.store.check(grant.grantId);
      if (check) {
        const host = hosts.get(secret.imap.host) ?? { reasons: [] };
        host.reasons.push(check.reason);
        hosts.set(secret.imap.host, host);
      }
      return {
        id: grant.grantId,
        label: grant.label,
        address: secret.mailboxAddress,
        provider,
        ...(check ? view(check.reason) : { state: "unknown" as const, reason: "not_tested" as const, text: "This account was not tested yet." }),
        tested_at: check?.testedAt ?? null,
        agents,
        ...(provider === "password" ? { servers: { imap: server(secret.imap), smtp: server(secret.smtp) }, username: secret.username } : {}),
        ...(provider === "password" && [secret.imap, secret.smtp].some((stored) => !accepted(server(stored))) ? { local_server: true as const } : {}),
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
    return { accounts, notices };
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

  async reconnectPassword(grantId: string, login: PasswordLogin, operator: Operator): Promise<ReconnectResult> {
    const { grant, shelf } = this.#find(grantId);
    if (PROVIDERS[grant.provider] !== "password") throw new ManagerError("wrong_kind");
    const imap = endpoint(login.imap);
    const smtp = endpoint(login.smtp);
    if (typeof login.password !== "string" || !login.password || login.password.length > 1_024) throw new ManagerError("password_missing");
    const secret = this.#read(shelf, grantId);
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
      return this.#settle(grantId, imap.host, reason, operator, secret, changes, smtpUsername === undefined);
    });
  }

  /** Saves a new account only if it works, and never lets agents use it. That is a step of its own. */
  async add(account: NewAccount, operator: Operator): Promise<ReconnectResult & { account?: string }> {
    const label = typeof account.label === "string" ? account.label.trim() : "";
    const address = typeof account.address === "string" ? account.address.trim() : "";
    const username = account.username?.trim() || address;
    if (!label || label.length > 60 || !ADDRESS.test(address) || address.length > 254 || /[\p{Cc}\p{Cf}]/u.test(label + username) || username.length > 254) {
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
        return { connected: false, text: `${passwordText(reason)} Nothing was saved.` };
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
      return { connected: true, text: "The account is connected. No agent may use it yet.", account: grantId };
    });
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
    grantId: string, host: string, reason: CheckReason, operator: Operator, before: MailboxSecret, changes: MailboxSecret, dropSender: boolean,
  ): ReconnectResult {
    this.#countRefusal(host, reason);
    if (reason !== "works") {
      this.#record(operator, grantId, `accounts.reconnect.failed.${reason}`);
      return { connected: false, text: `${passwordText(reason)} Nothing was changed.` };
    }
    const { grant, shelf } = this.#find(grantId);
    const now = shelf.vault.get(grantId);
    // A token that was renewed meanwhile is no change. Another server or another kind of login is.
    if (!now || JSON.stringify([now.imap, now.smtp, now.username]) !== JSON.stringify([before.imap, before.smtp, before.username])) {
      throw new ManagerError("replaced");
    }
    // Recorded first, because a change without a record must not happen.
    this.#record(operator, grantId, "accounts.reconnect.saved");
    const next: MailboxSecret = { ...now, ...changes };
    if (dropSender) delete next.smtpUsername;
    shelf.vault.put({ grantId, label: grant.label, provider: grant.provider, secret: next });
    shelf.connections.forget(grantId);
    this.#options.store.saveCheck(grantId, { reason: "works", testedAt: new Date(this.#now()).toISOString() });
    return { connected: true, text: "Connected again. Reading and sending both work." };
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
