import type { SenderInfo } from "./recipients.js";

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
  /** Text, HTML, an address list, or the attachment list was cut to what the gateway returns. */
  truncated?: boolean;
}

export interface SearchMailInput {
  folder: string;
  query: string;
  limit: number;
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

export interface MailboxProvider {
  grant: MailboxGrantDescriptor;
  listFolders(): Promise<MailFolder[]>;
  ensureFolder?(folder: string): Promise<void>;
  search(input: SearchMailInput): Promise<Array<MailMessageSummary | SkippedMessage>>;
  read(input: ReadMailInput): Promise<MailMessageDetail>;
  send?(input: SendMailInput): Promise<SendMailResult>;
  reply?(input: ReplyMailInput): Promise<SendMailResult>;
  createDraft?(input: SendMailInput): Promise<DraftMailResult>;
  move?(input: MoveMailInput): Promise<MoveMailResult>;
  trash?(input: ReadMailInput): Promise<MoveMailResult>;
  downloadAttachment?(input: DownloadAttachmentInput): Promise<DownloadAttachmentResult>;
}
