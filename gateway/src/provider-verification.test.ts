import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ImapFlow } from "imapflow";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MailCircuitBreaker, SqliteMailCircuitStateStore } from "./circuit-breaker.js";
import { HostMailGateway } from "./gateway.js";
import { ImapSmtpProvider } from "./imap-smtp-provider.js";
import { ProviderVerificationHarness, VerificationTestFolderError } from "./provider-verification.js";
import { FolderCreateRefusal, SendOutcomeUnknownError, type MailFolder, type MailboxProvider, type SendMailInput } from "./provider.js";

const gmailFolders = [
  { path: "[Gmail]/Drafts", name: "Drafts", role: "drafts" },
  { path: "[Gmail]/Trash", name: "Trash", role: "trash" },
] satisfies MailFolder[];

function oauthProvider() {
  return {
    grant: { grantId: "synthetic", label: "Synthetic", provider: "google-oauth" },
    ensureFolder: vi.fn(async (folder: string) => folder),
    listFolders: async () => gmailFolders,
    search: async () => [],
    read: async () => { throw new Error("unexpected read"); },
    send: vi.fn(async () => { throw new Error("unexpected send"); }),
  } satisfies MailboxProvider;
}

afterEach(() => vi.restoreAllMocks());

describe("provider-safe verification harness", () => {
  it("verifies OAuth with Gmail special-use folders and only creates the test folder", async () => {
    const fixture = oauthProvider();
    const imapProvider = new ImapSmtpProvider({
      grant: fixture.grant,
      connections: { getConnection: async () => ({
        mailboxAddress: "test@example.invalid", username: "synthetic", password: "test-fixture",
        imap: { host: "127.0.0.1", port: 143, secure: false },
        smtp: { host: "127.0.0.1", port: 25, secure: false },
      }) },
    });
    vi.spyOn(ImapFlow.prototype, "connect").mockResolvedValue(undefined);
    vi.spyOn(ImapFlow.prototype, "logout").mockResolvedValue(undefined);
    const list = vi.spyOn(ImapFlow.prototype, "list").mockResolvedValue(gmailFolders.map(({ path, name, role }) => ({
      path, name, pathAsListed: path, delimiter: "/", parent: ["[Gmail]"], parentPath: "[Gmail]",
      flags: new Set([role === "drafts" ? "\\Drafts" : "\\Trash"]), listed: true, subscribed: false,
    })));

    let subject = "";
    const message = (folder: string, messageRef: string) => ({
      folder, messageRef, subject, from: "test@example.invalid", to: ["test@example.invalid"],
      receivedAt: "2026-07-11T10:00:00.000Z", snippet: "Synthetic", text: "Synthetic", attachments: [],
    });
    const provider = {
      ...fixture,
      listFolders: imapProvider.listFolders.bind(imapProvider),
      ensureFolder: vi.fn(async (folder: string) => {
        if (folder !== "Agent Gateway Test") throw new Error(`unexpected CREATE for ${folder}`);
        return folder;
      }),
      send: async (input: SendMailInput) => {
        subject = input.subject;
        return { messageId: "sent-1" };
      },
      search: async ({ folder }) => [message(folder, "message-1"), message(folder, "message-2")],
      read: async ({ folder, messageRef }) => message(folder, messageRef),
      createDraft: async () => ({ folder: "[Gmail]/Drafts", draftRef: "draft-1" }),
      reply: async () => ({ messageId: "reply-1" }),
      move: async ({ toFolder, messageRef }) => ({ folder: toFolder, messageRef }),
      trash: async ({ messageRef }) => ({ folder: "[Gmail]/Trash", messageRef }),
    } satisfies MailboxProvider;

    await expect(new ProviderVerificationHarness({
      provider, testRecipient: "test@example.invalid", pollAttempts: 1,
    }).run()).resolves.toMatchObject({ folderCreation: "verified", drafted: 1, moved: 2, trashed: 3 });
    expect(list).toHaveBeenCalledExactlyOnceWith({ listOnly: true });
    expect(provider.ensureFolder).toHaveBeenCalledExactlyOnceWith("Agent Gateway Test");
  });

  it.each([
    ["unsupportedNamespace", 0, "Unsupported IMAP personal namespace. Create one selectable folder with this name in the mailbox, then rerun admin verify."],
    ["unsupportedNamespace", 2, "Unsupported IMAP personal namespace. Keep only one selectable folder with this name in the mailbox, then rerun admin verify."],
    ["unconfirmedPath", 0, "A selectable mailbox has a different spelling."],
    ["namespaceUnavailable", 1, "The server did not answer which namespace it has. Try again."],
    ["creationUnconfirmed", 1, "The server did not confirm folder creation."],
  ] as const)("says why the test folder could not be created: %s with %i folders", async (reason, existing, message) => {
    const provider = {
      ...oauthProvider(),
      listFolders: async () => [
        ...gmailFolders,
        ...Array.from({ length: existing }, (_, index) => ({ path: `${index}/Agent Gateway Test`, name: "Agent Gateway Test" })),
      ],
      ensureFolder: async () => { throw new FolderCreateRefusal(reason); },
    };
    const run = new ProviderVerificationHarness({ provider, testRecipient: "test@example.invalid", pollAttempts: 1 }).run();
    await expect(run).rejects.toBeInstanceOf(VerificationTestFolderError);
    await expect(run).rejects.toThrow(message);
    expect(provider.send).not.toHaveBeenCalled();
  });

  it("uses an existing test folder when the server does not match the pinned namespace", async () => {
    let subject = "";
    const message = (folder: string, messageRef: string) => ({
      folder, messageRef, subject, from: "test@example.invalid", to: ["test@example.invalid"],
      receivedAt: "2026-07-11T10:00:00.000Z", snippet: "Synthetic", text: "Synthetic", attachments: [],
    });
    const provider = {
      ...oauthProvider(),
      listFolders: async () => [...gmailFolders, { path: "Folders.Agent Gateway Test", name: "Agent Gateway Test" }],
      ensureFolder: async () => { throw new FolderCreateRefusal("unsupportedNamespace"); },
      send: async (input: SendMailInput) => {
        subject = input.subject;
        return { messageId: "sent-1" };
      },
      search: async ({ folder }) => [message(folder, "message-1"), message(folder, "message-2")],
      read: async ({ folder, messageRef }) => message(folder, messageRef),
      createDraft: async () => ({ folder: "[Gmail]/Drafts", draftRef: "draft-1" }),
      reply: async () => ({ messageId: "reply-1" }),
      move: vi.fn(async ({ toFolder, messageRef }) => ({ folder: toFolder, messageRef })),
      trash: async ({ messageRef }) => ({ folder: "[Gmail]/Trash", messageRef }),
    } satisfies MailboxProvider;
    await expect(new ProviderVerificationHarness({
      provider, testRecipient: "test@example.invalid", pollAttempts: 1,
    }).run()).resolves.toMatchObject({ folderCreation: "unsupported (unpinned namespace)", moved: 2 });
    expect(provider.move).toHaveBeenCalledWith(expect.objectContaining({ toFolder: "Folders.Agent Gateway Test" }));
  });

  it("resolves Drafts and Trash in provider order before checking selectability, and refuses unselectable or missing folders", async () => {
    const plainDraftsAndTrashRole = {
      ...oauthProvider(),
      listFolders: async (options?: { selectableOnly?: boolean }): Promise<MailFolder[]> => (
        options?.selectableOnly
          ? [
            { path: "Drafts", name: "Drafts" },
            { path: "Deleted Items", name: "Deleted Items" },
          ]
          : [{ path: "Deleted Items", name: "Deleted Items", role: "trash" }]
      ),
    };
    // Reaches folder creation and send (which throws "unexpected send" in the mock) instead of demanding special-use flags.
    await expect(new ProviderVerificationHarness({
      provider: plainDraftsAndTrashRole, testRecipient: "test@example.invalid", pollAttempts: 1,
    }).run()).rejects.toThrow("unexpected send");
    expect(plainDraftsAndTrashRole.ensureFolder).toHaveBeenCalledExactlyOnceWith("Agent Gateway Test");

    // Symmetric case: plain selectable Trash + selectable Drafts role resolved from full list.
    const plainTrashAndDraftsRole = {
      ...oauthProvider(),
      listFolders: async (options?: { selectableOnly?: boolean }): Promise<MailFolder[]> => (
        options?.selectableOnly
          ? [
            { path: "Saved Drafts", name: "Saved Drafts" },
            { path: "Trash", name: "Trash" },
          ]
          : [{ path: "Saved Drafts", name: "Saved Drafts", role: "drafts" }]
      ),
    };
    await expect(new ProviderVerificationHarness({
      provider: plainTrashAndDraftsRole, testRecipient: "test@example.invalid", pollAttempts: 1,
    }).run()).rejects.toThrow("unexpected send");
    expect(plainTrashAndDraftsRole.ensureFolder).toHaveBeenCalledExactlyOnceWith("Agent Gateway Test");

    // When a plain selectable Drafts exists alongside an unselectable full-list \Drafts role, provider resolution picks
    // the unselectable role folder first, so admin verify must refuse up front rather than creating TEST_FOLDER.
    const shadowedByUnselectableRole = {
      ...oauthProvider(),
      listFolders: async (options?: { selectableOnly?: boolean }): Promise<MailFolder[]> => (
        options?.selectableOnly
          ? [
            { path: "Drafts", name: "Drafts" },
            { path: "[Gmail]/Trash", name: "Trash", role: "trash" },
          ]
          : [
            { path: "Hidden/Drafts", name: "Drafts", role: "drafts" },
            { path: "Drafts", name: "Drafts" },
            { path: "[Gmail]/Trash", name: "Trash", role: "trash" },
          ]
      ),
    };
    await expect(new ProviderVerificationHarness({
      provider: shadowedByUnselectableRole, testRecipient: "test@example.invalid", pollAttempts: 1,
    }).run()).rejects.toThrow('Set up a selectable Drafts folder (named "Drafts" or with its IMAP special-use role)');
    expect(shadowedByUnselectableRole.ensureFolder).not.toHaveBeenCalled();
    expect(shadowedByUnselectableRole.send).not.toHaveBeenCalled();

    // Missing or unselectable Trash is also refused before creating TEST_FOLDER.
    const unselectableTrash = {
      ...oauthProvider(),
      listFolders: async (options?: { selectableOnly?: boolean }): Promise<MailFolder[]> => (
        options?.selectableOnly
          ? [{ path: "[Gmail]/Drafts", name: "Drafts", role: "drafts" }]
          : [
            { path: "[Gmail]/Drafts", name: "Drafts", role: "drafts" },
            { path: "[Gmail]/Trash", name: "Trash", role: "trash" },
          ]
      ),
    };
    await expect(new ProviderVerificationHarness({
      provider: unselectableTrash, testRecipient: "test@example.invalid", pollAttempts: 1,
    }).run()).rejects.toThrow('Set up a selectable Trash folder (named "Trash" or with its IMAP special-use role)');
    expect(unselectableTrash.ensureFolder).not.toHaveBeenCalled();
    expect(unselectableTrash.send).not.toHaveBeenCalled();

    const missingTrash = {
      ...oauthProvider(),
      listFolders: async (): Promise<MailFolder[]> => [
        { path: "[Gmail]/Drafts", name: "Drafts", role: "drafts" },
      ],
    };
    await expect(new ProviderVerificationHarness({
      provider: missingTrash, testRecipient: "test@example.invalid", pollAttempts: 1,
    }).run()).rejects.toThrow('Set up a selectable Trash folder (named "Trash" or with its IMAP special-use role)');
    expect(missingTrash.ensureFolder).not.toHaveBeenCalled();
    expect(missingTrash.send).not.toHaveBeenCalled();
  });

  it("stops OAuth verification before the provider creates a folder when audit fails", async () => {
    const provider = oauthProvider();
    const verify = new ProviderVerificationHarness({
      provider,
      testRecipient: "test@example.invalid",
      audit: () => { throw new Error("audit unavailable"); },
    });

    await expect(verify.run()).rejects.toThrow("audit unavailable");
    expect(provider.ensureFolder).not.toHaveBeenCalled();
    expect(provider.send).not.toHaveBeenCalled();
  });

  it("charges OAuth verification against the service's persistent folder quota", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mail-verify-quota-"));
    const state = join(directory, "outbound-state.sqlite");
    const clock = () => ({ bootId: "test-boot", elapsedMs: 5_000 });
    const serviceStore = new SqliteMailCircuitStateStore(state, clock);
    const adminStore = new SqliteMailCircuitStateStore(state, clock);
    try {
      const provider = oauthProvider();
      const service = new HostMailGateway({
        providers: [provider],
        audit: () => undefined,
        circuitBreaker: new MailCircuitBreaker({ stateStore: serviceStore }),
      });
      const verify = new ProviderVerificationHarness({
        provider,
        testRecipient: "test@example.invalid",
        circuitBreaker: new MailCircuitBreaker({ stateStore: adminStore }),
      });
      const principal = { tokenId: "agent", runId: "run", nodeId: "node", expiresAt: "2026-11-19T00:00:00.000Z" };
      const create = (folder: string) => service.callTool(principal, "folders", {
        action: "create", grant_id: provider.grant.grantId, folder,
      });

      for (let index = 0; index < 9; index += 1) await create(`Archive/${index}`);
      provider.ensureFolder.mockClear();

      await expect(verify.run()).rejects.toThrow("unexpected send");
      await expect(verify.run()).rejects.toThrow("folder creation rate limit reached");
      expect(provider.ensureFolder).toHaveBeenCalledExactlyOnceWith("Agent Gateway Test");
      expect(provider.send).toHaveBeenCalledTimes(1);
      await expect(create("Archive/overflow")).rejects.toThrow("folder creation rate limit reached");
    } finally {
      adminStore.close();
      serviceStore.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("fails closed before moving a search result whose ownership tag is absent", async () => {
    const move = vi.fn();
    const provider: MailboxProvider = {
      grant: { grantId: "synthetic", label: "Synthetic", provider: "fake" },
      ensureFolder: async (folder) => folder,
      listFolders: async () => gmailFolders,
      search: async () => [
        {
          messageRef: "message-1",
          folder: "INBOX",
          subject: "Unrelated message",
          from: "sender@example.invalid",
          to: ["test@example.invalid"],
          receivedAt: "2026-07-11T10:00:00.000Z",
          snippet: "Unrelated",
        },
      ],
      read: async () => ({
        messageRef: "message-1",
        folder: "INBOX",
        subject: "Unrelated message",
        from: "sender@example.invalid",
        to: ["test@example.invalid"],
        receivedAt: "2026-07-11T10:00:00.000Z",
        text: "Unrelated",
        attachments: [],
      }),
      send: async () => ({ messageId: "sent-1" }),
      reply: async () => ({ messageId: "reply-1" }),
      createDraft: async () => ({ folder: "Drafts", draftRef: "draft-1" }),
      move,
      trash: async () => ({ folder: "Trash", messageRef: "trash-1" }),
    };

    await expect(
      new ProviderVerificationHarness({ provider, testRecipient: "test@example.invalid", pollAttempts: 1 }).run(),
    ).rejects.toThrow("did not arrive");
    expect(move).not.toHaveBeenCalled();
  });

  it("fails closed when the verification send or reply has an uncertain outcome", async () => {
    const uncertainSend = {
      ...oauthProvider(),
      send: vi.fn(async () => { throw new SendOutcomeUnknownError(); }),
    };
    await expect(
      new ProviderVerificationHarness({ provider: uncertainSend, testRecipient: "test@example.invalid", pollAttempts: 1 }).run(),
    ).rejects.toThrow("synthetic provider send was not confirmed");
    expect(uncertainSend.send).toHaveBeenCalledTimes(1);

    let sentSubject = "";
    const reply = vi.fn(async () => { throw new SendOutcomeUnknownError(); });
    const uncertainReply: MailboxProvider = {
      grant: { grantId: "synthetic", label: "Synthetic", provider: "google-oauth" },
      ensureFolder: async (folder) => folder,
      listFolders: async () => gmailFolders,
      send: async (input) => {
        sentSubject = input.subject;
        return { messageId: "sent-1" };
      },
      search: async () => [
        {
          messageRef: "msg-1",
          folder: "INBOX",
          subject: sentSubject,
          from: "test@example.invalid",
          to: ["test@example.invalid"],
          receivedAt: "2026-07-11T10:00:00.000Z",
          snippet: "Synthetic",
        },
      ],
      read: async ({ messageRef, folder }) => ({
        messageRef,
        folder,
        subject: sentSubject,
        from: "test@example.invalid",
        to: ["test@example.invalid"],
        receivedAt: "2026-07-11T10:00:00.000Z",
        text: "Synthetic",
        attachments: [],
      }),
      createDraft: async () => ({ folder: "[Gmail]/Drafts", draftRef: "draft-1" }),
      trash: async ({ messageRef }) => ({ folder: "[Gmail]/Trash", messageRef }),
      reply,
    };
    await expect(
      new ProviderVerificationHarness({ provider: uncertainReply, testRecipient: "test@example.invalid", pollAttempts: 1 }).run(),
    ).rejects.toThrow("synthetic provider reply was not confirmed");
    expect(reply).toHaveBeenCalledTimes(1);
  });

  it("ignores skipped search results alongside owned messages and times out when only skipped entries appear", async () => {
    const move = vi.fn();
    const skippedOnly: MailboxProvider = {
      grant: { grantId: "synthetic", label: "Synthetic", provider: "google-oauth" },
      ensureFolder: async (folder) => folder,
      listFolders: async () => gmailFolders,
      send: async () => ({ messageId: "sent-1" }),
      search: async () => [
        { messageRef: "skipped-1", folder: "INBOX", skipped: "unparseable" },
        { messageRef: "skipped-2", folder: "INBOX", skipped: "too_large" },
      ],
      read: async () => { throw new Error("unexpected read"); },
      move,
    };
    await expect(
      new ProviderVerificationHarness({ provider: skippedOnly, testRecipient: "test@example.invalid", pollAttempts: 1 }).run(),
    ).rejects.toThrow("did not arrive");
    expect(move).not.toHaveBeenCalled();

    let sentSubject = "";
    const trash = vi.fn(async ({ messageRef }: { messageRef: string }) => ({ folder: "[Gmail]/Trash", messageRef }));
    const skippedPlusOwned: MailboxProvider = {
      grant: { grantId: "synthetic", label: "Synthetic", provider: "google-oauth" },
      ensureFolder: async (folder) => folder,
      listFolders: async () => gmailFolders,
      send: async (input) => {
        sentSubject = input.subject;
        return { messageId: "sent-1" };
      },
      search: async ({ folder }) => (
        folder === "INBOX"
          ? [
            { messageRef: "skipped-1", folder: "INBOX", skipped: "unparseable" },
            {
              messageRef: "msg-1",
              folder: "INBOX",
              subject: sentSubject,
              from: "test@example.invalid",
              to: ["test@example.invalid"],
              receivedAt: "2026-07-11T10:00:00.000Z",
              snippet: "Synthetic",
            },
            {
              messageRef: "msg-2",
              folder: "INBOX",
              subject: `Re: ${sentSubject}`,
              from: "test@example.invalid",
              to: ["test@example.invalid"],
              receivedAt: "2026-07-11T10:00:01.000Z",
              snippet: "Reply",
            },
          ]
          : [
            { messageRef: "skipped-moved", folder, skipped: "unavailable" },
            {
              messageRef: "moved-1",
              folder,
              subject: sentSubject,
              from: "test@example.invalid",
              to: ["test@example.invalid"],
              receivedAt: "2026-07-11T10:00:00.000Z",
              snippet: "Synthetic",
            },
            {
              messageRef: "moved-2",
              folder,
              subject: `Re: ${sentSubject}`,
              from: "test@example.invalid",
              to: ["test@example.invalid"],
              receivedAt: "2026-07-11T10:00:01.000Z",
              snippet: "Reply",
            },
          ]
      ),
      read: async ({ messageRef, folder }) => {
        if (messageRef.startsWith("skipped-")) throw new Error(`unexpected read of ${messageRef}`);
        return {
          messageRef,
          folder,
          subject: messageRef.endsWith("2") ? `Re: ${sentSubject}` : sentSubject,
          from: "test@example.invalid",
          to: ["test@example.invalid"],
          receivedAt: "2026-07-11T10:00:00.000Z",
          text: "Synthetic",
          attachments: [],
        };
      },
      createDraft: async () => ({ folder: "[Gmail]/Drafts", draftRef: "draft-1" }),
      reply: async () => ({ messageId: "reply-1" }),
      move: async ({ messageRef, toFolder }) => ({ folder: toFolder, messageRef: `moved-${messageRef}` }),
      trash,
    };
    const result = await new ProviderVerificationHarness({
      provider: skippedPlusOwned, testRecipient: "test@example.invalid", pollAttempts: 1,
    }).run();
    expect(result).toMatchObject({ folderCreation: "verified", drafted: 1, replied: 1, moved: 2, trashed: 3 });
    expect(trash).not.toHaveBeenCalledWith(expect.objectContaining({ messageRef: "skipped-1" }));
    expect(trash).not.toHaveBeenCalledWith(expect.objectContaining({ messageRef: "skipped-moved" }));
  });
});
