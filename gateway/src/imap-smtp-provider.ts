import { ImapFlow, type ListOptions, type ListResponse, type SearchObject } from "imapflow";
import { createTransport } from "nodemailer";
import { z } from "zod";

import { Limiter } from "./limiter.js";
import { sharedMessageParser, UnreadableMessageError, type MessageParser } from "./message-parser.js";
import { ALLOWED_MESSAGE_FLAGS, findFolder, FolderCreateRefusal, ReadableRefusal, SendOutcomeUnknownError } from "./provider.js";
import { describeSender } from "./recipients.js";
import type {
  DeleteMailResult,
  DownloadAttachmentInput,
  DownloadAttachmentResult,
  DraftMailResult,
  MailFolder,
  MailMessageDetail,
  MailMessageSummary,
  MailboxGrantDescriptor,
  MailboxProvider,
  MoveMailInput,
  MoveMailResult,
  ReadMailInput,
  RenameFolderInput,
  RenameFolderResult,
  ReplyMailInput,
  SearchMailInput,
  SendMailInput,
  SendMailResult,
  SkippedMessage,
  UpdateDraftInput,
  UpdateFlagsInput,
  UpdateFlagsResult,
} from "./provider.js";

/** Above the largest message that common providers accept with 25 MiB of attachments. */
const MAX_MESSAGE_BYTES = 50 * 1024 * 1024;
const SEARCH_TIMEOUT_MS = 30_000;
const READ_TIMEOUT_MS = 60_000;
const LOGOUT_TIMEOUT_MS = 2_000;
/** Bounds the message data that the gateway holds. Every mailbox shares it. */
const downloads = new Limiter(6, 64, () => new UnreadableMessageError("busy"));
const SEARCH_BATCH_BYTES = 8 * 1024 * 1024;
const SEARCH_BATCH_MESSAGES = 20;
const MESSAGE_REF_PREFIX = "imap1:";
const ATTACHMENT_REF_PREFIX = "imap-att1:";
const SOURCE_LIMIT = { start: 0, maxLength: MAX_MESSAGE_BYTES + 1 };

export interface MailServerEndpoint {
  host: string;
  port: number;
  secure: boolean;
}

export interface MailboxConnection {
  mailboxAddress: string;
  username: string;
  /** Only where the server for sending wants another name than the one for reading. */
  smtpUsername?: string;
  displayName?: string;
  sendAs?: string;
  password?: string;
  accessToken?: string;
  imap: MailServerEndpoint;
  smtp: MailServerEndpoint;
}

export interface MailboxConnectionSource {
  getConnection(grantId: string): Promise<MailboxConnection>;
}

export interface ImapSmtpProviderOptions {
  grant: MailboxGrantDescriptor;
  connections: MailboxConnectionSource;
  parser?: MessageParser;
  searchTimeoutMs?: number;
}

interface MessageReferencePayload {
  version: 1;
  folder: string;
  uidValidity: string;
  uid: number;
}

interface AttachmentReferencePayload {
  version: 1;
  messageRef: string;
  index: number;
}

function encodeReference(prefix: string, value: unknown): string {
  return `${prefix}${Buffer.from(JSON.stringify(value), "utf8").toString("base64url")}`;
}

function decodeReference<T>(prefix: string, value: string): T {
  if (!value.startsWith(prefix)) {
    throw new Error("mail provider reference is invalid");
  }
  try {
    return JSON.parse(Buffer.from(value.slice(prefix.length), "base64url").toString("utf8")) as T;
  } catch {
    throw new Error("mail provider reference is invalid");
  }
}

function messageReference(folder: string, uidValidity: bigint, uid: number): string {
  return encodeReference(MESSAGE_REF_PREFIX, { version: 1, folder, uidValidity: String(uidValidity), uid });
}

function parseMessageReference(value: string, expectedFolder: string): MessageReferencePayload {
  const parsed = decodeReference<Partial<MessageReferencePayload>>(MESSAGE_REF_PREFIX, value);
  if (
    parsed.version !== 1 ||
    parsed.folder !== expectedFolder ||
    typeof parsed.uidValidity !== "string" ||
    typeof parsed.uid !== "number" ||
    !Number.isSafeInteger(parsed.uid) ||
    parsed.uid <= 0 ||
    // Another spelling of a reference would count as another message.
    encodeReference(MESSAGE_REF_PREFIX, { version: 1, folder: parsed.folder, uidValidity: parsed.uidValidity, uid: parsed.uid }) !== value
  ) {
    throw new Error("mail provider reference is invalid for this folder");
  }
  return parsed as MessageReferencePayload;
}

function attachmentReference(messageRef: string, index: number): string {
  return encodeReference(ATTACHMENT_REF_PREFIX, { version: 1, messageRef, index });
}

function parseAttachmentReference(value: string, messageRef: string): AttachmentReferencePayload {
  const parsed = decodeReference<Partial<AttachmentReferencePayload>>(ATTACHMENT_REF_PREFIX, value);
  if (
    parsed.version !== 1 ||
    parsed.messageRef !== messageRef ||
    typeof parsed.index !== "number" ||
    !Number.isSafeInteger(parsed.index) ||
    parsed.index < 0 ||
    attachmentReference(messageRef, parsed.index) !== value
  ) {
    throw new Error("attachment reference is invalid for this message");
  }
  return parsed as AttachmentReferencePayload;
}

const specialUseRoles = new Map<string, NonNullable<MailFolder["role"]>>([
  ["\\archive", "archive"],
  ["\\all", "archive"],
  ["\\drafts", "drafts"],
  ["\\inbox", "inbox"],
  ["\\junk", "spam"],
  ["\\sent", "sent"],
  ["\\trash", "trash"],
]);

function folderRole(path: string, flags: Iterable<string | Buffer | undefined>): MailFolder["role"] {
  for (const flag of flags) {
    const role = flag && specialUseRoles.get(asciiFold(wireText(flag)));
    if (role) return role;
  }
  return path.toUpperCase() === "INBOX" ? "inbox" : undefined;
}

/** Generous ceiling on recent UIDs scanned for INTERNALDATE so a massive flood still fails closed quickly. */
const MAX_RECENT_FACTS = 20_000;
const FACTS_BATCH_SIZE = 200;
/** Wide margin for IMAP date-only SINCE and timezone differences before exact INTERNALDATE filtering. */
const SEARCH_SINCE_MARGIN_MS = 2 * 86_400_000;

function searchCriteria(query: string, arrivedSince?: Date): SearchObject {
  const trimmed = query.trim();
  const base = ((): SearchObject => {
    if (!trimmed || trimmed === "*") return { all: true };
    const upper = trimmed.toUpperCase();
    if (upper === "ALL") return { all: true };
    if (upper === "UNSEEN" || upper === "UNREAD") return { seen: false };
    if (upper === "SEEN" || upper === "READ") return { seen: true };
    if (upper === "FLAGGED" || upper === "STARRED") return { flagged: true };
    for (const [prefix, key] of [
      ["FROM ", "from"],
      ["TO ", "to"],
      ["SUBJECT ", "subject"],
      ["TEXT ", "text"],
    ] as const) {
      if (upper.startsWith(prefix)) return { [key]: trimmed.slice(prefix.length).trim() };
    }
    return { text: trimmed };
  })();
  if (!arrivedSince) return base;
  const since = new Date(Math.min(Date.now(), arrivedSince.getTime()) - SEARCH_SINCE_MARGIN_MS);
  return base.all ? { since } : { ...base, since };
}

/** A mail server on this machine may be used without encryption. */
export function isLoopbackHost(host: string): boolean {
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

function createImapClient(connection: MailboxConnection): ImapFlow {
  const auth = connection.accessToken
    ? { user: connection.username, accessToken: connection.accessToken }
    : { user: connection.username, pass: connection.password ?? "" };
  const client = new ImapFlow({
    host: connection.imap.host,
    port: connection.imap.port,
    secure: connection.imap.secure,
    ...(!connection.imap.secure ? { doSTARTTLS: !isLoopbackHost(connection.imap.host) } : {}),
    auth,
    logger: false,
    maxLiteralSize: MAX_MESSAGE_BYTES + 1024,
  });
  // The pending call already rejects when the connection fails. Without a listener the same error would also stop the
  // whole process.
  client.on("error", () => undefined);
  return client;
}

function createSmtpTransport(connection: MailboxConnection) {
  const implicitTls = connection.smtp.secure || connection.smtp.port === 465;
  const auth = connection.accessToken
    ? { type: "OAuth2" as const, user: connection.username, accessToken: connection.accessToken }
    : { user: connection.smtpUsername ?? connection.username, pass: connection.password ?? "" };
  return createTransport({
    host: connection.smtp.host,
    port: connection.smtp.port,
    secure: implicitTls,
    requireTLS: !implicitTls && !isLoopbackHost(connection.smtp.host),
    auth,
  });
}

/** SMTP failures that happen before the server can accept a message. */
const NOT_SENT_CODES = new Set(["EAUTH", "EDNS", "EENVELOPE", "ENOAUTH", "EREQUIRETLS", "ETLS"]);

/**
 * Sends once. A lost connection looks the same before and after the server accepts the message, so any failure that
 * does not prove the message was refused is reported as unknown. Connecting and signing in first, on a separate
 * connection, keeps ordinary outages out of that: a failure there means that nothing was sent.
 */
async function sendOnce(
  transport: ReturnType<typeof createSmtpTransport>,
  mail: Parameters<typeof transport.sendMail>[0],
): Promise<SendMailResult> {
  await transport.verify();
  try {
    return { messageId: (await transport.sendMail(mail)).messageId };
  } catch (error) {
    const { code, responseCode, syscall } = error as { code?: string; responseCode?: number; syscall?: string };
    const refused = code === "EMESSAGE" && responseCode !== undefined && responseCode >= 400;
    if (refused || syscall === "connect" || syscall === "getaddrinfo" || NOT_SENT_CODES.has(code ?? "")) throw error;
    throw new SendOutcomeUnknownError({ cause: error });
  }
}

function formatFrom(connection: MailboxConnection): string | { name: string; address: string } {
  const address = connection.sendAs ?? connection.mailboxAddress;
  if (/[\r\n\0]/.test(address) || (connection.displayName && /[\r\n\0]/.test(connection.displayName))) {
    throw new ReadableRefusal("Configured sender header contains disallowed control characters.");
  }
  return connection.displayName ? { name: connection.displayName, address } : address;
}

async function composeRaw(connection: MailboxConnection, input: SendMailInput, headers: Record<string, string> = {}): Promise<Buffer> {
  const transport = createTransport({ streamTransport: true, buffer: true, newline: "unix" });
  const result = await transport.sendMail({
    from: formatFrom(connection),
    to: input.to,
    cc: input.cc,
    bcc: input.bcc,
    subject: input.subject,
    text: input.text,
    headers,
  });
  transport.close();
  if (Buffer.isBuffer(result.message)) return result.message;
  if (typeof result.message === "string") return Buffer.from(result.message);
  const chunks: Buffer[] = [];
  for await (const chunk of result.message) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
}

async function listMailboxes(client: ImapFlow, options?: ListOptions): Promise<ListResponse[]> {
  return (await client.list(options)).map((folder) => {
    const wireName: unknown = folder.pathAsListed;
    return Buffer.isBuffer(wireName) ? { ...folder, pathAsListed: wireName.toString("utf8") } : folder;
  });
}

const nameToken = z.object({ value: z.union([z.string(), z.instanceof(Buffer)]) }).transform((token) => token.value);
const namespacePrefix = z.object({
  type: z.enum(["STRING", "LITERAL"]),
  value: z.union([z.string(), z.instanceof(Buffer)]),
}).transform((token) => token.value);
const namespaceDelimiter = z.object({ type: z.literal("STRING"), value: z.string() }).transform((token) => token.value);
const namespaceEntry = z.tuple([namespacePrefix, namespaceDelimiter.nullable()]);
const nonPersonalNamespaces = z.array(namespaceEntry).min(1).nullable();
const namespaceReply = z.object({
  attributes: z.tuple([z.tuple([namespaceEntry]), nonPersonalNamespaces, nonPersonalNamespaces]),
});
const listReply = z.object({
  attributes: z.tuple([z.array(nameToken), z.unknown(), nameToken]).rest(z.unknown()),
});
const folderSegment = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,62}$/;
const asciiFold = (name: string) => name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
const isFolderSegment = (segment: string) =>
  folderSegment.test(segment) && !segment.endsWith(" ") && asciiFold(segment) !== "nil";
const wireText = (value: string | Buffer) => typeof value === "string" ? value : value.toString("utf8");

function isSelectableMailbox(flags: Iterable<string | Buffer>): boolean {
  return !Array.from(flags).some((flag) => ["\\nonexistent", "\\noselect"].includes(asciiFold(wireText(flag))));
}

const folderCreateProviders = new Set(["google-oauth", "microsoft-oauth"]);
const supportedFolderNamespace = {
  revision: "IMAP4rev1",
  prefix: "",
  delimiter: "/",
  otherUsers: false,
  shared: false,
};

function usesImap4Rev2(client: ImapFlow): boolean {
  return client.enabled.has("IMAP4REV2") ||
    ((client.capabilities.has("IMAP4rev2") || client.capabilities.has("IMAP4REV2")) &&
      !client.capabilities.has("IMAP4rev1") && !client.capabilities.has("IMAP4REV1"));
}

type ImapToken = { type: "STRING" | "ATOM"; value: string };

async function rawImapReplies(client: ImapFlow, command: "NAMESPACE" | "LIST", attributes: (ImapToken | ImapToken[])[] | false) {
  const exec = "exec" in client ? client.exec : undefined;
  if (typeof exec !== "function") throw new Error("raw IMAP command unavailable");
  const replies: unknown[] = [];
  const response: unknown = await exec.call(client, command, attributes, {
    untagged: { [command]: async (reply: unknown) => { replies.push(reply); } },
  });
  if (!response || typeof response !== "object" || !("next" in response) || typeof response.next !== "function") {
    throw new Error("invalid raw IMAP response");
  }
  response.next();
  return replies;
}

// ImapFlow normalizes prefixes during connect. Check the unmodified server reply before CREATE.
async function folderCreateNamespace(client: ImapFlow) {
  const rev2 = usesImap4Rev2(client);
  const revision = rev2 ? "IMAP4rev2" :
    client.capabilities.has("IMAP4rev1") || client.capabilities.has("IMAP4REV1") ? "IMAP4rev1" : undefined;
  const expected = supportedFolderNamespace;
  if (revision !== expected.revision || !client.capabilities.has("NAMESPACE")) {
    throw new FolderCreateRefusal("unsupportedNamespace");
  }
  let replies: unknown[];
  try {
    replies = await rawImapReplies(client, "NAMESPACE", false);
  } catch (error) {
    // BAD means the server does not support NAMESPACE; NO (for example throttling or NO [UNAVAILABLE]) and transport failures are temporary.
    const status = (error as { responseStatus?: unknown } | undefined)?.responseStatus;
    throw new FolderCreateRefusal(status === "BAD" ? "unsupportedNamespace" : "namespaceUnavailable");
  }
  if (replies.length !== 1) throw new FolderCreateRefusal("unsupportedNamespace");

  const parsed = namespaceReply.safeParse(replies[0]);
  if (!parsed.success) throw new FolderCreateRefusal("unsupportedNamespace");
  const [[personal], otherUsers, shared] = parsed.data.attributes;
  const [wirePrefix, wireDelimiter] = personal;
  const prefix = wireText(wirePrefix);
  const delimiter = wireDelimiter ?? "";
  if (prefix !== expected.prefix || delimiter !== expected.delimiter ||
    (otherUsers !== null) !== expected.otherUsers || (shared !== null) !== expected.shared) {
    throw new FolderCreateRefusal("unsupportedNamespace");
  }
  const activeNamespace = "namespace" in client ? client.namespace : undefined;
  if (!activeNamespace ||
    typeof activeNamespace !== "object" || !("prefix" in activeNamespace) || !("delimiter" in activeNamespace)) {
    throw new FolderCreateRefusal("unsupportedNamespace");
  }
  // ImapFlow can omit a literal prefix during its initial NAMESPACE parse.
  Object.assign(activeNamespace, { prefix, delimiter });
  return { utf8: client.enabled.has("UTF8=ACCEPT") };
}

// ImapFlow's decoded path can drop a leading delimiter. Decode the raw LIST name without path normalization.
function decodeListedName(name: string, utf8: boolean): string | undefined {
  if (utf8 || !name.includes("&")) return name;
  if (/&(?![A-Za-z0-9+,]*-)/.test(name)) return undefined;
  const decoder = new TextDecoder("utf-16be", { fatal: true, ignoreBOM: true });
  try {
    return name.replace(/&([A-Za-z0-9+,]*)-/g, (_, token: string) => {
      if (!token) return "&";
      const base64 = token.replaceAll(",", "/");
      const bytes = Buffer.from(base64, "base64");
      const decoded = decoder.decode(bytes);
      if (bytes.toString("base64").replace(/=+$/, "") !== base64 || !decoded || /[\x20-\x7e]/.test(decoded)) {
        throw new Error("invalid modified UTF-7 mailbox name");
      }
      return decoded;
    });
  } catch {
    return undefined;
  }
}

async function selectableListRows(client: ImapFlow, attributes: (ImapToken | ImapToken[])[], utf8: boolean) {
  return (await rawImapReplies(client, "LIST", attributes)).flatMap((reply) => {
    const parsed = listReply.safeParse(reply);
    if (!parsed.success) return [];
    const [flags, delimiter, wireName] = parsed.data.attributes;
    if (!isSelectableMailbox(flags)) return [];
    const path = decodeListedName(wireText(wireName), utf8);
    return path === undefined ? [] : [{ path, flags, delimiter }];
  });
}

async function selectableMailboxNames(client: ImapFlow, path: string, utf8: boolean): Promise<string[]> {
  // ImapFlow's convenience list merges LSUB flags by normalized path. Use only raw LIST rows here.
  const rows = await selectableListRows(client, [
    { type: "STRING", value: "" },
    { type: "STRING", value: path },
  ], utf8);
  return rows.map((row) => row.path);
}

async function listMailFolders(client: ImapFlow, selectableOnly: boolean): Promise<MailFolder[]> {
  const folders = await listMailboxes(client, selectableOnly ? { listOnly: true } : undefined);
  return folders.filter((folder) => !selectableOnly || isSelectableMailbox(folder.flags)).map((folder) => {
    // ImapFlow fills specialUse after the LIST-only return.
    const role = folderRole(folder.path, selectableOnly ? folder.flags : [folder.specialUse]);
    return { path: folder.path, name: folder.name, ...(role ? { role } : {}) };
  });
}

async function listSelectableRoles(client: ImapFlow): Promise<MailFolder[]> {
  if (client.capabilities.has("SPECIAL-USE") || client.capabilities.has("LIST-EXTENDED")) {
    try {
      const rows = await selectableListRows(client, [
        { type: "STRING", value: "" },
        { type: "STRING", value: "*" },
        { type: "ATOM", value: "RETURN" },
        [{ type: "ATOM", value: "SPECIAL-USE" }],
      ], client.enabled.has("UTF8=ACCEPT") || usesImap4Rev2(client));
      return rows.map(({ path, flags, delimiter }) => {
        const parsedDelimiter = namespaceDelimiter.safeParse(delimiter);
        const name = parsedDelimiter.success && parsedDelimiter.data.length === 1
          ? path.slice(path.lastIndexOf(parsedDelimiter.data) + 1)
          : path;
        const role = folderRole(path, flags);
        return { path, name, ...(role ? { role } : {}) };
      });
    } catch (error) {
      // A server can implement LIST-EXTENDED without the SPECIAL-USE return option.
      if (!(error instanceof Error) || !("responseStatus" in error) ||
        (error.responseStatus !== "BAD" && error.responseStatus !== "NO")) throw error;
    }
  }
  return listMailFolders(client, true);
}

function currentUidValidity(client: ImapFlow): bigint {
  if (!client.mailbox) throw new Error("mailbox is not open");
  return client.mailbox.uidValidity;
}

/** Tells whether a message came from a mailing list or a program, so that nobody replies to it. */
export function isAutomaticResponse(headers: Record<string, string[]>, from = ""): boolean {
  const some = (name: string, matches: (value: string) => boolean) => (headers[name] ?? []).some(matches);
  const always = () => true;
  return (
    some("auto-submitted", (value) => !/^(?:no(?![\w-])|$)/i.test(value)) ||
    some("precedence", (value) => /^(?:bulk|junk|list)(?![\w-])/i.test(value)) ||
    some("list-id", always) ||
    some("return-path", (value) => /^< ?>/.test(value)) ||
    some("x-autoreply", always) ||
    some("x-autorespond", always) ||
    /(^|[<\s])(mailer-daemon|postmaster)@/i.test(from)
  );
}

function assertUidValidity(client: ImapFlow, reference: MessageReferencePayload): void {
  if (currentUidValidity(client).toString() !== reference.uidValidity) {
    throw new ReadableRefusal("message reference expired because the mailbox identity changed. Search again.");
  }
}

/** Checks the size before the download, and again after it in case the server reported it wrongly. */
async function fetchSource(client: ImapFlow, reference: MessageReferencePayload): Promise<{ source: Buffer; arrivedAt?: string }> {
  assertUidValidity(client, reference);
  // The client also answers without a message when the connection ends. That says nothing about the message.
  const notFound = () => {
    assertConnected(client);
    return new ReadableRefusal("message was not found. It may have been moved or deleted. Search again.");
  };
  const envelope = await client.fetchOne(reference.uid, FACTS, { uid: true });
  if (!envelope) throw notFound();
  const { size, ...facts } = messageFacts(envelope);
  if (size > MAX_MESSAGE_BYTES) throw new UnreadableMessageError("too_large");
  const message = await client.fetchOne(reference.uid, { source: SOURCE_LIMIT }, { uid: true });
  if (!message || !message.source) throw notFound();
  if (message.source.length > MAX_MESSAGE_BYTES) throw new UnreadableMessageError("too_large");
  return { source: message.source, ...facts };
}

/** Splits matches into downloads that are small enough to check the time limit between them. */
function* searchBatches(items: Array<{ uid: number; size: number }>): Generator<number[]> {
  let batch: number[] = [];
  let bytes = 0;
  for (const item of items) {
    if (batch.length > 0 && (bytes + item.size > SEARCH_BATCH_BYTES || batch.length >= SEARCH_BATCH_MESSAGES)) {
      yield batch;
      batch = [];
      bytes = 0;
    }
    batch.push(item.uid);
    bytes += item.size;
  }
  if (batch.length > 0) yield batch;
}

/** The client ends a fetch quietly when the connection closes, so an incomplete reply needs this check. */
function assertConnected(client: ImapFlow): void {
  if (!client.usable) throw new Error("mail server connection ended");
}

/** What the server knows about a message before it is downloaded. */
interface MessageFacts {
  size: number;
  arrivedAt?: string;
}

function messageFacts(item: { size?: number | undefined; internalDate?: Date | string | undefined }): MessageFacts {
  const arrived = item.internalDate === undefined ? undefined : new Date(item.internalDate);
  return {
    size: item.size ?? 0,
    ...(arrived && Number.isFinite(arrived.getTime()) ? { arrivedAt: arrived.toISOString() } : {}),
  };
}

const FACTS = { size: true, internalDate: true };

async function fetchFacts(client: ImapFlow, uids: number[]): Promise<Map<number, MessageFacts>> {
  const facts = new Map<number, MessageFacts>();
  try {
    for await (const item of client.fetch(uids, FACTS, { uid: true })) facts.set(item.uid, messageFacts(item));
  } catch (error) {
    if (!client.usable) throw error;
    // The server refused the group. Ask for each message alone, so that one refusal affects only that message.
    if (uids.length > 1) {
      for (const uid of uids) for (const [found, fact] of await fetchFacts(client, [uid])) facts.set(found, fact);
    }
  }
  assertConnected(client);
  return facts;
}

/**
 * Downloads messages by UID. A message is missing from the result when the server left it out, or when it was larger
 * than reported or the server refused the group. The caller then asks for it alone.
 */
async function fetchBatch(client: ImapFlow, uids: number[]): Promise<Map<number, Buffer>> {
  const maxLength = uids.length > 1 ? SEARCH_BATCH_BYTES + 1 : MAX_MESSAGE_BYTES + 1;
  const sources = new Map<number, Buffer>();
  try {
    for await (const item of client.fetch(uids, { source: { start: 0, maxLength } }, { uid: true })) {
      if (item.source && (uids.length === 1 || item.source.length < maxLength)) sources.set(item.uid, item.source);
    }
  } catch (error) {
    // A refusal leaves the connection open. Losing the connection must fail the search.
    if (!client.usable) throw error;
  }
  assertConnected(client);
  return sources;
}

/** Time left for an operation that has a limit. */
interface Session {
  remainingMs(): number;
}

export class ImapSmtpProvider implements MailboxProvider {
  readonly #connections: MailboxConnectionSource;
  readonly #parser: MessageParser;
  readonly #searchTimeoutMs: number;
  readonly grant: MailboxGrantDescriptor;

  constructor(options: ImapSmtpProviderOptions) {
    this.grant = options.grant;
    this.#connections = options.connections;
    this.#parser = options.parser ?? sharedMessageParser;
    this.#searchTimeoutMs = options.searchTimeoutMs ?? SEARCH_TIMEOUT_MS;
  }

  async listFolders({ selectableOnly = false } = {}): Promise<MailFolder[]> {
    return this.#withImap((client) => selectableOnly && this.grant.provider !== "imap-smtp"
      ? listSelectableRoles(client)
      : listMailFolders(client, selectableOnly));
  }

  async #findOperationFolder(client: ImapFlow, role: "drafts" | "trash", fallback: string): Promise<string> {
    if (this.grant.provider !== "imap-smtp") {
      const preferred = findFolder(await listSelectableRoles(client), role);
      if (preferred) return preferred;
    }
    return findFolder(await listMailFolders(client, false), role) ?? fallback;
  }

  validateFolderCreate(folder: string): void {
    if (!folderCreateProviders.has(this.grant.provider)) throw new FolderCreateRefusal("unsupportedProvider");
    const segments = folder.split("/");
    // isFolderSegment allows ASCII only, so asciiFold(folder) === "inbox" matches folder.toUpperCase() === "INBOX".
    if (!segments.every(isFolderSegment)) throw new FolderCreateRefusal("invalidPath");
  }

  async ensureFolder(folder: string): Promise<string> {
    this.validateFolderCreate(folder);
    return this.#withImap(async (client) => {
      // folderCreateNamespace pins prefix="" and delimiter="/" with no other-user or shared namespaces.
      const { utf8 } = await folderCreateNamespace(client);
      const path = asciiFold(folder) === "inbox" ? "INBOX" : folder;
      const foldedPath = asciiFold(path);

      const listed = await selectableMailboxNames(client, path, utf8);
      if (listed.includes(path)) return path;
      try {
        await client.mailboxCreate(path);
      } catch {
        // Confirm success or recover from a racing CREATE using LIST.
      }
      let afterCreate: string[];
      try {
        afterCreate = await selectableMailboxNames(client, path, utf8);
      } catch {
        throw new FolderCreateRefusal("creationUnconfirmed");
      }
      const confirmedPath = afterCreate.find((name) => name === path);
      if (confirmedPath !== undefined) return confirmedPath;
      if (afterCreate.some((name) => asciiFold(name) === foldedPath)) {
        throw new FolderCreateRefusal("unconfirmedPath");
      }
      throw new FolderCreateRefusal("creationUnconfirmed");
    });
  }

  /**
   * Works from the newest match back, and returns matches oldest first. Every match is either returned or listed as
   * skipped with a reason, so none disappears quietly.
   */
  async search(input: SearchMailInput): Promise<Array<MailMessageSummary | SkippedMessage>> {
    return this.#download(this.#searchTimeoutMs, async (client, session) => {
      const lock = await client.getMailboxLock(input.folder, { readOnly: true });
      try {
        const uids = await client.search(searchCriteria(input.query, input.arrivedSince), { uid: true });
        // The client answers false when the search failed.
        if (!uids) throw new Error("mailbox search failed");
        if (uids.length === 0) return [];
        const uidValidity = currentUidValidity(client);
        const results = new Map<number, MailMessageSummary | SkippedMessage>();
        const facts = new Map<number, MessageFacts>();
        const skip = (uid: number, skipped: SkippedMessage["skipped"]) => {
          const arrivedAt = facts.get(uid)?.arrivedAt;
          results.set(uid, {
            messageRef: messageReference(input.folder, uidValidity, uid),
            folder: input.folder,
            skipped,
            ...(arrivedAt === undefined ? {} : { arrivedAt }),
          });
        };

        const ignored = new Set<number>();
        let candidateUids: number[];
        let selected: number[];
        if (input.arrivedSince) {
          if (uids.length > MAX_RECENT_FACTS) {
            input.onLimited?.();
            return [];
          }
          candidateUids = uids.toReversed();
          selected = [];
        } else {
          if (uids.length > input.limit) input.onLimited?.();
          candidateUids = uids.slice(-input.limit).reverse();
          selected = candidateUids;
        }

        try {
          if (input.arrivedSince) {
            const cutoff = Math.floor(input.arrivedSince.getTime() / 1_000) * 1_000;
            for (let index = 0; index < candidateUids.length; index += FACTS_BATCH_SIZE) {
              if (session.remainingMs() <= 0) throw new Error("mailbox search took too long");
              const batch = candidateUids.slice(index, index + FACTS_BATCH_SIZE);
              for (const [uid, fact] of await fetchFacts(client, batch)) facts.set(uid, fact);
              for (const uid of batch) {
                const arrived = facts.get(uid)?.arrivedAt;
                const arrivedMs = arrived === undefined ? Number.NaN : Date.parse(arrived);
                if (Number.isFinite(arrivedMs) && arrivedMs < cutoff) {
                  ignored.add(uid);
                  continue;
                }
                selected.push(uid);
                if (selected.length > input.limit) {
                  input.onLimited?.();
                  return [];
                }
              }
            }
          } else {
            for (const [uid, fact] of await fetchFacts(client, selected)) facts.set(uid, fact);
          }

          const readable = selected.flatMap((uid) => {
            const size = facts.get(uid)?.size;
            if (size !== undefined && size <= MAX_MESSAGE_BYTES) return [{ uid, size }];
            skip(uid, size === undefined ? "unavailable" : "too_large");
            return [];
          });
          for (const batch of searchBatches(readable)) {
            const sources = await fetchBatch(client, batch);
            for (const uid of batch) {
              if (session.remainingMs() <= 0) throw new Error("mailbox search took too long");
              const source = sources.get(uid) ?? (await fetchBatch(client, [uid])).get(uid);
              if (!source) {
                skip(uid, "unavailable");
                continue;
              }
              try {
                results.set(uid, await this.#summarize(input.folder, uidValidity, uid, source, facts.get(uid)?.arrivedAt, session.remainingMs()));
              } catch (error) {
                if (!(error instanceof UnreadableMessageError)) throw error;
                skip(uid, error.reason);
              }
            }
          }
        } catch (error) {
          // At the time limit, keep what was read. Any other failure must not look like a complete result.
          if (session.remainingMs() > 0) throw error;
          const unchecked = input.arrivedSince
            ? candidateUids.filter((uid) => !ignored.has(uid) && !results.has(uid)).slice(0, input.limit)
            : selected.filter((uid) => !results.has(uid));
          for (const uid of unchecked) skip(uid, "time_limit");
        }
        return candidateUids.toReversed().flatMap((uid) => results.get(uid) ?? []);
      } finally {
        lock.release();
      }
    });
  }

  async #summarize(
    folder: string,
    uidValidity: bigint,
    uid: number,
    source: Buffer,
    arrivedAt: string | undefined,
    maxTimeMs: number,
  ): Promise<MailMessageSummary> {
    if (source.length > MAX_MESSAGE_BYTES) throw new UnreadableMessageError("too_large");
    const parsed = await this.#parser.parse(source, { maxTimeMs, summary: true });
    return {
      messageRef: messageReference(folder, uidValidity, uid),
      folder,
      subject: parsed.subject,
      from: parsed.from,
      sender: describeSender(parsed.fromLine, parsed.sender, parsed.from),
      ...(arrivedAt === undefined ? {} : { arrivedAt }),
      to: parsed.to === undefined ? [] : [parsed.to],
      receivedAt: parsed.receivedAt,
      snippet: parsed.text,
      ...(parsed.truncated ? { truncated: true } : {}),
    };
  }

  async read(input: ReadMailInput): Promise<MailMessageDetail> {
    return this.#download(READ_TIMEOUT_MS, async (client, session) => {
      const reference = parseMessageReference(input.messageRef, input.folder);
      const lock = await client.getMailboxLock(input.folder, { readOnly: true });
      try {
        const { source, arrivedAt } = await fetchSource(client, reference);
        const parsed = await this.#parser.parse(source, { maxTimeMs: session.remainingMs() });
        return {
          messageRef: input.messageRef,
          folder: input.folder,
          subject: parsed.subject,
          from: parsed.from,
          sender: describeSender(parsed.fromLine, parsed.sender, parsed.from),
          ...(arrivedAt === undefined ? {} : { arrivedAt }),
          to: parsed.to === undefined ? [] : [parsed.to],
          ...(parsed.cc === undefined ? {} : { cc: [parsed.cc] }),
          receivedAt: parsed.receivedAt,
          text: parsed.text,
          ...(parsed.truncated ? { truncated: true } : {}),
          ...(parsed.html === undefined ? {} : { html: parsed.html }),
          ...(parsed.htmlTruncated ? { htmlTruncated: true } : {}),
          ...(parsed.messageId === undefined ? {} : { messageId: parsed.messageId }),
          ...(parsed.inReplyTo === undefined ? {} : { inReplyTo: parsed.inReplyTo }),
          ...(parsed.references === undefined ? {} : { references: parsed.references }),
          attachments: parsed.attachments.map((attachment, index) => ({
            attachmentRef: attachmentReference(input.messageRef, index),
            filename: attachment.filename ?? `attachment-${index + 1}.bin`,
            contentType: attachment.contentType,
            size: attachment.size,
          })),
          autoSubmitted: isAutomaticResponse(parsed.headers, parsed.from),
        };
      } finally {
        lock.release();
      }
    });
  }

  async send(input: SendMailInput): Promise<SendMailResult> {
    const connection = await this.#connections.getConnection(this.grant.grantId);
    const transport = createSmtpTransport(connection);
    try {
      return await sendOnce(transport, {
        from: formatFrom(connection),
        to: input.to,
        cc: input.cc,
        bcc: input.bcc,
        subject: input.subject,
        text: input.text,
      });
    } finally {
      transport.close();
    }
  }

  async reply(input: ReplyMailInput): Promise<SendMailResult> {
    const connection = await this.#connections.getConnection(this.grant.grantId);
    const transport = createSmtpTransport(connection);
    try {
      const subject = /^re:/i.test(input.subject) ? input.subject : `Re: ${input.subject}`;
      return await sendOnce(transport, {
        from: formatFrom(connection),
        to: input.to,
        cc: input.cc,
        bcc: input.bcc,
        subject,
        text: input.text,
        inReplyTo: input.inReplyTo,
        references: input.references,
      });
    } finally {
      transport.close();
    }
  }

  validateFolderRename(fromFolder: string, toFolder: string): void {
    if (!folderCreateProviders.has(this.grant.provider)) {
      throw new ReadableRefusal("Renaming folders is not supported for mailboxes connected with a password.");
    }
    this.validateFolderCreate(fromFolder);
    this.validateFolderCreate(toFolder);
    if (asciiFold(fromFolder) === "inbox" || asciiFold(toFolder) === "inbox") {
      throw new ReadableRefusal("System folders cannot be renamed.");
    }
  }

  async renameFolder(input: RenameFolderInput): Promise<RenameFolderResult> {
    this.validateFolderRename(input.fromFolder, input.toFolder);
    if (input.fromFolder === input.toFolder) {
      return { fromFolder: input.fromFolder, toFolder: input.toFolder };
    }
    return this.#withImap(async (client) => {
      await folderCreateNamespace(client);
      const [listedFolders, specialUseFolders] = await Promise.all([
        listMailFolders(client, false),
        listSelectableRoles(client),
      ]);
      const roleByPath = new Map<string, MailFolder["role"]>();
      for (const folder of [...listedFolders, ...specialUseFolders]) {
        if (folder.role) roleByPath.set(asciiFold(folder.path), folder.role);
      }
      const existing = listedFolders.find((folder) => folder.path === input.fromFolder);
      if (!existing) throw new ReadableRefusal("Folder was not found. Use the exact path from folders.list.");
      const foldedFrom = asciiFold(input.fromFolder);
      if (existing.role || roleByPath.has(foldedFrom)) throw new ReadableRefusal("System folders cannot be renamed.");
      if ([...roleByPath.keys()].some((rolePath) => rolePath.startsWith(`${foldedFrom}/`))) {
        throw new ReadableRefusal("Folders containing system folders cannot be renamed.");
      }
      if (listedFolders.some((folder) => asciiFold(folder.path) === asciiFold(input.toFolder))) {
        throw new ReadableRefusal("Destination folder already exists.");
      }
      await client.mailboxRename(input.fromFolder, input.toFolder);
      return { fromFolder: input.fromFolder, toFolder: input.toFolder };
    });
  }

  async updateFlags(input: UpdateFlagsInput): Promise<UpdateFlagsResult> {
    for (const flag of [...input.addFlags, ...input.removeFlags]) {
      if (!ALLOWED_MESSAGE_FLAGS.has(flag)) {
        throw new ReadableRefusal("Only \\Seen, \\Flagged, and \\Answered flags may be edited.");
      }
    }
    const reference = parseMessageReference(input.messageRef, input.folder);
    return this.#withImap(async (client) => {
      const lock = await client.getMailboxLock(input.folder);
      try {
        assertUidValidity(client, reference);
        const existing = await client.fetchOne(reference.uid, { uid: true }, { uid: true });
        if (!existing) {
          assertConnected(client);
          throw new ReadableRefusal("message was not found. It may have been moved or deleted. Search again.");
        }
        if (input.addFlags.length > 0) {
          await client.messageFlagsAdd(reference.uid, [...input.addFlags], { uid: true });
        }
        if (input.removeFlags.length > 0) {
          await client.messageFlagsRemove(reference.uid, [...input.removeFlags], { uid: true });
        }
        return {
          folder: input.folder,
          messageRef: input.messageRef,
          addFlags: [...input.addFlags],
          removeFlags: [...input.removeFlags],
        };
      } finally {
        lock.release();
      }
    });
  }

  async createDraft(input: SendMailInput): Promise<DraftMailResult> {
    const connection = await this.#connections.getConnection(this.grant.grantId);
    const raw = await composeRaw(connection, input);
    return this.#withImap(async (client) => {
      const folder = await this.#findOperationFolder(client, "drafts", "Drafts");
      const result = await client.append(folder, raw, ["\\Draft", "\\Seen"], new Date());
      if (!result) throw new Error("draft could not be stored");
      return {
        folder,
        draftRef:
          result.uid && result.uidValidity
            ? messageReference(folder, result.uidValidity, result.uid)
            : encodeReference(MESSAGE_REF_PREFIX, { version: 1, folder, uidValidity: "unknown", uid: 1 }),
      };
    });
  }

  async updateDraft(input: UpdateDraftInput): Promise<DraftMailResult> {
    const connection = await this.#connections.getConnection(this.grant.grantId);
    const raw = await composeRaw(connection, input);
    return this.#withImap(async (client) => {
      const draftsFolder = await this.#findOperationFolder(client, "drafts", "Drafts");
      if (input.folder && input.folder !== draftsFolder) {
        throw new ReadableRefusal("Only messages in the Drafts folder can be updated as drafts.");
      }
      const reference = parseMessageReference(input.messageRef, draftsFolder);
      const lock = await client.getMailboxLock(draftsFolder);
      try {
        assertUidValidity(client, reference);
        const existing = await client.fetchOne(reference.uid, { uid: true, flags: true }, { uid: true });
        if (!existing) {
          assertConnected(client);
          throw new ReadableRefusal("draft was not found. Search Drafts again.");
        }
        if (!existing.flags?.has("\\Draft")) {
          throw new ReadableRefusal("Only draft messages can be updated.");
        }
        // Append the replacement before deleting the previous UID so a server failure never loses the draft.
        const appended = await client.append(draftsFolder, raw, ["\\Draft", "\\Seen"], new Date());
        if (!appended) throw new Error("updated draft could not be stored");
        const deleted = await client.messageDelete(reference.uid, { uid: true });
        if (!deleted) throw new Error("previous draft could not be deleted");
        return {
          folder: draftsFolder,
          draftRef:
            appended.uid && appended.uidValidity
              ? messageReference(draftsFolder, appended.uidValidity, appended.uid)
              : encodeReference(MESSAGE_REF_PREFIX, { version: 1, folder: draftsFolder, uidValidity: "unknown", uid: 1 }),
        };
      } finally {
        lock.release();
      }
    });
  }

  async permanentDelete(input: ReadMailInput): Promise<DeleteMailResult> {
    const reference = parseMessageReference(input.messageRef, input.folder);
    return this.#withImap(async (client) => {
      const lock = await client.getMailboxLock(input.folder);
      try {
        assertUidValidity(client, reference);
        const existing = await client.fetchOne(reference.uid, { uid: true }, { uid: true });
        if (!existing) {
          assertConnected(client);
          throw new ReadableRefusal("message was not found. It may have been moved or deleted. Search again.");
        }
        const deleted = await client.messageDelete(reference.uid, { uid: true });
        if (!deleted) throw new Error("message could not be permanently deleted");
        return { folder: input.folder, messageRef: input.messageRef, deleted: true };
      } finally {
        lock.release();
      }
    });
  }

  async move(input: MoveMailInput): Promise<MoveMailResult> {
    return this.#withImap(async (client) => {
      const reference = parseMessageReference(input.messageRef, input.fromFolder);
      const lock = await client.getMailboxLock(input.fromFolder);
      try {
        assertUidValidity(client, reference);
        const result = await client.messageMove(reference.uid, input.toFolder, { uid: true });
        if (!result) throw new Error("message could not be moved");
        const destinationUid = result.uidMap?.get(reference.uid);
        return {
          folder: input.toFolder,
          messageRef:
            destinationUid && result.uidValidity
              ? messageReference(input.toFolder, result.uidValidity, destinationUid)
              : input.messageRef,
        };
      } finally {
        lock.release();
      }
    });
  }

  async trash(input: ReadMailInput): Promise<MoveMailResult> {
    const connection = await this.#connections.getConnection(this.grant.grantId);
    const client = createImapClient(connection);
    await client.connect();
    try {
      const trashFolder = await this.#findOperationFolder(client, "trash", "Trash");
      const reference = parseMessageReference(input.messageRef, input.folder);
      const lock = await client.getMailboxLock(input.folder);
      try {
        assertUidValidity(client, reference);
        const result = await client.messageMove(reference.uid, trashFolder, { uid: true });
        if (!result) throw new Error("message could not be moved to trash");
        const destinationUid = result.uidMap?.get(reference.uid);
        return {
          folder: trashFolder,
          messageRef:
            destinationUid && result.uidValidity
              ? messageReference(trashFolder, result.uidValidity, destinationUid)
              : input.messageRef,
        };
      } finally {
        lock.release();
      }
    } finally {
      await endConnection(client);
    }
  }

  async downloadAttachment(input: DownloadAttachmentInput): Promise<DownloadAttachmentResult> {
    const reference = parseAttachmentReference(input.attachmentRef, input.messageRef);
    return this.#download(READ_TIMEOUT_MS, async (client, session) => {
      const messageReferencePayload = parseMessageReference(input.messageRef, input.folder);
      const lock = await client.getMailboxLock(input.folder, { readOnly: true });
      try {
        const { source } = await fetchSource(client, messageReferencePayload);
        const parsed = await this.#parser.parse(source, {
          attachmentIndex: reference.index,
          maxTimeMs: session.remainingMs(),
        });
        const attachment = parsed.attachments[reference.index];
        if (!attachment?.content) throw new Error("attachment was not found");
        const { buffer, byteOffset, byteLength } = attachment.content;
        return {
          filename: attachment.filename ?? `attachment-${reference.index + 1}.bin`,
          contentType: attachment.contentType,
          content: Buffer.from(buffer, byteOffset, byteLength),
        };
      } finally {
        lock.release();
      }
    });
  }

  /** Runs an operation that downloads messages, with a limit on its total time and on how many run at once. */
  #download<T>(timeoutMs: number, operation: (client: ImapFlow, session: Session) => Promise<T>): Promise<T> {
    const deadline = performance.now() + timeoutMs;
    const session = { remainingMs: () => deadline - performance.now() };
    return downloads.run(timeoutMs, () => this.#withImap((client) => operation(client, session), session));
  }

  async #withImap<T>(operation: (client: ImapFlow) => Promise<T>, session?: Session): Promise<T> {
    let client: ImapFlow | undefined;
    let closing: NodeJS.Timeout | undefined;
    let giveUp: NodeJS.Timeout | undefined;
    const expired = new Promise<never>((_resolve, reject) => {
      if (!session) return;
      const remaining = Math.max(0, session.remainingMs());
      // Closing the connection makes a waiting call fail, which lets a search return what it has. A call that still
      // does not end is abandoned shortly after.
      closing = setTimeout(() => client?.close(), remaining + 5);
      giveUp = setTimeout(() => reject(new Error("mail server took too long")), remaining + 1_000);
    });
    const work = (async () => {
      const connection = await this.#connections.getConnection(this.grant.grantId);
      // The caller has already been told that this took too long.
      if (session && session.remainingMs() <= 0) throw new Error("mail server took too long");
      client = createImapClient(connection);
      await client.connect();
      return operation(client);
    })();
    try {
      return await Promise.race([work, expired]);
    } finally {
      clearTimeout(closing);
      clearTimeout(giveUp);
      work.catch(() => undefined);
      if (client) await endConnection(client);
    }
  }
}

/** Signs out, but does not wait long for a server that does not answer. */
async function endConnection(client: ImapFlow): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, LOGOUT_TIMEOUT_MS);
  });
  await Promise.race([client.logout().catch(() => undefined), timeout]);
  clearTimeout(timer);
  client.close();
}
