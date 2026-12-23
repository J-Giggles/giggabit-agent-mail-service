import { ImapFlow, type ListResponse, type SearchObject } from "imapflow";
import { createTransport } from "nodemailer";

import { Limiter } from "./limiter.js";
import { sharedMessageParser, UnreadableMessageError, type MessageParser } from "./message-parser.js";
import { SendOutcomeUnknownError } from "./provider.js";
import { describeSender } from "./recipients.js";
import type {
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
  ReplyMailInput,
  SearchMailInput,
  SendMailInput,
  SendMailResult,
  SkippedMessage,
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
    parsed.uid <= 0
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
    parsed.index < 0
  ) {
    throw new Error("attachment reference is invalid for this message");
  }
  return parsed as AttachmentReferencePayload;
}

function folderRole(folder: ListResponse): MailFolder["role"] {
  switch (folder.specialUse) {
    case "\\Archive":
    case "\\All":
      return "archive";
    case "\\Drafts":
      return "drafts";
    case "\\Inbox":
      return "inbox";
    case "\\Junk":
      return "spam";
    case "\\Sent":
      return "sent";
    case "\\Trash":
      return "trash";
    default:
      return folder.path.toUpperCase() === "INBOX" ? "inbox" : undefined;
  }
}

function searchCriteria(query: string): SearchObject {
  const trimmed = query.trim();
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
}

function isLoopbackHost(host: string): boolean {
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
    : { user: connection.username, pass: connection.password ?? "" };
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

async function composeRaw(connection: MailboxConnection, input: SendMailInput, headers: Record<string, string> = {}): Promise<Buffer> {
  const transport = createTransport({ streamTransport: true, buffer: true, newline: "unix" });
  const result = await transport.sendMail({
    from: connection.mailboxAddress,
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

async function findFolder(client: ImapFlow, role: MailFolder["role"], fallback: string): Promise<string> {
  const folders = await client.list();
  return folders.find((folder) => folderRole(folder) === role)?.path ?? fallback;
}

function currentUidValidity(client: ImapFlow): bigint {
  if (!client.mailbox) throw new Error("mailbox is not open");
  return client.mailbox.uidValidity;
}

export interface AutomaticResponseHeaders {
  autoSubmitted?: unknown;
  precedence?: unknown;
  listId?: unknown;
  returnPath?: unknown;
  xAutoReply?: unknown;
  xAutoRespond?: unknown;
  from?: string;
}

export function isAutomaticResponse(headers: AutomaticResponseHeaders): boolean {
  const autoSubmitted = typeof headers.autoSubmitted === "string" ? headers.autoSubmitted.trim() : "";
  const precedence = typeof headers.precedence === "string" ? headers.precedence.trim() : "";
  const returnPath = typeof headers.returnPath === "string" ? headers.returnPath.replaceAll(" ", "") : "";
  return (
    (Boolean(autoSubmitted) && autoSubmitted.toLowerCase() !== "no") ||
    /^(bulk|junk|list)$/i.test(precedence) ||
    headers.listId !== undefined ||
    headers.xAutoReply !== undefined ||
    headers.xAutoRespond !== undefined ||
    returnPath === "<>" ||
    /(^|[<\s])(mailer-daemon|postmaster)@/i.test(headers.from ?? "")
  );
}

/** Checks the size before the download, and again after it in case the server reported it wrongly. */
async function fetchSource(client: ImapFlow, reference: MessageReferencePayload): Promise<{ source: Buffer; arrivedAt?: string }> {
  if (currentUidValidity(client).toString() !== reference.uidValidity) {
    throw new Error("message reference expired because the mailbox identity changed");
  }
  const envelope = await client.fetchOne(reference.uid, FACTS, { uid: true });
  if (!envelope) throw new Error("message was not found");
  const { size, ...facts } = messageFacts(envelope);
  if (size > MAX_MESSAGE_BYTES) throw new UnreadableMessageError("too_large");
  const message = await client.fetchOne(reference.uid, { source: SOURCE_LIMIT }, { uid: true });
  if (!message || !message.source) throw new Error("message was not found");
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

  async listFolders(): Promise<MailFolder[]> {
    return this.#withImap(async (client) =>
      (await client.list()).map((folder) => {
        const role = folderRole(folder);
        return { path: folder.path, name: folder.name, ...(role ? { role } : {}) };
      }),
    );
  }

  async ensureFolder(folder: string): Promise<void> {
    if (!folder.trim()) throw new Error("mail folder name is required");
    await this.#withImap(async (client) => {
      if ((await client.list()).some((item) => item.path === folder)) return;
      await client.mailboxCreate(folder);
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
        const uids = await client.search(searchCriteria(input.query), { uid: true });
        // The client answers false when the search failed.
        if (!uids) throw new Error("mailbox search failed");
        if (uids.length === 0) return [];
        const selected = uids.slice(-input.limit).reverse();
        const uidValidity = currentUidValidity(client);
        const results = new Map<number, MailMessageSummary | SkippedMessage>();
        const skip = (uid: number, skipped: SkippedMessage["skipped"]) =>
          results.set(uid, { messageRef: messageReference(input.folder, uidValidity, uid), folder: input.folder, skipped });

        try {
          const facts = await fetchFacts(client, selected);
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
          for (const uid of selected) if (!results.has(uid)) skip(uid, "time_limit");
        }
        return selected.toReversed().flatMap((uid) => results.get(uid) ?? []);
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
      sender: describeSender(parsed.fromLine, parsed.sender),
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
          sender: describeSender(parsed.fromLine, parsed.sender),
          ...(arrivedAt === undefined ? {} : { arrivedAt }),
          to: parsed.to === undefined ? [] : [parsed.to],
          ...(parsed.cc === undefined ? {} : { cc: [parsed.cc] }),
          receivedAt: parsed.receivedAt,
          text: parsed.text,
          ...(parsed.truncated ? { truncated: true } : {}),
          ...(parsed.html === undefined ? {} : { html: parsed.html }),
          ...(parsed.messageId === undefined ? {} : { messageId: parsed.messageId }),
          ...(parsed.inReplyTo === undefined ? {} : { inReplyTo: parsed.inReplyTo }),
          ...(parsed.references === undefined ? {} : { references: parsed.references }),
          attachments: parsed.attachments.map((attachment, index) => ({
            attachmentRef: attachmentReference(input.messageRef, index),
            filename: attachment.filename ?? `attachment-${index + 1}.bin`,
            contentType: attachment.contentType,
            size: attachment.size,
          })),
          autoSubmitted: isAutomaticResponse({
            autoSubmitted: parsed.headers["auto-submitted"],
            precedence: parsed.headers.precedence,
            listId: parsed.headers["list-id"],
            returnPath: parsed.headers["return-path"],
            xAutoReply: parsed.headers["x-autoreply"],
            xAutoRespond: parsed.headers["x-autorespond"],
            from: parsed.from,
          }),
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
        from: connection.mailboxAddress,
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
        from: connection.mailboxAddress,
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

  async createDraft(input: SendMailInput): Promise<DraftMailResult> {
    const connection = await this.#connections.getConnection(this.grant.grantId);
    const raw = await composeRaw(connection, input);
    return this.#withImap(async (client) => {
      const folder = await findFolder(client, "drafts", "Drafts");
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

  async move(input: MoveMailInput): Promise<MoveMailResult> {
    return this.#withImap(async (client) => {
      const reference = parseMessageReference(input.messageRef, input.fromFolder);
      const lock = await client.getMailboxLock(input.fromFolder);
      try {
        if (currentUidValidity(client).toString() !== reference.uidValidity) {
          throw new Error("message reference expired because the mailbox identity changed");
        }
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
      const trashFolder = await findFolder(client, "trash", "Trash");
      const reference = parseMessageReference(input.messageRef, input.folder);
      const lock = await client.getMailboxLock(input.folder);
      try {
        if (currentUidValidity(client).toString() !== reference.uidValidity) {
          throw new Error("message reference expired because the mailbox identity changed");
        }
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
