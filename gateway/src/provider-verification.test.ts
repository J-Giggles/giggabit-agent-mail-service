import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ImapFlow } from "imapflow";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MailCircuitBreaker, SqliteMailCircuitStateStore } from "./circuit-breaker.js";
import { HostMailGateway } from "./gateway.js";
import { ImapSmtpProvider } from "./imap-smtp-provider.js";
import { ProviderVerificationHarness, VerificationTestFolderError } from "./provider-verification.js";
import { FolderCreateRefusal, type MailFolder, type MailboxProvider, type SendMailInput } from "./provider.js";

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

  it("accepts plain selectable Drafts/Trash and selectable role fallbacks, and refuses unselectable or missing folders", async () => {
    const plainProvider = {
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
      provider: plainProvider, testRecipient: "test@example.invalid", pollAttempts: 1,
    }).run()).rejects.toThrow("unexpected send");
    expect(plainProvider.ensureFolder).toHaveBeenCalledExactlyOnceWith("Agent Gateway Test");

    const unselectableDraftsProvider = {
      ...oauthProvider(),
      listFolders: async (options?: { selectableOnly?: boolean }): Promise<MailFolder[]> => (
        options?.selectableOnly
          ? [{ path: "[Gmail]/Trash", name: "Trash", role: "trash" }]
          : [
            { path: "[Gmail]/Drafts", name: "Drafts", role: "drafts" },
            { path: "[Gmail]/Trash", name: "Trash", role: "trash" },
          ]
      ),
    };
    await expect(new ProviderVerificationHarness({
      provider: unselectableDraftsProvider, testRecipient: "test@example.invalid", pollAttempts: 1,
    }).run()).rejects.toThrow('Set up a selectable Drafts folder (named "Drafts" or with its IMAP special-use role)');
    expect(unselectableDraftsProvider.ensureFolder).not.toHaveBeenCalled();
    expect(unselectableDraftsProvider.send).not.toHaveBeenCalled();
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
});
