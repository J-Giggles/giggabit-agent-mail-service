import type { SenderInfo } from "./recipients.js";

const folderCreateRefusals = {
  unsupportedProvider: "Creating folders is not supported for mailboxes connected with a password.",
  unsupportedNamespace: "Unsupported IMAP personal namespace.",
  namespaceUnavailable: "The server did not answer which namespace it has. Try again.",
  invalidPath: "Use slash only as a folder separator and supply valid namespace-relative segments.",
  unconfirmedPath: "A selectable mailbox has a different spelling. Use the exact path from folders.list.",
  creationUnconfirmed: "The server did not confirm folder creation. Check folders.list before retrying.",
  rateLimited: "The folder creation rate limit reached its maximum of 10 per minute for this mailbox. Wait a minute, then try again.",
};

/** A refusal with a fixed text that holds nothing private, so agents may read it. All other errors stay hidden from them. */
export class ReadableRefusal extends Error {}

export class FolderCreateRefusal extends ReadableRefusal {
  constructor(readonly reason: keyof typeof folderCreateRefusals) {
    super(folderCreateRefusals[reason]);
  }
}

export interface MailboxGrantDescriptor {
  grantId: string;
  label: string;
  provider: string;
  outboundLimits?: {
    perMinute?: number;
    perHour?: number;
    perDay?: number;
    maxRecipients?: number;
  };
}

export interface MailFolder {
  path: string;
  name: string;
  role?: "archive" | "drafts" | "inbox" | "sent" | "spam" | "trash";
}

export function findFolder(folders: readonly MailFolder[], role: NonNullable<MailFolder["role"]>): string | undefined {
  return folders.find((folder) => folder.role === role)?.path;
}

export interface MailMessageSummary {
  messageRef: string;
  folder: string;
  subject: string;
  from: string;
  to: string[];
  receivedAt: string;
  snippet: string;
  /** The parsed sender. `from` is only for display, because it can be misleading. */
  sender?: SenderInfo;
  /** When the mail server received the message. The sender chooses `receivedAt`, but not this. */
  arrivedAt?: string;
  /** An address list was cut, so a comparison with it proves nothing. */
  truncated?: boolean;
}

/** A search match that was left out of the results. */
export interface SkippedMessage {
  messageRef: string;
  folder: string;
  /** "unavailable" means that the server did not return the message, for example because it was just deleted. */
  skipped: "busy" | "time_limit" | "too_large" | "unavailable" | "unparseable";
  /** When the mail server received the message, when known before skipping. */
  arrivedAt?: string;
}

export interface MailAttachmentSummary {
  attachmentRef?: string;
  filename: string;
  contentType: string;
  size: number;
}

export interface MailMessageDetail extends Omit<MailMessageSummary, "snippet"> {
  text: string;
  html?: string;
  cc?: string[];
  messageId?: string;
  inReplyTo?: string;
  references?: string[];
  attachments: MailAttachmentSummary[];
  autoSubmitted?: boolean;
  /** Text, an address list, or the attachment list was cut to what the gateway returns. */
  truncated?: boolean;
  /** The HTML was cut. Agents never get it, but the magic-link check reads it. */
  htmlTruncated?: boolean;
}

export interface SearchMailInput {
  folder: string;
  query: string;
  limit: number;
  /** Lower bound on mail-server arrival time (whole-second precision). Older messages may be omitted. */
  arrivedSince?: Date;
  /** Called when more matching messages existed than `limit` allowed the provider to return. */
  onLimited?: () => void;
}

export interface ReadMailInput {
  folder: string;
  messageRef: string;
}

export interface SendMailInput {
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  text: string;
}

export interface SendMailResult {
  messageId: string;
}

/** The connection failed when the mail server may already have accepted the message. Sending again could duplicate it. */
export class SendOutcomeUnknownError extends Error {
  constructor(options?: ErrorOptions) {
    super("the mail server may have accepted the message", options);
  }
}

export interface ReplyMailInput extends SendMailInput {
  folder: string;
  messageRef: string;
  inReplyTo?: string;
  references: string[];
}

export interface DraftMailResult {
  draftRef: string;
  folder: string;
}

export interface MoveMailInput {
  messageRef: string;
  fromFolder: string;
  toFolder: string;
}

export interface MoveMailResult {
  messageRef: string;
  folder: string;
}

export interface DownloadAttachmentInput {
  folder: string;
  messageRef: string;
  attachmentRef: string;
}

export interface DownloadAttachmentResult {
  filename: string;
  contentType: string;
  content: Buffer;
}

export type AllowedMessageFlag = "\\Seen" | "\\Flagged" | "\\Answered";
export const ALLOWED_MESSAGE_FLAGS: ReadonlySet<string> = new Set<AllowedMessageFlag>(["\\Seen", "\\Flagged", "\\Answered"]);

export interface UpdateFlagsInput {
  folder: string;
  messageRef: string;
  addFlags: AllowedMessageFlag[];
  removeFlags: AllowedMessageFlag[];
}

export interface UpdateFlagsResult {
  folder: string;
  messageRef: string;
  addFlags: AllowedMessageFlag[];
  removeFlags: AllowedMessageFlag[];
}

export interface UpdateDraftInput extends SendMailInput {
  folder: string;
  messageRef: string;
}

export interface RenameFolderInput {
  fromFolder: string;
  toFolder: string;
}

export interface RenameFolderResult {
  fromFolder: string;
  toFolder: string;
}

export interface DeleteMailResult {
  folder: string;
  messageRef: string;
  deleted: true;
}

export interface MailboxProvider {
  grant: MailboxGrantDescriptor;
  listFolders(options?: { selectableOnly?: boolean }): Promise<MailFolder[]>;
  /** Validates the folder path and provider support before consuming a rate-limit slot. */
  validateFolderCreate?(folder: string): void;
  /** Validates folder rename arguments and provider support before consuming a rate-limit slot. */
  validateFolderRename?(fromFolder: string, toFolder: string): void;
  ensureFolder?(folder: string): Promise<string>;
  renameFolder?(input: RenameFolderInput): Promise<RenameFolderResult>;
  search(input: SearchMailInput): Promise<Array<MailMessageSummary | SkippedMessage>>;
  read(input: ReadMailInput): Promise<MailMessageDetail>;
  updateFlags?(input: UpdateFlagsInput): Promise<UpdateFlagsResult>;
  send?(input: SendMailInput): Promise<SendMailResult>;
  reply?(input: ReplyMailInput): Promise<SendMailResult>;
  createDraft?(input: SendMailInput): Promise<DraftMailResult>;
  updateDraft?(input: UpdateDraftInput): Promise<DraftMailResult>;
  move?(input: MoveMailInput): Promise<MoveMailResult>;
  trash?(input: ReadMailInput): Promise<MoveMailResult>;
  permanentDelete?(input: ReadMailInput): Promise<DeleteMailResult>;
  downloadAttachment?(input: DownloadAttachmentInput): Promise<DownloadAttachmentResult>;
}
