import { randomUUID } from "node:crypto";

import { HostMailGateway } from "./gateway.js";
import type { GatewayAuditEvent } from "./gateway.js";
import type { MailCircuitBreaker } from "./circuit-breaker.js";
import type { AgentPrincipal } from "./identity.js";
import { findFolder, FolderCreateRefusal, type MailMessageDetail, type MailboxProvider } from "./provider.js";

const TEST_FOLDER = "Agent Gateway Test";

export class VerificationTestFolderError extends Error {
  constructor(specialUse?: "Drafts" | "Trash" | FolderCreateRefusal, duplicate = false) {
    super(specialUse instanceof FolderCreateRefusal
      ? `The folder "${TEST_FOLDER}" could not be created. ${specialUse.message}${specialUse.reason !== "unsupportedNamespace" ? "" :
        ` ${duplicate ? "Keep only" : "Create"} one selectable folder with this name in the mailbox, then rerun admin verify.`}`
      : specialUse
      ? `Set up a selectable ${specialUse} folder (named "${specialUse}" or with its IMAP special-use role), then rerun admin verify.`
      : `Create or fix the folder "${TEST_FOLDER}" in this mailbox, then rerun admin verify. It must be selectable.`);
  }
}

export interface ProviderVerificationOptions {
  provider: MailboxProvider;
  testRecipient: string;
  pollAttempts?: number;
  pollIntervalMs?: number;
  circuitBreaker?: MailCircuitBreaker;
  audit?: (event: GatewayAuditEvent) => void | Promise<void>;
}

export interface ProviderVerificationResult {
  tag: string;
  folderCreation: "verified" | "unsupported (unpinned namespace)";
  searched: number;
  read: number;
  drafted: number;
  replied: number;
  moved: number;
  trashed: number;
  providerIdentifiers: string[];
}

function proveOwnership(message: MailMessageDetail, tag: string): void {
  if (!message.subject.includes(tag)) {
    throw new Error("provider verification refused to mutate a message it does not own");
  }
}

export class ProviderVerificationHarness {
  readonly #attempts: number;
  readonly #intervalMs: number;
  readonly #provider: MailboxProvider;
  readonly #testRecipient: string;
  readonly #circuitBreaker: MailCircuitBreaker | undefined;
  readonly #audit: NonNullable<ProviderVerificationOptions["audit"]>;

  constructor(options: ProviderVerificationOptions) {
    this.#provider = options.provider;
    this.#testRecipient = options.testRecipient;
    this.#attempts = options.pollAttempts ?? 30;
    this.#intervalMs = options.pollIntervalMs ?? 250;
    this.#circuitBreaker = options.circuitBreaker;
    this.#audit = options.audit ?? (() => undefined);
  }

  async run(): Promise<ProviderVerificationResult> {
    const gateway = new HostMailGateway({
      providers: [this.#provider],
      audit: this.#audit,
      ...(this.#circuitBreaker ? { circuitBreaker: this.#circuitBreaker } : {}),
    });
    const principal = {
      tokenId: "provider-verification",
      runId: `verify-${randomUUID()}`,
      nodeId: "owner-admin",
      expiresAt: new Date(Date.now() + 60 * 60 * 1_000).toISOString(),
    };
    const grantId = this.#provider.grant.grantId;
    const { testFolder, folderCreation } = await this.#prepareFolders(gateway, principal);
    const tag = `agent-gateway-test-${randomUUID()}`;
    const subject = `Synthetic provider verification ${tag}`;
    const sent = await gateway.callTool(principal, "send", {
      action: "new",
      grant_id: grantId,
      idempotency_key: `${tag}-send`,
      to: [this.#testRecipient],
      subject,
      body: "Synthetic test content.",
    });
    if (sent.success !== true) throw new Error("synthetic provider send was not confirmed");
    const providerIdentifiers = [String(sent.message_id)];
    const original = await this.#waitFor("INBOX", tag, 1);
    const originalDetail = await this.#provider.read({ folder: "INBOX", messageRef: original[0]!.messageRef });
    proveOwnership(originalDetail, tag);

    const draft = await gateway.callTool(principal, "send", {
      action: "draft",
      grant_id: grantId,
      to: [this.#testRecipient],
      subject: `Draft ${tag}`,
      body: "Synthetic draft content.",
    });
    const draftRef = String(draft.draft_ref);
    const draftFolder = String(draft.folder);
    providerIdentifiers.push(draftRef);
    const draftDetail = await this.#provider.read({ folder: draftFolder, messageRef: draftRef });
    proveOwnership(draftDetail, tag);
    const trashedDraft = await gateway.callTool(principal, "messages", {
      action: "trash",
      grant_id: grantId,
      folder: draftFolder,
      message_ref: draftRef,
    });
    providerIdentifiers.push(String(trashedDraft.message_ref));

    const replied = await gateway.callTool(principal, "send", {
      action: "reply",
      grant_id: grantId,
      idempotency_key: `${tag}-reply`,
      folder: originalDetail.folder,
      message_ref: originalDetail.messageRef,
      to: [this.#testRecipient],
      body: "Synthetic reply content.",
    });
    if (replied.success !== true) throw new Error("synthetic provider reply was not confirmed");
    providerIdentifiers.push(String(replied.message_id));
    const inboxMessages = await this.#waitFor("INBOX", tag, 2);
    let moved = 0;
    let trashed = 1;
    let read = 1;
    for (const message of inboxMessages) {
      const detail = await this.#provider.read({ folder: "INBOX", messageRef: message.messageRef });
      read += 1;
      proveOwnership(detail, tag);
      const movedMessage = await gateway.callTool(principal, "messages", {
        action: "move",
        grant_id: grantId,
        folder: "INBOX",
        message_ref: detail.messageRef,
        destination: testFolder,
      });
      providerIdentifiers.push(String(movedMessage.message_ref));
      moved += 1;
    }
    const movedMessages = await this.#waitFor(testFolder, tag, inboxMessages.length);
    for (const message of movedMessages) {
      const detail = await this.#provider.read({ folder: testFolder, messageRef: message.messageRef });
      read += 1;
      proveOwnership(detail, tag);
      const trashedMessage = await gateway.callTool(principal, "messages", {
        action: "trash",
        grant_id: grantId,
        folder: testFolder,
        message_ref: detail.messageRef,
      });
      providerIdentifiers.push(String(trashedMessage.message_ref));
      trashed += 1;
    }
    return {
      tag,
      folderCreation,
      searched: inboxMessages.length + movedMessages.length,
      read,
      drafted: 1,
      replied: 1,
      moved,
      trashed,
      providerIdentifiers,
    };
  }

  async #prepareFolders(gateway: HostMailGateway, principal: AgentPrincipal): Promise<{
    testFolder: string;
    folderCreation: ProviderVerificationResult["folderCreation"];
  }> {
    const folders = await this.#provider.listFolders({ selectableOnly: true });
    if (this.#provider.grant.provider === "imap-smtp") {
      const [folder, duplicate] = folders.filter(({ name }) => name === TEST_FOLDER);
      if (!folder || duplicate) {
        throw new VerificationTestFolderError();
      }
      return { testFolder: folder.path, folderCreation: "unsupported (unpinned namespace)" };
    }

    const selectablePaths = new Set(folders.map((folder) => folder.path));
    let hasDrafts = Boolean(findFolder(folders, "drafts") ?? folders.find((folder) => folder.path === "Drafts"));
    let hasTrash = Boolean(findFolder(folders, "trash") ?? folders.find((folder) => folder.path === "Trash"));
    if (!hasDrafts || !hasTrash) {
      const allFolders = await this.#provider.listFolders();
      const fallbackDrafts = findFolder(allFolders, "drafts");
      const fallbackTrash = findFolder(allFolders, "trash");
      hasDrafts ||= Boolean(fallbackDrafts && selectablePaths.has(fallbackDrafts));
      hasTrash ||= Boolean(fallbackTrash && selectablePaths.has(fallbackTrash));
    }
    if (!hasDrafts) throw new VerificationTestFolderError("Drafts");
    if (!hasTrash) throw new VerificationTestFolderError("Trash");
    try {
      const testFolder = await gateway.callTool(principal, "folders", {
        action: "create", grant_id: this.#provider.grant.grantId, folder: TEST_FOLDER,
      });
      return { testFolder: String(testFolder.folder), folderCreation: "verified" };
    } catch (error) {
      if (!(error instanceof FolderCreateRefusal)) throw error;
      // Everything else can still be verified in a folder that exists already.
      const [folder, duplicate] = folders.filter(({ name }) => name === TEST_FOLDER);
      if (error.reason !== "unsupportedNamespace" || !folder || duplicate) throw new VerificationTestFolderError(error, duplicate !== undefined);
      return { testFolder: folder.path, folderCreation: "unsupported (unpinned namespace)" };
    }
  }

  async #waitFor(folder: string, tag: string, minimum: number) {
    for (let attempt = 0; attempt < this.#attempts; attempt += 1) {
      const messages = await this.#provider.search({ folder, query: `SUBJECT ${tag}`, limit: 100 });
      const owned = messages.filter((message) => "subject" in message && message.subject.includes(tag));
      if (owned.length >= minimum) return owned;
      if (attempt + 1 < this.#attempts) await new Promise((resolve) => setTimeout(resolve, this.#intervalMs));
    }
    throw new Error("synthetic provider verification message did not arrive");
  }
}
