import {
  constants,
  createCipheriv,
  createHash,
  createPublicKey,
  publicEncrypt,
  randomBytes,
  randomUUID,
} from "node:crypto";

import { IDEMPOTENCY_KEY_FORMAT, MailCircuitBreaker, SendRefusal, uncertainSend } from "./circuit-breaker.js";
import type { AttachmentInspector } from "./attachment-inspector.js";
import { ProcessAttachmentChecker, type AttachmentChecker } from "./attachment-checker.js";
import { AttachmentExportRefusal, type ExportableAttachment } from "./attachment-export.js";
import type { AgentPrincipal, EmailManagerScope } from "./identity.js";
import { UnreadableMessageError } from "./message-parser.js";
import { ALLOWED_MESSAGE_FLAGS, FolderCreateRefusal, ReadableRefusal, SendOutcomeUnknownError } from "./provider.js";
import type { AllowedMessageFlag, MailMessageDetail, MailMessageSummary, MailboxProvider, SearchMailInput } from "./provider.js";
import { MISLEADING_NAME, recipientAddress, type SenderInfo } from "./recipients.js";
import { QuarantineRefusal, type AttachmentContentScanner, type AttachmentQuarantine } from "./quarantine.js";

const DEFAULT_SEARCH_LIMIT = 20;
const MAX_SEARCH_LIMIT = 100;
const MAX_CONCURRENT_EXPORTS = 2;
const DEFAULT_ATTACHMENT_EXPORT_BYTES = 5 * 1024 * 1024;
/** Hard export cap. Base64 grows this to about 14 MiB in an MCP response; the quarantine limit is 25 MiB. */
export const MAX_ATTACHMENT_EXPORT_BYTES = 10 * 1024 * 1024;

type ToolArguments = Record<string, unknown>;

interface MagicLinkClaim {
  attemptId: string;
  claimId: string;
  expiresAt: string;
  folder: string;
  grantId: string;
  messageRef: string;
  runId: string;
}

export interface MagicLinkPolicyRule {
  grantId: string;
  expectedSenders: string[];
  expectedHostnames: string[];
}

export interface MagicLinkPolicy {
  rules: MagicLinkPolicyRule[];
}

/** Operator opt-in for raw attachment export. Without it, or for grants it omits, export is refused. */
export interface AttachmentExportPolicy {
  grantIds: string[];
  maxBytes?: number;
}

/** Operator opt-in for the separately verified Email Manager bot across all connected accounts. */
export interface EmailManagerPolicy {
  enabled: true;
  principalId: string;
  allowedPeerUids?: number[];
}

/** Safe routing metadata returned to Email Manager by accounts/list (never contains secrets or host credentials). */
export interface ConnectedAccountSummary {
  grant_id: string;
  label: string;
  address: string;
  provider: "google" | "microsoft" | "password";
  display_name: string;
  send_as: string;
  labels: string[];
  state: "works" | "needs_you" | "unknown";
  last_sync_at: string | null;
}

export interface GatewayAuditEvent {
  occurredAt: string;
  runId: string;
  nodeId: string;
  grantId: string;
  action: string;
  targetRef?: string;
}

export interface HostMailGatewayOptions {
  providers: MailboxProvider[];
  /** All connected accounts (including closed-to-generic-agents accounts) available to Email Manager. */
  connectedProviders?: MailboxProvider[];
  /** Supplies safe routing metadata for Email Manager accounts/list. */
  listConnectedAccounts?: () => ConnectedAccountSummary[];
  emailManagerPolicy?: EmailManagerPolicy;
  audit: (event: GatewayAuditEvent) => void | Promise<void>;
  /** Writes several records at once. Without it they are written one by one. */
  auditAll?: (events: GatewayAuditEvent[]) => void | Promise<void>;
  circuitBreaker?: MailCircuitBreaker;
  quarantine?: AttachmentQuarantine;
  attachmentInspector?: AttachmentInspector;
  attachmentExportPolicy?: AttachmentExportPolicy;
  exportScanner?: AttachmentContentScanner;
  /** Without it, each file is checked in a process of its own. */
  exportChecker?: AttachmentChecker;
  magicLinkPolicy?: MagicLinkPolicy;
  now?: () => Date;
}

function requiredString(input: ToolArguments, field: string): string {
  const value = input[field];
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${field} is required`);
  }
  return value;
}

function optionalString(input: ToolArguments, field: string, fallback: string): string {
  const value = input[field];
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== "string") {
    throw new Error(`${field} must be a string`);
  }
  return value;
}

function searchLimit(input: ToolArguments): number {
  const value = input.limit ?? DEFAULT_SEARCH_LIMIT;
  if (!Number.isSafeInteger(value) || (value as number) <= 0 || (value as number) > MAX_SEARCH_LIMIT) {
    throw new Error(`limit must be between 1 and ${MAX_SEARCH_LIMIT}`);
  }
  return value as number;
}

function stringArray(input: ToolArguments, field: string, required: boolean): string[] {
  const value = input[field];
  if (value === undefined && !required) {
    return [];
  }
  if (!Array.isArray(value) || value.length === 0 || value.some((item) => typeof item !== "string" || !item.trim())) {
    throw new ReadableRefusal(`${field} must be a non-empty string array`);
  }
  return value as string[];
}

/**
 * Each entry must name one person, because recipient limits count entries. Returns the bare addresses, so the message
 * goes to exactly what was counted and no name is parsed again.
 */
function recipients(input: ToolArguments, field: "to" | "cc" | "bcc", required: boolean): string[] {
  return stringArray(input, field, required).map((entry) => {
    const address = recipientAddress(entry);
    if (!address) throw new ReadableRefusal(`each ${field} entry must be exactly one address`);
    return address;
  });
}

/** Tells whether a repeated idempotency key comes with the same message. */
function requestDigest(input: ToolArguments, to: string[], cc: string[], bcc: string[]): string {
  const people = [to, cc, bcc].map((list) => list.map((address) => address.toLowerCase()).sort());
  return createHash("sha256").update(JSON.stringify([input.action, input.idempotency_key, people, input.subject ?? null, input.body])).digest("base64url");
}

const ISO_TIMESTAMP_WITH_TIMEZONE =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:[Zz]|([+-])(\d{2}):?(\d{2}))$/;

function requiredDate(input: ToolArguments, field: string): Date {
  const value = requiredString(input, field).trim();
  const match = ISO_TIMESTAMP_WITH_TIMEZONE.exec(value);
  const invalid = `${field} must be an ISO 8601 timestamp with a time zone (for example 2026-07-12T07:59:00Z or 2026-07-12T09:59:00+02:00)`;
  if (!match) throw new ReadableRefusal(invalid);
  const year = Number.parseInt(match[1]!, 10);
  const month = Number.parseInt(match[2]!, 10);
  const day = Number.parseInt(match[3]!, 10);
  const hour = Number.parseInt(match[4]!, 10);
  const minute = Number.parseInt(match[5]!, 10);
  const second = match[6] ? Number.parseInt(match[6], 10) : 0;
  const frac = match[7];
  const sign = match[8];
  const offHour = match[9] ? Number.parseInt(match[9], 10) : 0;
  const offMinute = match[10] ? Number.parseInt(match[10], 10) : 0;
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59 || offHour > 23 || offMinute > 59) {
    throw new ReadableRefusal(invalid);
  }
  const calendar = new Date(Date.UTC(year, month - 1, day));
  if (calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day) {
    throw new ReadableRefusal(invalid);
  }
  const ms = frac ? Number.parseInt(frac.slice(0, 3).padEnd(3, "0"), 10) : 0;
  const offsetMs = sign ? (sign === "+" ? 1 : -1) * (offHour * 60 + offMinute) * 60_000 : 0;
  return new Date(Date.UTC(year, month - 1, day, hour, minute, second, ms) - offsetMs);
}

function sameAddress(actual: string, expected: string): boolean {
  const normalized = actual.trim().toLowerCase();
  const target = expected.trim().toLowerCase();
  return normalized === target || normalized.endsWith(`<${target}>`);
}

/**
 * Compares with the parsed sender, never with the displayed text, and refuses any unusual message. A misleading name
 * does not matter here, because the address is certain and has to be the expected one.
 */
function isExactSender(sender: SenderInfo | undefined, expected: string): boolean {
  if (!sender?.address || (sender.warning && sender.warning !== MISLEADING_NAME)) return false;
  return sender.address.toLowerCase() === recipientAddress(expected)?.toLowerCase();
}

/** Uses the mail server's clock, because the sender writes the other date. Servers report whole seconds. */
function arrivedSince(message: { arrivedAt?: string }, requestTime: Date): boolean {
  const arrived = message.arrivedAt ? new Date(message.arrivedAt).getTime() : Number.NaN;
  return arrived >= Math.floor(requestTime.getTime() / 1_000) * 1_000;
}

/** True when a message arrived at or after `requestTime`, or when its arrival time is unknown (fail closed). */
function couldHaveArrivedSince(message: { arrivedAt?: string }, requestTime: Date): boolean {
  const arrived = message.arrivedAt ? new Date(message.arrivedAt).getTime() : Number.NaN;
  return !Number.isFinite(arrived) || arrived >= Math.floor(requestTime.getTime() / 1_000) * 1_000;
}

function decodeHtmlAttribute(value: string): string {
  return value
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

function oneExpectedHttpsLink(text: string, html: string | undefined, expectedHostname: string): string {
  const textLinks = text.match(/https:\/\/[^\s<>"']+/g) ?? [];
  const htmlLinks = html
    ? [...html.matchAll(/href\s*=\s*(["'])(.*?)\1/gi)].map((match) => decodeHtmlAttribute(match[2] ?? ""))
    : [];
  const matches = [...new Set([...textLinks, ...htmlLinks])];
  const accepted = matches.filter((candidate) => {
    try {
      const url = new URL(candidate);
      return url.protocol === "https:" && url.hostname.toLowerCase() === expectedHostname.toLowerCase();
    } catch {
      return false;
    }
  });
  if (accepted.length !== 1 || matches.length !== 1) throw new Error("magic link message is ambiguous or invalid");
  return accepted[0]!;
}

function serializeSummary(message: MailMessageSummary): Record<string, unknown> {
  return {
    message_ref: message.messageRef,
    folder: message.folder,
    subject: message.subject,
    from: message.from,
    to: message.to,
    received_at: message.receivedAt,
    snippet: message.snippet,
  };
}

function serializeDetail(message: MailMessageDetail): Record<string, unknown> {
  return {
    message_ref: message.messageRef,
    folder: message.folder,
    subject: message.subject,
    from: message.from,
    ...(message.sender ? { sender: message.sender } : {}),
    to: message.to,
    cc: message.cc ?? [],
    received_at: message.receivedAt,
    message_id: message.messageId,
    in_reply_to: message.inReplyTo,
    references: message.references ?? [],
    text: message.text,
    ...(message.truncated ? { truncated: true } : {}),
    attachments: message.attachments.map((attachment) => ({
      attachment_ref: attachment.attachmentRef,
      filename: attachment.filename,
      content_type: attachment.contentType,
      size: attachment.size,
    })),
  };
}

export class HostMailGateway {
  readonly #audit: HostMailGatewayOptions["audit"];
  readonly #auditAll: HostMailGatewayOptions["auditAll"];
  readonly #attachmentInspector: AttachmentInspector | undefined;
  readonly #circuitBreaker: MailCircuitBreaker;
  readonly #connectedProviders: Map<string, MailboxProvider>;
  readonly #emailManagerPolicy: EmailManagerPolicy | undefined;
  readonly #exportGrants: Set<string>;
  readonly #exportMaxBytes: number;
  readonly #exportingRuns = new Set<string>();
  readonly #exportScanner: AttachmentContentScanner | undefined;
  readonly #exportChecker: AttachmentChecker;
  #listConnectedAccounts: (() => ConnectedAccountSummary[]) | undefined;
  readonly #magicLinkClaims = new Map<string, MagicLinkClaim>();
  readonly #magicLinkPolicy = new Map<string, { expectedSenders: Set<string>; expectedHostnames: Set<string> }>();
  readonly #now: () => Date;
  readonly #providers: Map<string, MailboxProvider>;
  readonly #quarantine: AttachmentQuarantine | undefined;

  /** Registers or refreshes a connected mailbox for Email Manager (and updates generic agents if already open). */
  connect(provider: MailboxProvider): void {
    const grantId = provider.grant.grantId;
    this.#connectedProviders.set(grantId, provider);
    if (this.#providers.has(grantId)) {
      this.#providers.set(grantId, provider);
    }
  }

  /** Lets generic agents (and Email Manager) use a mailbox from now on. */
  open(provider: MailboxProvider): void {
    this.#providers.set(provider.grant.grantId, provider);
    this.#connectedProviders.set(provider.grant.grantId, provider);
  }

  /** Generic agents get the same answer for this mailbox as for one that does not exist. Its attachments leave quarantine too. */
  close(grantId: string): void {
    this.#providers.delete(grantId);
    this.#quarantine?.forgetGrant(grantId);
  }

  /** Immediately revokes all live access (both generic agents and Email Manager) when an account is disconnected/removed. */
  disconnect(grantId: string): void {
    this.#providers.delete(grantId);
    this.#connectedProviders.delete(grantId);
    this.#quarantine?.forgetGrant(grantId);
    for (const [claimId, claim] of this.#magicLinkClaims) {
      if (claim.grantId === grantId) this.#magicLinkClaims.delete(claimId);
    }
  }

  /** Attaches the live account-metadata source after operator startup. */
  setConnectedAccountsSource(source: () => ConnectedAccountSummary[]): void {
    this.#listConnectedAccounts = source;
  }

  /** True only when Email Manager is enabled by operator policy and the principal holds that exact verified role and name. */
  isEmailManagerPrincipal(principal: AgentPrincipal): boolean {
    return (
      this.#emailManagerPolicy?.enabled === true &&
      principal.role === "email_manager" &&
      principal.principalName === this.#emailManagerPolicy.principalId
    );
  }

  /** After waiting: the operator may have closed or disconnected the mailbox meanwhile, and perhaps opened it again. */
  #assertStillOpen(grantId: string, provider: MailboxProvider, principal?: AgentPrincipal): void {
    const map = principal && this.isEmailManagerPrincipal(principal) ? this.#connectedProviders : this.#providers;
    if (map.get(grantId) !== provider) throw new Error("mailbox grant was not found");
  }

  async #requireEmailManagerScope(
    principal: AgentPrincipal,
    scope: EmailManagerScope,
    grantId: string,
    action: string,
  ): Promise<void> {
    if (!this.isEmailManagerPrincipal(principal) || !principal.scopes?.includes(scope)) {
      await this.#record(principal, grantId, `${action}.refused.unauthorized`);
      throw new Error("email manager scope is required");
    }
  }

  async #checkEmailManagerIfElevated(
    principal: AgentPrincipal,
    scope: EmailManagerScope,
    grantId: string,
    action: string,
  ): Promise<void> {
    if (principal.role === "email_manager") {
      await this.#requireEmailManagerScope(principal, scope, grantId, action);
    }
  }

  constructor(options: HostMailGatewayOptions) {
    this.#providers = new Map();
    this.#connectedProviders = new Map();
    for (const provider of options.providers) {
      if (this.#providers.has(provider.grant.grantId)) {
        throw new Error(`duplicate mailbox grant: ${provider.grant.grantId}`);
      }
      this.#providers.set(provider.grant.grantId, provider);
      this.#connectedProviders.set(provider.grant.grantId, provider);
    }
    for (const provider of options.connectedProviders ?? []) {
      if (!this.#connectedProviders.has(provider.grant.grantId)) {
        this.#connectedProviders.set(provider.grant.grantId, provider);
      }
    }
    this.#emailManagerPolicy = options.emailManagerPolicy;
    this.#listConnectedAccounts = options.listConnectedAccounts;
    this.#audit = options.audit;
    this.#auditAll = options.auditAll;
    this.#attachmentInspector = options.attachmentInspector;
    this.#circuitBreaker = options.circuitBreaker ?? new MailCircuitBreaker();
    this.#quarantine = options.quarantine;
    this.#now = options.now ?? (() => new Date());
    this.#exportGrants = new Set(options.attachmentExportPolicy?.grantIds);
    this.#exportMaxBytes = options.attachmentExportPolicy?.maxBytes ?? DEFAULT_ATTACHMENT_EXPORT_BYTES;
    this.#exportScanner = options.exportScanner;
    this.#exportChecker = options.exportChecker ?? new ProcessAttachmentChecker();
    if (
      !Number.isSafeInteger(this.#exportMaxBytes) ||
      this.#exportMaxBytes < 1 ||
      this.#exportMaxBytes > MAX_ATTACHMENT_EXPORT_BYTES
    ) {
      throw new Error("attachment export policy is invalid");
    }
    for (const rule of options.magicLinkPolicy?.rules ?? []) {
      const grantId = rule.grantId.trim();
      const expectedSenders = new Set(rule.expectedSenders.map((value) => value.trim().toLowerCase()).filter(Boolean));
      const expectedHostnames = new Set(
        rule.expectedHostnames.map((value) => value.trim().toLowerCase()).filter(Boolean),
      );
      if (!grantId || expectedSenders.size === 0 || expectedHostnames.size === 0) {
        throw new Error("magic link policy rule is invalid");
      }
      if (this.#magicLinkPolicy.has(grantId)) throw new Error("duplicate magic link policy grant");
      this.#magicLinkPolicy.set(grantId, { expectedSenders, expectedHostnames });
    }
  }

  get magicLinkEnabled(): boolean {
    return this.#magicLinkPolicy.size > 0;
  }

  get attachmentExportEnabled(): boolean {
    return [...this.#exportGrants].some((grantId) => this.#mayExport(grantId));
  }

  /** The policy lists the mailbox, and it is open to agents at this moment. */
  #mayExport(grantId: string): boolean {
    return this.#exportGrants.has(grantId) && this.#providers.has(grantId);
  }

  /** `hasEnded` says whether the run is over. The gateway asks at the start, and again after a wait and before it starts something new. */
  async callTool(
    principal: AgentPrincipal,
    tool: string,
    input: ToolArguments,
    hasEnded: () => boolean = () => false,
  ): Promise<Record<string, unknown>> {
    const assertRunning = () => {
      if (hasEnded()) throw new Error("the run has ended");
    };
    assertRunning();

    if (tool === "accounts") {
      if (input.action !== "list") throw new Error("unsupported accounts action");
      await this.#requireEmailManagerScope(principal, "accounts:list", "email-manager", "accounts.list");
      const raw = this.#listConnectedAccounts
        ? this.#listConnectedAccounts().filter((account) => this.#connectedProviders.has(account.grant_id))
        : [...this.#connectedProviders.values()].map((provider): ConnectedAccountSummary => ({
            grant_id: provider.grant.grantId,
            label: provider.grant.label,
            address: "",
            provider: provider.grant.provider === "google-oauth" ? "google" : provider.grant.provider === "microsoft-oauth" ? "microsoft" : "password",
            display_name: "",
            send_as: "",
            labels: [],
            state: "unknown",
            last_sync_at: null,
          }));
      await this.#record(principal, "email-manager", "accounts.list");
      return { action: "list", accounts: raw };
    }

    const grantId = requiredString(input, "grant_id");
    // Email Manager accesses all currently connected accounts; generic agents access only open-to-agents grants.
    if (principal.role === "email_manager" && !this.isEmailManagerPrincipal(principal)) {
      await this.#record(principal, grantId, "email_manager.refused.unauthorized");
      throw new Error("email manager principal is not authorized");
    }
    const provider = this.isEmailManagerPrincipal(principal)
      ? this.#connectedProviders.get(grantId)
      : this.#providers.get(grantId);
    if (!provider) {
      throw new Error("mailbox grant was not found");
    }

    if (tool === "folders") {
      if (input.action === "list") {
        await this.#checkEmailManagerIfElevated(principal, "folders:list", grantId, "folders.list");
        const folders = await provider.listFolders();
        await this.#record(principal, grantId, "folders.list");
        return { action: "list", grant_id: grantId, folders };
      }
      if (input.action === "create") {
        await this.#checkEmailManagerIfElevated(principal, "folders:create", grantId, "folders.create");
        if (!provider.ensureFolder) throw new Error("mailbox provider does not support creating folders");
        const folder = requiredString(input, "folder");
        try {
          provider.validateFolderCreate?.(folder);
        } catch (error) {
          const reason = error instanceof FolderCreateRefusal ? `.${error.reason}` : "";
          await this.#record(principal, grantId, `folders.create.refused${reason}`);
          throw error;
        }
        this.#circuitBreaker.reserveFolderCreation(grantId);
        await this.#record(principal, grantId, "folders.create.requested", folder);
        let resolvedFolder: string;
        try {
          resolvedFolder = await provider.ensureFolder(folder);
        } catch (error) {
          await this.#record(principal, grantId, "folders.create.failed", folder);
          throw error;
        }
        await this.#record(principal, grantId, "folders.create", resolvedFolder);
        return { action: "create", grant_id: grantId, folder: resolvedFolder };
      }
      if (input.action === "update") {
        await this.#requireEmailManagerScope(principal, "folders:update", grantId, "folders.update");
        if (!provider.renameFolder) throw new Error("mailbox provider does not support updating folders");
        const fromFolder = requiredString(input, "folder");
        const toFolder = requiredString(input, "destination");
        try {
          provider.validateFolderRename?.(fromFolder, toFolder);
        } catch (error) {
          const reason = error instanceof FolderCreateRefusal ? `.${error.reason}` : "";
          await this.#record(principal, grantId, `folders.update.refused${reason}`);
          throw error;
        }
        this.#circuitBreaker.reserveFolderCreation(grantId);
        await this.#record(principal, grantId, "folders.update.requested", fromFolder);
        let renamed;
        try {
          renamed = await provider.renameFolder({ fromFolder, toFolder });
        } catch (error) {
          await this.#record(principal, grantId, "folders.update.failed", fromFolder);
          throw error;
        }
        await this.#record(principal, grantId, "folders.update", renamed.toFolder);
        return { action: "update", grant_id: grantId, from_folder: renamed.fromFolder, folder: renamed.toFolder };
      }
      throw new Error("unsupported folders action");
    }

    if (tool === "messages") {
      if (input.action === "search") {
        await this.#checkEmailManagerIfElevated(principal, "messages:read", grantId, "messages.search");
        const folder = optionalString(input, "folder", "INBOX");
        const query = optionalString(input, "query", "UNSEEN");
        const limit = searchLimit(input);
        const { messages, skipped } = await this.#auditUnreadable(principal, grantId, "messages.search", undefined, () =>
          this.#search(provider, { folder, query, limit }),
        );
        await this.#recordAll(principal, grantId, [
          { action: "messages.search" },
          ...skipped.map((message) => ({ action: `messages.search.skipped.${message.skipped}`, targetRef: message.messageRef })),
        ]);
        return {
          action: "search",
          grant_id: grantId,
          trust: "untrusted_email_content",
          messages: messages.map(serializeSummary),
          ...(skipped.length > 0
            ? {
                skipped: skipped.map((message) => ({
                  message_ref: message.messageRef,
                  folder: message.folder,
                  reason: message.skipped,
                })),
              }
            : {}),
        };
      }
      if (input.action === "read") {
        await this.#checkEmailManagerIfElevated(principal, "messages:read", grantId, "messages.read");
        const folder = optionalString(input, "folder", "INBOX");
        const messageRef = requiredString(input, "message_ref");
        const message = await this.#auditUnreadable(principal, grantId, "messages.read", messageRef, () =>
          provider.read({ folder, messageRef }),
        );
        await this.#record(principal, grantId, "messages.read", messageRef);
        return {
          action: "read",
          grant_id: grantId,
          trust: "untrusted_email_content",
          message: serializeDetail(message),
        };
      }
      if (input.action === "update") {
        await this.#requireEmailManagerScope(principal, "messages:update", grantId, "messages.update");
        if (!provider.updateFlags) throw new Error("mailbox provider does not support editing message flags");
        const folder = optionalString(input, "folder", "INBOX");
        const messageRef = requiredString(input, "message_ref");
        const parseFlags = (field: "add_flags" | "remove_flags"): AllowedMessageFlag[] => {
          const rawFlags = input[field];
          if (rawFlags === undefined) return [];
          if (!Array.isArray(rawFlags)) throw new ReadableRefusal(`${field} must be a string array`);
          const parsed: AllowedMessageFlag[] = [];
          for (const item of rawFlags) {
            if (typeof item !== "string" || !ALLOWED_MESSAGE_FLAGS.has(item)) {
              throw new ReadableRefusal("Only \\Seen, \\Flagged, and \\Answered flags may be edited.");
            }
            if (!parsed.includes(item as AllowedMessageFlag)) parsed.push(item as AllowedMessageFlag);
          }
          return parsed;
        };
        const addFlags = parseFlags("add_flags");
        const removeFlags = parseFlags("remove_flags");
        if (addFlags.length === 0 && removeFlags.length === 0) {
          throw new ReadableRefusal("add_flags or remove_flags must name at least one flag");
        }
        const result = await provider.updateFlags({ folder, messageRef, addFlags, removeFlags });
        await this.#record(principal, grantId, "messages.update", messageRef);
        return {
          action: "update",
          grant_id: grantId,
          folder: result.folder,
          message_ref: result.messageRef,
          add_flags: result.addFlags,
          remove_flags: result.removeFlags,
        };
      }
      if (input.action === "move") {
        await this.#checkEmailManagerIfElevated(principal, "messages:move", grantId, "messages.move");
        if (!provider.move) {
          throw new Error("mailbox provider does not support moving messages");
        }
        const fromFolder = optionalString(input, "folder", "INBOX");
        const messageRef = requiredString(input, "message_ref");
        const result = await provider.move({
          messageRef,
          fromFolder,
          toFolder: requiredString(input, "destination"),
        });
        await this.#record(principal, grantId, "messages.move", messageRef);
        return {
          action: "move",
          grant_id: grantId,
          message_ref: result.messageRef,
          folder: result.folder,
        };
      }
      if (input.action === "trash") {
        await this.#checkEmailManagerIfElevated(principal, "messages:trash", grantId, "messages.trash");
        if (!provider.trash) {
          throw new Error("mailbox provider does not support recoverable trash");
        }
        const folder = optionalString(input, "folder", "INBOX");
        const messageRef = requiredString(input, "message_ref");
        const result = await provider.trash({ folder, messageRef });
        await this.#record(principal, grantId, "messages.trash", messageRef);
        return {
          action: "trash",
          grant_id: grantId,
          message_ref: result.messageRef,
          folder: result.folder,
        };
      }
      if (input.action === "delete_permanent") {
        await this.#requireEmailManagerScope(principal, "messages:delete_permanent", grantId, "messages.delete_permanent");
        if (!provider.permanentDelete) {
          throw new Error("mailbox provider does not support permanent deletion");
        }
        // Require explicit folder and exact message_ref; never default or purge a folder.
        const folder = requiredString(input, "folder");
        const messageRef = requiredString(input, "message_ref");
        const result = await provider.permanentDelete({ folder, messageRef });
        await this.#record(principal, grantId, "messages.delete_permanent", messageRef);
        return {
          action: "delete_permanent",
          grant_id: grantId,
          folder: result.folder,
          message_ref: result.messageRef,
          deleted: true,
        };
      }
      throw new Error("unsupported messages action");
    }

    if (tool === "magic_link") {
      if (principal.role === "email_manager") {
        await this.#record(principal, grantId, "magic_link.refused.unauthorized");
        throw new Error("magic_link is outside the email manager scope");
      }
      const policy = this.#magicLinkPolicy.get(grantId);
      if (!policy) {
        await this.#record(principal, grantId, "magic_link.refused.disabled");
        return {
          action: requiredString(input, "action"),
          grant_id: grantId,
          success: false,
          outcome: "disabled",
          detail: "Magic links are turned off for this mailbox by the operator. No messages were read.",
        };
      }
      if (input.action === "release") {
        const claimId = requiredString(input, "claim_id");
        const claim = this.#magicLinkClaims.get(claimId);
        if (!claim || claim.grantId !== grantId) throw new Error("magic link claim was not found");
        if (claim.runId !== principal.runId) throw new Error("magic link claim does not belong to this run");
        if (new Date(claim.expiresAt).getTime() <= this.#now().getTime()) {
          this.#magicLinkClaims.delete(claimId);
          throw new Error("magic link claim expired");
        }
        this.#magicLinkClaims.delete(claimId);
        await this.#record(principal, grantId, "magic_link.release", claimId);
        return { action: "release", grant_id: grantId, claim_id: claimId, released: true };
      }
      if (input.action === "consume") {
        const claimId = requiredString(input, "claim_id");
        const claim = this.#magicLinkClaims.get(claimId);
        if (!claim || claim.grantId !== grantId) throw new Error("magic link claim was not found");
        if (claim.runId !== principal.runId) throw new Error("magic link claim does not belong to this run");
        if (new Date(claim.expiresAt).getTime() <= this.#now().getTime()) {
          this.#magicLinkClaims.delete(claimId);
          throw new Error("magic link claim expired");
        }
        if (!provider.trash) throw new Error("mailbox provider does not support recoverable trash");
        await provider.trash({ folder: claim.folder, messageRef: claim.messageRef });
        this.#magicLinkClaims.delete(claimId);
        await this.#record(principal, grantId, "magic_link.consume", claimId);
        return { action: "consume", grant_id: grantId, claim_id: claimId, consumed: true };
      }
      if (input.action !== "claim") throw new Error("unsupported magic link action");
      const folder = optionalString(input, "folder", "INBOX");
      const attemptId = requiredString(input, "attempt_id");
      const requestTime = requiredDate(input, "request_time");
      const recipientAlias = requiredString(input, "recipient_alias");
      const expectedSender = requiredString(input, "expected_sender");
      const expectedHostname = requiredString(input, "expected_hostname");
      if (
        !policy.expectedSenders.has(expectedSender.trim().toLowerCase()) ||
        !policy.expectedHostnames.has(expectedHostname.trim().toLowerCase())
      ) {
        throw new Error("magic link is not allowed by operator policy");
      }
      const publicKey = createPublicKey(requiredString(input, "public_key"));
      if (
        publicKey.asymmetricKeyType !== "rsa" ||
        (publicKey.asymmetricKeyDetails?.modulusLength ?? 0) < 2048
      ) {
        throw new Error("public_key must be RSA-2048 or stronger");
      }
      let searchLimited = false;
      const { messages, skipped } = await this.#auditUnreadable(principal, grantId, "magic_link.claim", undefined, () =>
        this.#search(provider, {
          folder,
          query: "ALL",
          limit: MAX_SEARCH_LIMIT,
          arrivedSince: requestTime,
          onLimited: () => {
            searchLimited = true;
          },
        }),
      );
      if (searchLimited) {
        await this.#record(principal, grantId, "magic_link.claim.refused.search_limited");
        throw new ReadableRefusal(
          "The magic-link search reached its message limit, so the expected message could not be confirmed.",
        );
      }
      // A skipped message, or one with a cut address list, that did not arrive before the request could be a second match.
      if (messages.some((message) => message.truncated && couldHaveArrivedSince(message, requestTime))) {
        throw new Error("magic link message correlation failed");
      }
      const relevantSkipped = skipped.filter((message) => couldHaveArrivedSince(message, requestTime));
      if (relevantSkipped.length > 0) {
        await this.#recordAll(
          principal,
          grantId,
          relevantSkipped.map((message) => ({ action: `magic_link.claim.skipped.${message.skipped}`, targetRef: message.messageRef })),
        );
        throw new Error("magic link message correlation failed");
      }
      const candidates = messages.filter(
        (message) =>
          arrivedSince(message, requestTime) &&
          isExactSender(message.sender, expectedSender) &&
          message.to.some((address) => sameAddress(address, recipientAlias)),
      );
      if (candidates.length === 0) {
        throw new ReadableRefusal("No matching magic-link message has arrived yet.");
      }
      if (candidates.length !== 1) throw new Error("magic link message correlation failed");
      assertRunning();
      const { messageRef } = candidates[0]!;
      const message = await this.#auditUnreadable(principal, grantId, "magic_link.claim", messageRef, () => provider.read({ folder, messageRef }));
      // A claim of an ended run would only block the message.
      assertRunning();
      if (
        !arrivedSince(message, requestTime) ||
        !isExactSender(message.sender, expectedSender) ||
        !message.to.some((address) => sameAddress(address, recipientAlias))
      ) {
        throw new Error("magic link message identity changed");
      }
      // Links in the missing part could make the expected one ambiguous.
      if (message.truncated || message.htmlTruncated) throw new Error("magic link message is ambiguous or invalid");
      const currentTime = this.#now().getTime();
      for (const [existingClaimId, existingClaim] of this.#magicLinkClaims) {
        if (new Date(existingClaim.expiresAt).getTime() <= currentTime) {
          this.#magicLinkClaims.delete(existingClaimId);
        }
      }
      if (
        [...this.#magicLinkClaims.values()].some(
          (claim) => claim.grantId === grantId && claim.messageRef === message.messageRef,
        )
      ) {
        throw new Error("magic link message is already claimed");
      }
      const url = oneExpectedHttpsLink(message.text, message.html, expectedHostname);
      const contentKey = randomBytes(32);
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", contentKey, iv);
      const ciphertext = Buffer.concat([cipher.update(url, "utf8"), cipher.final()]);
      const encryptedKey = publicEncrypt(
        { key: publicKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" },
        contentKey,
      );
      const claimId = randomUUID();
      const expiresAt = new Date(currentTime + 5 * 60_000).toISOString();
      this.#magicLinkClaims.set(claimId, {
        attemptId,
        claimId,
        expiresAt,
        folder,
        grantId,
        messageRef: message.messageRef,
        runId: principal.runId,
      });
      await this.#record(principal, grantId, "magic_link.claim", claimId);
      return {
        action: "claim",
        grant_id: grantId,
        attempt_id: attemptId,
        claim_id: claimId,
        expires_at: expiresAt,
        algorithm: "RSA-OAEP-256+A256GCM",
        trust: "ephemeral_bearer_ciphertext",
        encrypted_key: encryptedKey.toString("base64"),
        iv: iv.toString("base64"),
        auth_tag: cipher.getAuthTag().toString("base64"),
        ciphertext: ciphertext.toString("base64"),
      };
    }

    if (tool === "attachments") {
      if (principal.role === "email_manager") {
        await this.#record(principal, grantId, "attachments.refused.unauthorized");
        throw new Error("attachments is outside the email manager scope");
      }
      if (input.action === "download") {
        if (!provider.downloadAttachment || !this.#quarantine) {
          throw new Error("mailbox provider attachment quarantine is unavailable");
        }
        const folder = optionalString(input, "folder", "INBOX");
        const messageRef = requiredString(input, "message_ref");
        const attachmentRef = requiredString(input, "attachment_ref");
        const { downloadAttachment } = provider;
        const run = this.#quarantine.track(principal.runId, principal.expiresAt);
        const downloaded = await this.#auditUnreadable(principal, grantId, "attachments.download", attachmentRef, () =>
          downloadAttachment.call(provider, { folder, messageRef, attachmentRef }),
        );
        let attachment;
        try {
          // Downloading from the mail server takes a while; do not quarantine or scan if the run/identity ended meanwhile.
          assertRunning();
          attachment = await this.#quarantine.store({
            runId: principal.runId,
            run,
            grantId,
            attachmentRef,
            filename: downloaded.filename,
            contentType: downloaded.contentType,
            content: downloaded.content,
            beforeKeeping: () => {
              assertRunning();
              this.#assertStillOpen(grantId, provider, principal);
            },
          });
        } catch (error) {
          if (error instanceof QuarantineRefusal) {
            await this.#record(principal, grantId, `attachments.download.refused.${error.reason}`, attachmentRef);
          }
          throw error;
        } finally {
          downloaded.content.fill(0);
        }
        await this.#record(principal, grantId, "attachments.download", attachmentRef);
        return {
          action: "download",
          grant_id: grantId,
          attachment: {
            attachment_ref: attachment.attachment_ref,
            filename: attachment.filename,
            content_type: attachment.content_type,
            expires_at: attachment.expires_at,
            sandbox_required: true,
          },
        };
      }
      if (input.action === "inspect") {
        if (!this.#quarantine || !this.#attachmentInspector) throw new Error("sandboxed attachment inspection is unavailable");
        const attachmentRef = requiredString(input, "attachment_ref");
        const attachment = this.#quarantine.resolveForGrant(principal.runId, grantId, attachmentRef);
        const inspection = await this.#attachmentInspector.inspect(attachment.path);
        this.#assertStillOpen(grantId, provider, principal);
        await this.#record(principal, grantId, "attachments.inspect", attachmentRef);
        return {
          action: "inspect",
          grant_id: grantId,
          trust: "untrusted_email_content",
          inspection: {
            content_type: inspection.contentType,
            ...(inspection.text === undefined ? {} : { text: inspection.text }),
          },
        };
      }
      if (input.action === "export") {
        // Without a usable reference there is nothing to find, but the attempt is recorded.
        const attachmentRef = typeof input.attachment_ref === "string" ? input.attachment_ref.trim() : "";
        return this.#exportAttachment(principal, grantId, attachmentRef);
      }
      if (input.action === "discard") {
        const attachmentRef = requiredString(input, "attachment_ref");
        const discarded = await this.#quarantine?.discard(principal.runId, grantId, attachmentRef, () =>
          this.#record(principal, grantId, "attachments.discard", attachmentRef),
        ) ?? false;
        return { action: "discard", grant_id: grantId, discarded };
      }
      throw new Error("unsupported attachments action");
    }

    if (tool === "send") {
      if (input.action === "draft") {
        await this.#checkEmailManagerIfElevated(principal, "drafts:create", grantId, "send.draft");
        if (!provider.createDraft) {
          throw new Error("mailbox provider does not support drafts");
        }
        const result = await provider.createDraft({
          to: recipients(input, "to", true),
          cc: recipients(input, "cc", false),
          bcc: recipients(input, "bcc", false),
          subject: requiredString(input, "subject"),
          text: requiredString(input, "body"),
        });
        await this.#record(principal, grantId, "send.draft", result.draftRef);
        return {
          action: "draft",
          grant_id: grantId,
          draft_ref: result.draftRef,
          folder: result.folder,
        };
      }
      if (input.action === "update_draft") {
        await this.#requireEmailManagerScope(principal, "drafts:update", grantId, "send.update_draft");
        if (!provider.updateDraft) {
          throw new Error("mailbox provider does not support updating drafts");
        }
        const folder = optionalString(input, "folder", "Drafts");
        const messageRef = requiredString(input, "message_ref");
        const result = await provider.updateDraft({
          folder,
          messageRef,
          to: recipients(input, "to", true),
          cc: recipients(input, "cc", false),
          bcc: recipients(input, "bcc", false),
          subject: requiredString(input, "subject"),
          text: requiredString(input, "body"),
        });
        await this.#record(principal, grantId, "send.update_draft", result.draftRef);
        return {
          action: "update_draft",
          grant_id: grantId,
          draft_ref: result.draftRef,
          folder: result.folder,
        };
      }
      if (input.action !== "new" && input.action !== "reply") {
        throw new Error("unsupported send action");
      }
      await this.#checkEmailManagerIfElevated(
        principal,
        input.action === "new" ? "send:new" : "send:reply",
        grantId,
        `send.${input.action}`,
      );
      const rawKey = input.idempotency_key;
      if (typeof rawKey !== "string" || !rawKey.trim()) {
        throw new ReadableRefusal(`idempotency_key is required: ${IDEMPOTENCY_KEY_FORMAT}`);
      }
      const idempotencyKey = rawKey;
      const cc = recipients(input, "cc", false);
      const bcc = recipients(input, "bcc", false);
      const body = requiredString(input, "body");
      const namesRecipient = input.action === "new" || input.to !== undefined;
      const to = namesRecipient ? recipients(input, "to", true) : [];
      const request = requestDigest(input, to, cc, bcc);
      const replyToRef = input.action === "reply" ? requiredString(input, "message_ref") : undefined;
      const refused = (reason: string) => this.#record(principal, grantId, `send.${input.action}.refused.${reason}`, replyToRef ?? idempotencyKey);
      const previous = this.#circuitBreaker.previousResult(grantId, idempotencyKey, request, replyToRef);
      const answerRepeated = async (answer: Record<string, unknown>) => {
        if (answer.outcome === "key_reused") await refused("key_reused");
        return answer;
      };
      if (previous) return answerRepeated(previous);
      let original:
        | Awaited<ReturnType<MailboxProvider["read"]>>
        | undefined;
      if (replyToRef) {
        const messageRef = replyToRef;
        const folder = optionalString(input, "folder", "INBOX");
        original = await this.#auditUnreadable(principal, grantId, "send.reply", messageRef, () =>
          provider.read({ folder, messageRef }),
        );
        if (original.autoSubmitted) {
          await refused("automatic");
          throw new SendRefusal("automatic");
        }
        if (!namesRecipient) {
          // The sender controls the message, so it never decides where a reply goes. The caller names the recipient.
          await refused("recipient_needed");
          return {
            action: "reply",
            grant_id: grantId,
            success: false,
            outcome: "recipient_needed",
            detail: "Nothing was sent. Name the recipient of this reply in `to`.",
            ...(original.sender ? { sender: original.sender } : {}),
          };
        }
      }
      // Reading the original of a reply takes a while.
      assertRunning();
      let reservation;
      try {
        reservation = this.#circuitBreaker.reserve({
          grantId,
          idempotencyKey,
          recipientCount: to.length + cc.length + bcc.length,
          ...(replyToRef ? { replyToRef } : {}),
          request,
          ...(provider.grant.outboundLimits ? { providerLimits: provider.grant.outboundLimits } : {}),
        });
      } catch (error) {
        if (error instanceof SendRefusal) await refused(error.reason);
        throw error;
      }
      if (reservation.status === "duplicate") return answerRepeated(reservation.result);
      try {
        const result =
          input.action === "reply"
            ? await (() => {
                if (!provider.reply || !original || !replyToRef) {
                  throw new Error("mailbox provider does not support replying");
                }
                return provider.reply({
                  to,
                  cc,
                  bcc,
                  subject: optionalString(input, "subject", original.subject),
                  text: body,
                  folder: original.folder,
                  messageRef: replyToRef,
                  ...(original.messageId ? { inReplyTo: original.messageId } : {}),
                  references: original.references ?? (original.messageId ? [original.messageId] : []),
                });
              })()
            : await (() => {
                if (!provider.send) {
                  throw new Error("mailbox provider does not support sending");
                }
                return provider.send({
                  to,
                  cc,
                  bcc,
                  subject: requiredString(input, "subject"),
                  text: body,
                });
              })();
        const response = {
          action: input.action,
          grant_id: grantId,
          success: true,
          message_id: result.messageId,
          deduplicated: false,
        };
        return await this.#finishSend(principal, grantId, idempotencyKey, `send.${input.action}`, result.messageId, response);
      } catch (error) {
        if (error instanceof SendOutcomeUnknownError) {
          // Completing the reservation keeps the reply lock and rate-limit slot, and a repeated key gets this answer.
          return this.#finishSend(principal, grantId, idempotencyKey, `send.${input.action}.uncertain`, idempotencyKey, uncertainSend(grantId, input.action));
        }
        this.#circuitBreaker.abort(grantId, idempotencyKey);
        throw error;
      }
    }

    throw new Error("unsupported mail gateway tool");
  }

  /**
   * Stores and audits the outcome of a send. The message may be gone already, so a failed write must not hide the
   * outcome: a caller that saw only an error could send it again.
   */
  async #finishSend(
    principal: AgentPrincipal,
    grantId: string,
    idempotencyKey: string,
    action: string,
    targetRef: string,
    response: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    try {
      this.#circuitBreaker.commit(grantId, idempotencyKey, response);
      await this.#record(principal, grantId, action, targetRef);
      return response;
    } catch {
      const detail = [response.detail, "The gateway could not record this outcome."].filter(Boolean).join(" ");
      return { ...response, detail };
    }
  }

  /** Separates the messages a search returned from those it skipped. */
  async #search(provider: MailboxProvider, input: SearchMailInput) {
    const entries = await provider.search(input);
    return {
      messages: entries.flatMap((entry) => ("skipped" in entry ? [] : [entry])),
      skipped: entries.flatMap((entry) => ("skipped" in entry ? [entry] : [])),
    };
  }

  /** Runs an operation and records when the gateway refused a message, or was too busy to look for one. */
  async #auditUnreadable<T>(
    principal: AgentPrincipal,
    grantId: string,
    action: string,
    targetRef: string | undefined,
    operation: () => Promise<T>,
  ): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof UnreadableMessageError) {
        await this.#record(principal, grantId, `${action}.refused.${error.reason}`, targetRef);
      }
      throw error;
    }
  }

  async #exportAttachment(
    principal: AgentPrincipal,
    grantId: string,
    attachmentRef: string,
  ): Promise<Record<string, unknown>> {
    let approved;
    try {
      approved = await this.#approveExport(principal.runId, grantId, attachmentRef);
    } catch (error) {
      const reason = error instanceof AttachmentExportRefusal ? error.reason : "internal_error";
      await this.#record(principal, grantId, `attachments.export.refused.${reason}`, attachmentRef);
      throw error;
    }
    const { content, checked } = approved;
    try {
      await this.#record(principal, grantId, "attachments.export", attachmentRef);
      return {
        action: "export",
        grant_id: grantId,
        trust: "untrusted_email_content",
        attachment: {
          attachment_ref: attachmentRef,
          content_type: checked.contentType,
          size: content.length,
          ...(checked.spreadsheetFormulaRisk === undefined
            ? {}
            : { spreadsheet_formula_risk: checked.spreadsheetFormulaRisk }),
        },
        content_base64: content.toString("base64"),
      };
    } finally {
      content.fill(0);
    }
  }

  async #approveExport(
    runId: string,
    grantId: string,
    attachmentRef: string,
  ): Promise<{ content: Buffer; checked: ExportableAttachment }> {
    if (!this.#mayExport(grantId)) throw new AttachmentExportRefusal("not_enabled");
    // Each scan loads the whole signature database, so exports are limited to one per run and two overall.
    if (this.#exportingRuns.has(runId) || this.#exportingRuns.size >= MAX_CONCURRENT_EXPORTS) {
      throw new AttachmentExportRefusal("busy");
    }
    this.#exportingRuns.add(runId);
    try {
      return await this.#checkAndScan(runId, grantId, attachmentRef);
    } finally {
      this.#exportingRuns.delete(runId);
    }
  }

  async #checkAndScan(
    runId: string,
    grantId: string,
    attachmentRef: string,
  ): Promise<{ content: Buffer; checked: ExportableAttachment }> {
    const quarantine = this.#quarantine;
    const resolve = () => {
      try {
        if (quarantine) return quarantine.resolveForGrant(runId, grantId, attachmentRef);
      } catch {
        // Every lookup failure gets the same refusal, so a caller cannot probe other runs or grants.
      }
      throw new AttachmentExportRefusal("unavailable");
    };
    const attachment = resolve();
    const content = await quarantine?.read(attachment, this.#exportMaxBytes);
    if (!content) throw new AttachmentExportRefusal("too_large");
    try {
      const checked = await this.#exportChecker.check({
        filename: attachment.filename,
        contentType: attachment.content_type,
        content,
      });
      // The run may have ended, the attachment expired, or the mailbox been closed to agents during the check or the scan.
      const assertStillThere = () => {
        if (resolve() !== attachment) throw new AttachmentExportRefusal("unavailable");
      };
      assertStillThere();
      let clean;
      try {
        clean = (await this.#exportScanner?.scanContent(content))?.clean;
      } catch (error) {
        throw new AttachmentExportRefusal(error instanceof QuarantineRefusal ? "busy" : "scan_failed");
      }
      if (clean === undefined) throw new AttachmentExportRefusal("scan_failed");
      if (!clean) throw new AttachmentExportRefusal("infected");
      assertStillThere();
      return { content, checked };
    } catch (error) {
      content.fill(0);
      throw error;
    }
  }

  async #record(principal: AgentPrincipal, grantId: string, action: string, targetRef?: string): Promise<void> {
    await this.#audit(this.#event(principal, grantId, action, targetRef));
  }

  async #recordAll(
    principal: AgentPrincipal,
    grantId: string,
    entries: Array<{ action: string; targetRef?: string }>,
  ): Promise<void> {
    const events = entries.map((entry) => this.#event(principal, grantId, entry.action, entry.targetRef));
    if (this.#auditAll) await this.#auditAll(events);
    else for (const event of events) await this.#audit(event);
  }

  #event(principal: AgentPrincipal, grantId: string, action: string, targetRef?: string): GatewayAuditEvent {
    return {
      occurredAt: this.#now().toISOString(),
      runId: principal.runId,
      nodeId: principal.nodeId,
      grantId,
      action,
      ...(targetRef ? { targetRef } : {}),
    };
  }
}
