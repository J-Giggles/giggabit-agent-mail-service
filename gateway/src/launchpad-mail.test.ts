import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Script, runInNewContext } from "node:vm";

import { ImapFlow, type ListResponse } from "imapflow";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AccountManager, ManagerError, type Operator } from "./account-manager.js";
import { openAccountStore } from "./account-store.js";
import { MailCircuitBreaker } from "./circuit-breaker.js";
import type { CheckReason } from "./connection-check.js";
import { HostMailGateway, type GatewayAuditEvent } from "./gateway.js";
import { AgentIdentityAuthority, EMAIL_MANAGER_SCOPES, signAgentRequest, type AgentPrincipal } from "./identity.js";
import { AgentIdentityRegistrationHandler, EmailManagerIdentityRegistrationHandler } from "./identity-registration.js";
import { ImapSmtpProvider, type MailboxConnection } from "./imap-smtp-provider.js";
import {
  launchpadMailScript,
  launchpadMailScriptSha256,
  launchpadMailStyle,
  launchpadMailStyleSha256,
} from "./launchpad-mail-assets.js";
import { GatewayMcpHandler } from "./mcp-handler.js";
import { VaultMailboxConnectionSource } from "./oauth-connection-source.js";
import type { PageSettings } from "./operator-access.js";
import { runAction } from "./operator-api.js";
import { pageFiles } from "./operator-cli.js";
import { readOperatorConfig, readTrustedSecretFile } from "./operator-config.js";
import { oauthCallbackHtml, pageHtml, pageScript } from "./operator-page.js";
import { OperatorDesk, OperatorPageServer } from "./operator-server.js";
import { startIdentityServers } from "./service-identity.js";
import type {
  DeleteMailResult,
  DraftMailResult,
  MailFolder,
  MailMessageDetail,
  MailMessageSummary,
  MailboxProvider,
  MoveMailResult,
  RenameFolderInput,
  RenameFolderResult,
  UpdateDraftInput,
  UpdateFlagsInput,
  UpdateFlagsResult,
} from "./provider.js";
import { SoftwarePasskey, testCertificate } from "./testing-mail-servers.js";
import { CredentialVault, type MailboxSecret } from "./vault.js";

const HOST = "mail.studio.invalid";
const OPERATOR: Operator = { id: "operator:passkey-1", nodeId: "node-owner-1" };
const TEST_ENROLLMENT_VALUE = "synthetic-peer-".padEnd(40, "0");
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function passwordSecret(name: string, extra: Partial<MailboxSecret> = {}): MailboxSecret {
  return {
    mailboxAddress: `${name}@studio.invalid`,
    username: `${name}@studio.invalid`,
    imap: { host: HOST, port: 993, secure: true },
    smtp: { host: HOST, port: 465, secure: true },
    auth: { type: "password", password: `SYNTHETIC-${name}` },
    ...extra,
  };
}

function oauthSecret(provider: "google" | "microsoft", name: string): MailboxSecret {
  return {
    mailboxAddress: `${name}@studio.invalid`,
    username: `${name}@studio.invalid`,
    imap: provider === "google" ? { host: "imap.gmail.com", port: 993, secure: true } : { host: "outlook.office365.com", port: 993, secure: true },
    smtp: provider === "google" ? { host: "smtp.gmail.com", port: 465, secure: true } : { host: "smtp.office365.com", port: 587, secure: false },
    auth: {
      type: "oauth2",
      tokenEndpoint: provider === "google" ? "https://oauth2.googleapis.com/token" : "https://login.microsoftonline.com/common/oauth2/v2.0/token",
      clientId: `synthetic-${provider}-client`,
      ...(provider === "google" ? { clientSecret: "synthetic-google-secret" } : {}),
      refreshToken: `SYNTHETIC-REFRESH-${name}`,
    },
  };
}

function fakeProvider(grantId: string, label: string, providerName = "google-oauth"): MailboxProvider & {
  calls: Array<{ method: string; input?: unknown }>;
} {
  const calls: Array<{ method: string; input?: unknown }> = [];
  const folders: MailFolder[] = [
    { path: "INBOX", name: "INBOX", role: "inbox" },
    { path: "Drafts", name: "Drafts", role: "drafts" },
    { path: "Projects", name: "Projects" },
  ];
  const sampleMsg: MailMessageSummary = {
    messageRef: "msg_v1_sample",
    folder: "INBOX",
    subject: "Synthetic Subject",
    from: "sender@partner.invalid",
    to: ["hello@studio.invalid"],
    receivedAt: "2027-01-02T10:00:00Z",
    snippet: "Hello",
    sender: { address: "sender@partner.invalid" },
  };
  return {
    calls,
    grant: { grantId, label, provider: providerName },
    async listFolders() {
      calls.push({ method: "listFolders" });
      return folders;
    },
    async ensureFolder(folder: string) {
      calls.push({ method: "ensureFolder", input: folder });
      return folder;
    },
    async renameFolder(input: RenameFolderInput): Promise<RenameFolderResult> {
      calls.push({ method: "renameFolder", input });
      return input;
    },
    async search(input) {
      calls.push({ method: "search", input });
      return [sampleMsg];
    },
    async read(input): Promise<MailMessageDetail> {
      calls.push({ method: "read", input });
      return {
        ...sampleMsg,
        folder: input.folder,
        messageRef: input.messageRef,
        text: "Synthetic body",
        attachments: [],
        messageId: "<msg-1@partner.invalid>",
      };
    },
    async updateFlags(input: UpdateFlagsInput): Promise<UpdateFlagsResult> {
      calls.push({ method: "updateFlags", input });
      return input;
    },
    async createDraft(input): Promise<DraftMailResult> {
      calls.push({ method: "createDraft", input });
      return { draftRef: "msg_v1_draft_1", folder: "Drafts" };
    },
    async updateDraft(input: UpdateDraftInput): Promise<DraftMailResult> {
      calls.push({ method: "updateDraft", input });
      return { draftRef: "msg_v1_draft_2", folder: input.folder };
    },
    async send(input) {
      calls.push({ method: "send", input });
      return { messageId: "<sent-1@studio.invalid>" };
    },
    async reply(input) {
      calls.push({ method: "reply", input });
      return { messageId: "<reply-1@studio.invalid>" };
    },
    async move(input): Promise<MoveMailResult> {
      calls.push({ method: "move", input });
      return { folder: input.toFolder, messageRef: "msg_v1_moved" };
    },
    async trash(input): Promise<MoveMailResult> {
      calls.push({ method: "trash", input });
      return { folder: "Trash", messageRef: "msg_v1_trashed" };
    },
    async permanentDelete(input): Promise<DeleteMailResult> {
      calls.push({ method: "permanentDelete", input });
      return { folder: input.folder, messageRef: input.messageRef, deleted: true };
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Operator config for Email Manager and OAuth provider registrations", () => {
  it("keeps Email Manager and OAuth providers disabled by default, rejects unknown keys and world-readable secrets, and enforces trusted secret files", async () => {
    const dir = makeTempDir("mail-op-cfg-");
    chmodSync(dir, 0o750);
    const mainCfg = join(dir, "operator.json");
    writeFileSync(mainCfg, JSON.stringify({ magic_link: { enabled: false } }), { mode: 0o640 });

    const uid = process.getuid!();
    const defaults = await readOperatorConfig(mainCfg, { ownerUid: uid });
    expect(defaults.emailManagerPolicy).toBeUndefined();
    expect(defaults.oauthProviders).toBeUndefined();

    // Unknown/unenforced allowed_peer_uids key is rejected fail-closed (H1).
    writeFileSync(
      join(dir, "email-manager.json"),
      JSON.stringify({ enabled: true, principal_id: "email-manager", allowed_peer_uids: [1001] }),
      { mode: 0o640 },
    );
    await expect(readOperatorConfig(mainCfg, { ownerUid: uid })).rejects.toThrow();

    writeFileSync(
      join(dir, "email-manager.json"),
      JSON.stringify({ enabled: true, principal_id: "email-manager" }),
      { mode: 0o640 },
    );
    writeFileSync(
      join(dir, "oauth-providers.json"),
      JSON.stringify({
        google: { client_id: "synthetic-google-id", client_secret: "synthetic-google-secret" },
        microsoft: { client_id: "synthetic-ms-id", tenant: "organizations" },
      }),
      { mode: 0o644 },
    );
    await expect(readOperatorConfig(mainCfg, { ownerUid: uid })).rejects.toThrow("not trusted");

    chmodSync(join(dir, "oauth-providers.json"), 0o640);
    const loaded = await readOperatorConfig(mainCfg, { ownerUid: uid });
    expect(loaded.emailManagerPolicy).toEqual({ enabled: true, principalId: "email-manager" });
    expect(loaded.oauthProviders).toEqual({
      google: { clientId: "synthetic-google-id", clientSecret: "synthetic-google-secret" },
      microsoft: { clientId: "synthetic-ms-id", tenant: "organizations" },
    });

    // readTrustedSecretFile rejects world-readable and short secrets (H2).
    const secretFile = join(dir, "em-secret");
    writeFileSync(secretFile, "short-value\n", { mode: 0o640 });
    await expect(readTrustedSecretFile(secretFile, { ownerUid: uid, minLength: 32 })).rejects.toThrow("at least 32");
    writeFileSync(secretFile, `${TEST_ENROLLMENT_VALUE}\n`, { mode: 0o640 });
    chmodSync(secretFile, 0o644);
    await expect(readTrustedSecretFile(secretFile, { ownerUid: uid, minLength: 32 })).rejects.toThrow("not trusted");
    chmodSync(secretFile, 0o640);
    expect(await readTrustedSecretFile(secretFile, { ownerUid: uid, minLength: 32 }))
      .toBe(TEST_ENROLLMENT_VALUE);
  });
});

describe("AccountManager Design B owner contract", () => {
  function setupManager(options: {
    check?: (c: MailboxConnection) => Promise<CheckReason>;
    sync?: (c: MailboxConnection) => Promise<CheckReason>;
    fetch?: typeof globalThis.fetch;
    emailManagerEnabled?: boolean;
    oauthProviders?: { google?: { clientId: string; clientSecret: string }; microsoft?: { clientId: string; tenant: string } };
  } = {}) {
    const dir = makeTempDir("mail-mgr-b-");
    const key = randomBytes(32);
    let time = Date.parse("2027-01-02T10:00:00Z");
    const now = () => time;
    const vault = new CredentialVault({ databasePath: join(dir, "vault.sqlite"), masterKey: key, now: () => new Date(time) });
    const closedVault = new CredentialVault({ databasePath: join(dir, "closed.sqlite"), masterKey: key, now: () => new Date(time) });
    const store = openAccountStore(join(dir, "accounts.sqlite"));
    const connections = new VaultMailboxConnectionSource({ vault, other: closedVault });
    const closedConnections = new VaultMailboxConnectionSource({ vault: closedVault, other: vault });
    const events: GatewayAuditEvent[] = [];
    const hooks = { connected: [] as string[], changed: [] as string[], removed: [] as string[], agents: [] as Array<[string, boolean]> };
    const manager = new AccountManager({
      vault,
      connections,
      closed: { vault: closedVault, connections: closedConnections },
      store,
      emailManagerEnabled: options.emailManagerEnabled ?? true,
      ...(options.oauthProviders ? { oauthProviders: options.oauthProviders } : {}),
      audit: (event) => events.push(event),
      check: options.check ?? (async () => "works"),
      sync: options.sync ?? (async () => "works"),
      ...(options.fetch ? { fetch: options.fetch } : {}),
      resolve: async () => ["203.0.113.10"],
      now,
      onAgents: (id, allowed) => { hooks.agents.push([id, allowed]); },
      onConnected: (id) => { hooks.connected.push(id); },
      onAccountChanged: (id) => { hooks.changed.push(id); },
      onRemove: (id) => { hooks.removed.push(id); },
    });
    return {
      dir,
      vault,
      closedVault,
      store,
      connections,
      closedConnections,
      manager,
      events,
      hooks,
      advance: (ms: number) => { time += ms; },
      closeAll: () => { store.close(); vault.close(); closedVault.close(); },
    };
  }

  it("exposes Design B AccountView fields, keeps email_manager accurate for failing/unknown accounts, and never lets IMAP-only sync clear SMTP failures or promote unchecked accounts", async () => {
    let checkResult: CheckReason = "sending_refused";
    let syncResult: CheckReason = "works";
    const env = setupManager({
      check: async () => checkResult,
      sync: async () => syncResult,
    });
    try {
      env.closedVault.put({
        grantId: "studio",
        label: "Studio",
        provider: "imap-smtp",
        secret: passwordSecret("hello", {
          displayName: "Studio team",
          sendAs: "desk@studio.invalid",
          sendAsOptions: ["hello@studio.invalid", "desk@studio.invalid"],
          labels: ["Projects", "Client mail"],
        }),
      });
      // Untested account starts with state: unknown and email_manager: false.
      const before = env.manager.list().accounts[0]!;
      expect(before).toMatchObject({
        id: "studio",
        label: "Studio",
        address: "hello@studio.invalid",
        provider: "password",
        state: "unknown",
        reason: "not_tested",
        tested_at: null,
        last_sync_at: null,
        display_name: "Studio team",
        send_as: "desk@studio.invalid",
        send_as_options: ["hello@studio.invalid", "desk@studio.invalid"],
        labels: ["Projects", "Client mail"],
        agents: false,
        email_manager: false,
      });
      expect(before.revision).toMatch(/^[0-9a-f]{16}$/);

      // IMAP-only sync on an unchecked account records last_sync_at but does NOT promote state to works or email_manager: true.
      const syncUnchecked = await runAction(env.manager, "accounts/sync", { account: "studio" }, OPERATOR);
      expect(syncUnchecked.status).toBe(200);
      expect(syncUnchecked.body.synced).toBe(true);
      const afterUncheckedSync = (syncUnchecked.body.accounts as Array<Record<string, unknown>>)[0]!;
      expect(afterUncheckedSync.state).toBe("unknown");
      expect(afterUncheckedSync.reason).toBe("not_tested");
      expect(afterUncheckedSync.tested_at).toBeNull();
      expect(afterUncheckedSync.email_manager).toBe(false);
      expect(afterUncheckedSync.last_sync_at).toBe("2027-01-02T10:00:00.000Z");

      // Full connection check records SMTP failure (sending_refused); subsequent IMAP-only sync must NOT clear that SMTP failure.
      env.advance(15_000);
      const smtpFailTest = await runAction(env.manager, "accounts/test", { account: "studio" }, OPERATOR);
      expect(smtpFailTest.status).toBe(200);
      expect((smtpFailTest.body.accounts as Array<Record<string, unknown>>)[0]).toMatchObject({
        state: "needs_you",
        reason: "sending_refused",
        tested_at: "2027-01-02T10:00:15.000Z",
        email_manager: false,
      });

      env.advance(15_000);
      const syncAfterSmtpFail = await runAction(env.manager, "accounts/sync", { account: "studio" }, OPERATOR);
      expect(syncAfterSmtpFail.status).toBe(200);
      expect(syncAfterSmtpFail.body.synced).toBe(true);
      expect((syncAfterSmtpFail.body.accounts as Array<Record<string, unknown>>)[0]).toMatchObject({
        state: "needs_you",
        reason: "sending_refused",
        tested_at: "2027-01-02T10:00:15.000Z",
        last_sync_at: "2027-01-02T10:00:30.000Z",
        email_manager: false,
      });

      // Full connection check succeeds (IMAP + SMTP) -> state: works, email_manager: true; sync updates last_sync_at without touching tested_at.
      env.advance(15_000);
      checkResult = "works";
      const okTest = await runAction(env.manager, "accounts/test", { account: "studio" }, OPERATOR);
      expect(okTest.status).toBe(200);
      expect((okTest.body.accounts as Array<Record<string, unknown>>)[0]).toMatchObject({
        state: "works",
        tested_at: "2027-01-02T10:00:45.000Z",
        email_manager: true,
      });

      env.advance(15_000);
      const synced = await runAction(env.manager, "accounts/sync", { account: "studio" }, OPERATOR);
      expect(synced.status).toBe(200);
      expect(synced.body.synced).toBe(true);
      const afterSync = (synced.body.accounts as Array<Record<string, unknown>>)[0]!;
      expect(afterSync.state).toBe("works");
      expect(afterSync.email_manager).toBe(true);
      expect(afterSync.tested_at).toBe("2027-01-02T10:00:45.000Z");
      expect(afterSync.last_sync_at).toBe("2027-01-02T10:01:00.000Z");

      // Connection carries displayName + sendAs for SMTP From formatting.
      const conn = await env.closedConnections.getConnection("studio");
      expect(conn.displayName).toBe("Studio team");
      expect(conn.sendAs).toBe("desk@studio.invalid");

      // Subsequent IMAP sync failure reports synced: false, sets state: needs_you + email_manager: false, preserves last_sync_at.
      env.advance(15_000);
      syncResult = "signin_refused";
      const failedSync = await runAction(env.manager, "accounts/sync", { account: "studio" }, OPERATOR);
      expect(failedSync.status).toBe(200);
      expect(failedSync.body.synced).toBe(false);
      expect(failedSync.body.reason).toBe("signin_refused");
      const afterFail = (failedSync.body.accounts as Array<Record<string, unknown>>)[0]!;
      expect(afterFail.state).toBe("needs_you");
      expect(afterFail.email_manager).toBe(false);
      expect(afterFail.last_sync_at).toBe("2027-01-02T10:01:00.000Z");
      expect(afterFail.tested_at).toBe("2027-01-02T10:01:15.000Z");
    } finally {
      env.closeAll();
    }
  });

  it("enforces optimistic revision and field limits on accounts/update and rejects unverified send_as", async () => {
    const env = setupManager();
    try {
      env.closedVault.put({
        grantId: "studio",
        label: "Studio",
        provider: "imap-smtp",
        secret: passwordSecret("hello", {
          sendAsOptions: ["hello@studio.invalid", "desk@studio.invalid"],
        }),
      });
      const rev = env.manager.list().accounts[0]!.revision;

      // Rejects unverified send_as.
      const badSendAs = await runAction(env.manager, "accounts/update", {
        account: "studio",
        revision: rev,
        label: "Studio",
        display_name: "Team",
        send_as: "spoof@evil.invalid",
        labels: ["Work"],
      }, OPERATOR);
      expect(badSendAs.status).toBe(409);
      expect(badSendAs.body.problem).toBe("invalid_settings");

      // Rejects CRLF in display_name.
      const badHeader = await runAction(env.manager, "accounts/update", {
        account: "studio",
        revision: rev,
        label: "Studio",
        display_name: "Team\r\nBcc: leak@evil.invalid",
        send_as: "hello@studio.invalid",
        labels: [],
      }, OPERATOR);
      expect(badHeader.status).toBe(409);
      expect(badHeader.body.problem).toBe("invalid_settings");

      // Valid update succeeds, deduplicates labels case-insensitively, advances revision.
      const updated = await runAction(env.manager, "accounts/update", {
        account: "studio",
        revision: rev,
        label: "Studio Ops",
        display_name: "Studio Ops Team",
        send_as: "desk@studio.invalid",
        labels: ["Projects", "projects", "Client mail"],
      }, OPERATOR);
      expect(updated.status).toBe(200);
      const nextAccount = (updated.body.accounts as Array<Record<string, unknown>>)[0]!;
      expect(nextAccount).toMatchObject({
        label: "Studio Ops",
        display_name: "Studio Ops Team",
        send_as: "desk@studio.invalid",
        labels: ["Projects", "Client mail"],
      });
      expect(nextAccount.revision).not.toBe(rev);
      expect(env.hooks.changed).toContain("studio");

      // Stale revision is rejected with replaced.
      const stale = await runAction(env.manager, "accounts/update", {
        account: "studio",
        revision: rev,
        label: "Old",
        display_name: "",
        send_as: "hello@studio.invalid",
        labels: [],
      }, OPERATOR);
      expect(stale.status).toBe(409);
      expect(stale.body.problem).toBe("replaced");
    } finally {
      env.closeAll();
    }
  });

  it("revokes locally immediately before network calls on accounts/remove, preserves Email Manager access on setAgents(false), and persists pending_revocations across reload", async () => {
    let googleRevokeOk = false;
    let vaultDuringFetch: unknown = "not-checked";
    const env = setupManager({
      fetch: async () => {
        vaultDuringFetch = env.vault.get("goo-1");
        return new Response("{}", { status: googleRevokeOk ? 200 : 503 });
      },
    });
    try {
      env.vault.put({ grantId: "goo-1", label: "Google Work", provider: "google-oauth", secret: oauthSecret("google", "work") });
      env.closedVault.put({ grantId: "goo-2", label: "Google Personal", provider: "google-oauth", secret: oauthSecret("google", "personal") });
      env.vault.put({ grantId: "open-1", label: "Open Acct", provider: "imap-smtp", secret: passwordSecret("open") });

      // Closing generic agents (setAgents(false)) fires onAccountChanged so Email Manager rebinds to closedVault (H4).
      env.manager.setAgents("open-1", false, OPERATOR);
      expect(env.hooks.agents).toContainEqual(["open-1", false]);
      expect(env.hooks.changed).toContain("open-1");
      expect(env.vault.get("open-1")).toBeNull();
      expect(env.closedVault.get("open-1")).not.toBeNull();

      // Stale revision rejected.
      const stale = await runAction(env.manager, "accounts/remove", { account: "goo-1", revision: "wrong-rev" }, OPERATOR);
      expect(stale.status).toBe(409);
      expect(stale.body.problem).toBe("replaced");

      // Google revoke endpoint unreachable -> credentials already removed from vault BEFORE outbound fetch (H5).
      const rev1 = env.manager.list().accounts.find((a) => a.id === "goo-1")!.revision;
      const removed1 = await runAction(env.manager, "accounts/remove", { account: "goo-1", revision: rev1 }, OPERATOR);
      expect(removed1.status).toBe(200);
      expect(removed1.body.pending).toBe(true);
      expect(vaultDuringFetch).toBeNull();
      expect(env.hooks.removed).toContain("goo-1");
      expect(env.vault.get("goo-1")).toBeNull();
      expect(env.manager.list().pending_revocations).toHaveLength(1);
      expect(env.manager.list().pending_revocations[0]!.id).toBe("goo-1");

      // Dismissing reminder clears it.
      const dismissed = await runAction(env.manager, "accounts/dismiss-pending", { id: "goo-1" }, OPERATOR);
      expect(dismissed.status).toBe(200);
      expect(env.manager.list().pending_revocations).toHaveLength(0);

      // Google revoke endpoint succeeds -> pending: false.
      googleRevokeOk = true;
      const rev2 = env.manager.list().accounts.find((a) => a.id === "goo-2")!.revision;
      const removed2 = await runAction(env.manager, "accounts/remove", { account: "goo-2", revision: rev2 }, OPERATOR);
      expect(removed2.status).toBe(200);
      expect(removed2.body.pending).toBe(false);
      expect(env.closedVault.get("goo-2")).toBeNull();
    } finally {
      env.closeAll();
    }
  });

  it("supports Google PKCE OAuth and Microsoft device-code OAuth end-to-end without leaking tokens", async () => {
    const seenTokens: string[] = [];
    let msPolls = 0;
    const env = setupManager({
      oauthProviders: {
        google: { clientId: "synthetic-google-cid", clientSecret: "synthetic-google-csec" },
        microsoft: { clientId: "synthetic-ms-cid", tenant: "common" },
      },
      fetch: async (url, init) => {
        const target = String(url);
        if (target === "https://oauth2.googleapis.com/token") {
          const body = String(init?.body ?? "");
          expect(body).toContain("code=synthetic-auth-code");
          expect(body).toContain("code_verifier=");
          seenTokens.push("google-exchanged");
          return Response.json({ access_token: "SYNTHETIC-GOO-ACCESS", refresh_token: "SYNTHETIC-GOO-REFRESH", expires_in: 3600 });
        }
        if (target.endsWith("/devicecode")) {
          return Response.json({
            device_code: "SYNTHETIC-DEV-CODE",
            user_code: "ABCD-EFGH",
            verification_uri: "https://microsoft.invalid/devicelogin",
            expires_in: 600,
            interval: 5,
          });
        }
        if (target.endsWith("/token")) {
          msPolls += 1;
          if (msPolls === 1) return Response.json({ error: "authorization_pending" }, { status: 400 });
          return Response.json({ access_token: "SYNTHETIC-MS-ACCESS", refresh_token: "SYNTHETIC-MS-REFRESH", expires_in: 3600 });
        }
        throw new Error(`unexpected URL ${target}`);
      },
    });
    try {
      // Google PKCE flow.
      const gStart = await runAction(
        env.manager,
        "oauth/google/start",
        { label: "Studio Google", address: "studio@google.invalid" },
        OPERATOR,
        { googleRedirectUri: "https://host.tailnet.invalid:45874/oauth/google/callback" },
      );
      expect(gStart.status).toBe(200);
      const state = String(gStart.body.state);
      const authUrl = new URL(String(gStart.body.auth_url));
      expect(authUrl.origin).toBe("https://accounts.google.com");
      expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
      expect(authUrl.searchParams.get("redirect_uri")).toBe("https://host.tailnet.invalid:45874/oauth/google/callback");

      // Wrong device cannot complete callback.
      await expect(
        env.manager.completeGoogleOAuth({ state, code: "synthetic-auth-code" }, { id: "operator:other", nodeId: "node-other" }),
      ).rejects.toThrow(ManagerError);

      // Owner device completes callback (preserving passkey operator attribution, L2); status leaks no tokens.
      const completed = await env.manager.completeGoogleOAuth({ state, code: "synthetic-auth-code" }, { id: "operator:oauth", nodeId: OPERATOR.nodeId });
      expect(completed.connected).toBe(true);
      expect(env.events.some((e) => e.action === "accounts.oauth.google.saved" && e.runId === OPERATOR.id)).toBe(true);
      expect(JSON.stringify(completed)).not.toContain("SYNTHETIC-GOO");
      const status = await runAction(env.manager, "oauth/google/status", { state }, OPERATOR);
      expect(status.status).toBe(200);
      expect(status.body.connected).toBe(true);
      expect(JSON.stringify(status)).not.toContain("SYNTHETIC-GOO");
      // State is single-use.
      const replay = await runAction(env.manager, "oauth/google/status", { state }, OPERATOR);
      expect(replay.status).toBe(409);
      expect(replay.body.problem).toBe("oauth_expired");

      // Microsoft device-code flow (enforcing poll interval server-side, M1).
      const mStart = await runAction(env.manager, "oauth/microsoft/start", { label: "Travel MS", address: "travel@ms.invalid" }, OPERATOR);
      expect(mStart.status).toBe(200);
      expect(mStart.body.user_code).toBe("ABCD-EFGH");
      const flowId = String(mStart.body.flow_id);

      const poll1 = await runAction(env.manager, "oauth/microsoft/poll", { flow_id: flowId }, OPERATOR);
      expect(poll1.status).toBe(200);
      expect(poll1.body.status).toBe("pending");

      // Polling again before interval elapses returns pending without hitting Microsoft /token (M1).
      const pollEarly = await runAction(env.manager, "oauth/microsoft/poll", { flow_id: flowId }, OPERATOR);
      expect(pollEarly.status).toBe(200);
      expect(pollEarly.body.status).toBe("pending");
      expect(msPolls).toBe(1);

      env.advance(5_000);
      const poll2 = await runAction(env.manager, "oauth/microsoft/poll", { flow_id: flowId }, OPERATOR);
      expect(poll2.status).toBe(200);
      expect(poll2.body.status).toBe("complete");
      expect(poll2.body.connected).toBe(true);
      expect(JSON.stringify(poll2)).not.toContain("SYNTHETIC-MS");
      expect(env.manager.list().accounts).toHaveLength(2);
      expect(seenTokens).toEqual(["google-exchanged"]);
    } finally {
      env.closeAll();
    }
  });

  it("keeps Google OAuth state pending during in-flight callback exchange and rejects concurrent callback replay", async () => {
    let releaseToken!: () => void;
    const tokenHeld = new Promise<void>((resolve) => { releaseToken = resolve; });
    let tokenEntered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => { tokenEntered = resolve; });
    const env = setupManager({
      oauthProviders: {
        google: { clientId: "synthetic-google-cid", clientSecret: "synthetic-google-csec" },
      },
      fetch: async () => {
        tokenEntered();
        await tokenHeld;
        return Response.json({
          access_token: "SYNTHETIC-GOO-ACCESS-2",
          refresh_token: "SYNTHETIC-GOO-REFRESH-2",
          expires_in: 3600,
        });
      },
    });
    try {
      const start = await runAction(
        env.manager,
        "oauth/google/start",
        { label: "Async Google", address: "async@google.invalid" },
        OPERATOR,
        { googleRedirectUri: "https://host.tailnet.invalid:45874/oauth/google/callback" },
      );
      expect(start.status).toBe(200);
      const state = String(start.body.state);

      const completion = env.manager.completeGoogleOAuth({ state, code: "synthetic-code-async" }, OPERATOR);
      await enteredPromise;

      // Polling status while callback is still exchanging token / checking IMAP+SMTP must return pending, not oauth_expired.
      const midPoll = await runAction(env.manager, "oauth/google/status", { state }, OPERATOR);
      expect(midPoll.status).toBe(200);
      expect(midPoll.body.status).toBe("pending");

      // Replaying the callback while in flight must still fail closed.
      await expect(env.manager.completeGoogleOAuth({ state, code: "synthetic-code-async" }, OPERATOR)).rejects.toThrow(ManagerError);

      releaseToken();
      const completed = await completion;
      expect(completed.connected).toBe(true);

      const finalPoll = await runAction(env.manager, "oauth/google/status", { state }, OPERATOR);
      expect(finalPoll.status).toBe(200);
      expect(finalPoll.body.status).toBe("complete");
      expect(finalPoll.body.connected).toBe(true);
    } finally {
      env.closeAll();
    }
  });

  it("preserves general-agent revocation and concurrent account edits across an in-flight OAuth reconnect", async () => {
    let onCheckHook: (() => void) | undefined;
    const env = setupManager({
      oauthProviders: {
        google: { clientId: "synthetic-google-cid", clientSecret: "synthetic-google-csec" },
      },
      check: async () => {
        onCheckHook?.();
        return "works";
      },
      fetch: async () => Response.json({
        access_token: "SYNTHETIC-GOO-ACCESS-3",
        refresh_token: "SYNTHETIC-GOO-REFRESH-3",
        expires_in: 3600,
      }),
    });
    try {
      // Case 1: general-agent access revoked (setAgents(false)) during OAuth reconnect check must NOT resurrect grant in open vault.
      env.vault.put({ grantId: "goo-open", label: "Google Open", provider: "google-oauth", secret: oauthSecret("google", "open") });
      const rev1 = env.manager.list().accounts.find((a) => a.id === "goo-open")!.revision;
      const start1 = await runAction(
        env.manager,
        "oauth/google/start",
        { account: "goo-open", revision: rev1 },
        OPERATOR,
        { googleRedirectUri: "https://host.tailnet.invalid:45874/oauth/google/callback" },
      );
      expect(start1.status).toBe(200);
      onCheckHook = () => { env.manager.setAgents("goo-open", false, OPERATOR); };
      const res1 = await env.manager.completeGoogleOAuth({ state: String(start1.body.state), code: "synthetic-code-1" }, OPERATOR);
      expect(res1.connected).toBe(false);
      expect(env.vault.get("goo-open")).toBeNull();
      expect(env.closedVault.get("goo-open")).not.toBeNull();
      expect(env.manager.list().accounts.filter((a) => a.id === "goo-open")).toHaveLength(1);

      // Case 2: concurrent accounts/update during OAuth reconnect check must NOT be clobbered.
      env.closedVault.put({ grantId: "goo-edit", label: "Google Edit", provider: "google-oauth", secret: oauthSecret("google", "edit") });
      const rev2 = env.manager.list().accounts.find((a) => a.id === "goo-edit")!.revision;
      const start2 = await runAction(
        env.manager,
        "oauth/google/start",
        { account: "goo-edit", revision: rev2 },
        OPERATOR,
        { googleRedirectUri: "https://host.tailnet.invalid:45874/oauth/google/callback" },
      );
      expect(start2.status).toBe(200);
      onCheckHook = () => {
        env.manager.update("goo-edit", {
          revision: rev2,
          label: "Google Edit",
          display_name: "Updated Desk",
          send_as: "edit@studio.invalid",
          labels: ["Priority"],
        }, OPERATOR);
      };
      const res2 = await env.manager.completeGoogleOAuth({ state: String(start2.body.state), code: "synthetic-code-2" }, OPERATOR);
      expect(res2.connected).toBe(false);
      const afterEdit = env.manager.list().accounts.find((a) => a.id === "goo-edit")!;
      expect(afterEdit.display_name).toBe("Updated Desk");
      expect(afterEdit.labels).toEqual(["Priority"]);
    } finally {
      env.closeAll();
    }
  });
});

describe("Separately verified Email Manager enrollment and scoped CRUD gateway", () => {
  it("prevents self-declared escalation on identity.sock and requires verified peer enrollment on email-manager-identity.sock", async () => {
    const authority = new AgentIdentityAuthority({ signingKey: randomBytes(32) });
    const nodeIdentity = { identifyLocal: async () => ({ nodeId: "node-server-1" }) };
    const { publicKey } = generateKeyPairSync("ed25519");
    const pubDer = publicKey.export({ type: "spki", format: "der" }).toString("base64url");

    const genericHandler = new AgentIdentityRegistrationHandler({ authority, nodeIdentity });
    // Self-declared role/scopes on generic identity.sock are rejected.
    const spoofed = await genericHandler.handle(new Request("http://localhost/identity", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ run_id: "email-manager", public_key: pubDer, role: "email_manager", scopes: EMAIL_MANAGER_SCOPES }),
    }));
    expect(spoofed.status).toBe(401);

    // Even using run_id: "email-manager" on generic identity.sock yields only role: "agent".
    const normalResp = await genericHandler.handle(new Request("http://localhost/identity", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ run_id: "email-manager", public_key: pubDer }),
    }));
    expect(normalResp.status).toBe(200);
    const normalBody = (await normalResp.json()) as { token: string };

    // Dedicated Email Manager enrollment fails closed on unverified allowedPeerUids (H1) or short secret (H2),
    // rejects wrong/missing credentials, rate-limits brute force, and issues elevated token only when verified.
    expect(() => new EmailManagerIdentityRegistrationHandler({
      authority,
      nodeIdentity,
      policy: { enabled: true, principalId: "email-manager", allowedPeerUids: [1001] },
      enrollmentSecret: TEST_ENROLLMENT_VALUE,
    })).toThrow("peer verifier");
    expect(() => new EmailManagerIdentityRegistrationHandler({
      authority,
      nodeIdentity,
      policy: { enabled: true, principalId: "email-manager" },
      enrollmentSecret: "too-short",
    })).toThrow("at least 32");

    const auditEvents: GatewayAuditEvent[] = [];
    const emHandler = new EmailManagerIdentityRegistrationHandler({
      authority,
      nodeIdentity,
      policy: { enabled: true, principalId: "email-manager" },
      enrollmentSecret: TEST_ENROLLMENT_VALUE,
      audit: (event) => { auditEvents.push(event); },
    });

    const noAuth = await emHandler.handle(new Request("http://localhost/identity", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ run_id: "em-run-1", public_key: pubDer }),
    }));
    expect(noAuth.status).toBe(401);

    const wrongAuth = await emHandler.handle(new Request("http://localhost/identity", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer wrong-value" },
      body: JSON.stringify({ run_id: "em-run-1", public_key: pubDer }),
    }));
    expect(wrongAuth.status).toBe(401);

    const okResp = await emHandler.handle(new Request("http://localhost/identity", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TEST_ENROLLMENT_VALUE}` },
      body: JSON.stringify({ run_id: "em-run-1", public_key: pubDer }),
    }));
    expect(okResp.status).toBe(200);
    const okBody = (await okResp.json()) as { token: string; role: string; principal: string; scopes: string[] };
    expect(okBody.role).toBe("email_manager");
    expect(okBody.principal).toBe("email-manager");
    expect(okBody.scopes).toContain("messages:delete_permanent");
    expect(auditEvents.map((e) => e.action)).toEqual([
      "email_manager.identity.refused.credential",
      "email_manager.identity.refused.credential",
      "email_manager.identity.issued",
    ]);
    expect(normalBody.token).not.toBe(okBody.token);

    // Repeated failed attempts hit 429 rate limit and cap refusal audit entries (H2).
    const throttledEvents: GatewayAuditEvent[] = [];
    const throttledHandler = new EmailManagerIdentityRegistrationHandler({
      authority,
      nodeIdentity,
      policy: { enabled: true, principalId: "email-manager" },
      enrollmentSecret: TEST_ENROLLMENT_VALUE,
      audit: (event) => { throttledEvents.push(event); },
    });
    for (let i = 0; i < 10; i += 1) {
      const r = await throttledHandler.handle(new Request("http://localhost/identity", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer wrong" },
        body: JSON.stringify({ run_id: "em-run-x", public_key: pubDer }),
      }));
      expect(r.status).toBe(401);
    }
    const rateLimited = await throttledHandler.handle(new Request("http://localhost/identity", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TEST_ENROLLMENT_VALUE}` },
      body: JSON.stringify({ run_id: "em-run-x", public_key: pubDer }),
    }));
    expect(rateLimited.status).toBe(429);
    expect(throttledEvents).toHaveLength(5);
  });

  it("enforces Email Manager CRUD scopes across connected accounts, keeps generic agents restricted, preserves outbound rules, and revokes immediately on disconnect", async () => {
    const openProvider = fakeProvider("open-acct", "Open");
    const closedProvider = fakeProvider("closed-acct", "Closed");
    const auditEvents: GatewayAuditEvent[] = [];
    const gateway = new HostMailGateway({
      providers: [openProvider],
      connectedProviders: [openProvider, closedProvider],
      emailManagerPolicy: { enabled: true, principalId: "email-manager" },
      listConnectedAccounts: () => [
        { grant_id: "open-acct", label: "Open", address: "open@studio.invalid", provider: "google", display_name: "Open", send_as: "open@studio.invalid", labels: [], state: "works", last_sync_at: null },
        { grant_id: "closed-acct", label: "Closed", address: "closed@studio.invalid", provider: "google", display_name: "Closed", send_as: "closed@studio.invalid", labels: ["VIP"], state: "works", last_sync_at: null },
      ],
      circuitBreaker: new MailCircuitBreaker(),
      audit: (event) => { auditEvents.push(event); },
    });

    const genericPrincipal: AgentPrincipal = {
      tokenId: "tok-agent",
      runId: "email-manager", // Self-declared runId must NOT elevate!
      nodeId: "node-1",
      expiresAt: "2027-01-03T00:00:00Z",
      role: "agent",
    };
    const emPrincipal: AgentPrincipal = {
      tokenId: "tok-em",
      runId: "em-run-1",
      nodeId: "node-1",
      expiresAt: "2027-01-03T00:00:00Z",
      role: "email_manager",
      principalName: "email-manager",
      scopes: [...EMAIL_MANAGER_SCOPES],
    };
    const limitedEmPrincipal: AgentPrincipal = {
      ...emPrincipal,
      tokenId: "tok-em-limited",
      scopes: ["accounts:list", "messages:read"],
    };

    // Generic agent cannot list accounts, access closed-acct, edit flags, update drafts, rename folders, or permanently delete.
    await expect(gateway.callTool(genericPrincipal, "accounts", { action: "list" })).rejects.toThrow("email manager scope");
    await expect(gateway.callTool(genericPrincipal, "messages", { action: "search", grant_id: "closed-acct" })).rejects.toThrow("not found");
    await expect(gateway.callTool(genericPrincipal, "messages", { action: "update", grant_id: "open-acct", message_ref: "msg_v1_sample", add_flags: ["\\Seen"] })).rejects.toThrow("email manager scope");
    await expect(gateway.callTool(genericPrincipal, "messages", { action: "delete_permanent", grant_id: "open-acct", folder: "INBOX", message_ref: "msg_v1_sample" })).rejects.toThrow("email manager scope");
    await expect(gateway.callTool(genericPrincipal, "send", { action: "update_draft", grant_id: "open-acct", message_ref: "msg_v1_draft_1", to: ["a@partner.invalid"], subject: "S", body: "B" })).rejects.toThrow("email manager scope");
    await expect(gateway.callTool(genericPrincipal, "folders", { action: "update", grant_id: "open-acct", folder: "Projects", destination: "Archive2027" })).rejects.toThrow("email manager scope");

    // Limited Email Manager cannot permanently delete without messages:delete_permanent scope.
    await expect(gateway.callTool(limitedEmPrincipal, "messages", { action: "delete_permanent", grant_id: "closed-acct", folder: "INBOX", message_ref: "msg_v1_sample" })).rejects.toThrow("email manager scope");
    // Email Manager tokens cannot bypass scopes to invoke magic_link or attachments (H3).
    await expect(gateway.callTool(emPrincipal, "magic_link", { action: "claim", grant_id: "open-acct" })).rejects.toThrow("outside the email manager scope");
    await expect(gateway.callTool(emPrincipal, "attachments", { action: "download", grant_id: "open-acct", message_ref: "msg_v1_sample", attachment_ref: "att-1" })).rejects.toThrow("outside the email manager scope");

    // Full Email Manager lists all connected accounts (including closed-acct) and performs full audited CRUD.
    const listed = await gateway.callTool(emPrincipal, "accounts", { action: "list" });
    expect((listed.accounts as Array<{ grant_id: string }>).map((a) => a.grant_id)).toEqual(["open-acct", "closed-acct"]);

    const renamed = await gateway.callTool(emPrincipal, "folders", { action: "update", grant_id: "closed-acct", folder: "Projects", destination: "Projects/2027" });
    expect(renamed).toMatchObject({ action: "update", grant_id: "closed-acct", from_folder: "Projects", folder: "Projects/2027" });

    // Rejects disallowed flag (\Deleted) on messages.update.
    await expect(gateway.callTool(emPrincipal, "messages", {
      action: "update", grant_id: "closed-acct", folder: "INBOX", message_ref: "msg_v1_sample", add_flags: ["\\Deleted"],
    })).rejects.toThrow("flags may be edited");

    const flagged = await gateway.callTool(emPrincipal, "messages", {
      action: "update", grant_id: "closed-acct", folder: "INBOX", message_ref: "msg_v1_sample", add_flags: ["\\Flagged"], remove_flags: ["\\Seen"],
    });
    expect(flagged).toMatchObject({ action: "update", add_flags: ["\\Flagged"], remove_flags: ["\\Seen"] });

    const draft = await gateway.callTool(emPrincipal, "send", {
      action: "draft", grant_id: "closed-acct", to: ["client@partner.invalid"], subject: "Hello", body: "Draft 1",
    });
    expect(draft).toMatchObject({ action: "draft", draft_ref: "msg_v1_draft_1" });

    const updatedDraft = await gateway.callTool(emPrincipal, "send", {
      action: "update_draft", grant_id: "closed-acct", folder: "Drafts", message_ref: "msg_v1_draft_1",
      to: ["client@partner.invalid"], subject: "Hello v2", body: "Draft 2",
    });
    expect(updatedDraft).toMatchObject({ action: "update_draft", draft_ref: "msg_v1_draft_2" });

    // Outbound rules still apply to Email Manager (missing idempotency_key refused).
    await expect(gateway.callTool(emPrincipal, "send", {
      action: "new", grant_id: "closed-acct", to: ["client@partner.invalid"], subject: "Hi", body: "Body",
    })).rejects.toThrow("idempotency_key");

    const sent = await gateway.callTool(emPrincipal, "send", {
      action: "new", grant_id: "closed-acct", idempotency_key: "em-send-001", to: ["client@partner.invalid"], subject: "Hi", body: "Body",
    });
    expect(sent).toMatchObject({ action: "new", success: true });

    // Permanent delete requires explicit folder + exact message_ref.
    await expect(gateway.callTool(emPrincipal, "messages", {
      action: "delete_permanent", grant_id: "closed-acct", message_ref: "msg_v1_sample",
    })).rejects.toThrow("folder is required");
    const deleted = await gateway.callTool(emPrincipal, "messages", {
      action: "delete_permanent", grant_id: "closed-acct", folder: "INBOX", message_ref: "msg_v1_sample",
    });
    expect(deleted).toMatchObject({ action: "delete_permanent", grant_id: "closed-acct", folder: "INBOX", message_ref: "msg_v1_sample", deleted: true });

    // Immediate revocation on disconnect invalidates stale grant handles and hides account from accounts/list.
    gateway.disconnect("closed-acct");
    const listedAfter = await gateway.callTool(emPrincipal, "accounts", { action: "list" });
    expect((listedAfter.accounts as Array<{ grant_id: string }>).map((a) => a.grant_id)).toEqual(["open-acct"]);
    await expect(gateway.callTool(emPrincipal, "messages", { action: "search", grant_id: "closed-acct" })).rejects.toThrow("not found");

    expect(auditEvents.some((e) => e.action === "messages.delete_permanent" && e.grantId === "closed-acct")).toBe(true);
    expect(auditEvents.some((e) => e.action === "messages.update" && e.grantId === "closed-acct")).toBe(true);
    expect(auditEvents.some((e) => e.action === "send.update_draft" && e.grantId === "closed-acct")).toBe(true);
    expect(auditEvents.some((e) => e.action === "folders.update" && e.grantId === "closed-acct")).toBe(true);
  });

  it("advertises accounts tool over MCP only to verified Email Manager tokens and keeps /#launchpad assets clean", async () => {
    const authority = new AgentIdentityAuthority({ signingKey: randomBytes(32) });
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const openProvider = fakeProvider("open-acct", "Open");
    const gateway = new HostMailGateway({
      providers: [openProvider],
      emailManagerPolicy: { enabled: true, principalId: "email-manager" },
      audit: () => undefined,
    });
    const handler = new GatewayMcpHandler({
      authority,
      gateway,
      tailnet: { identify: async () => ({ nodeId: "node-1" }) },
    });

    const listTools = async (token: string, nonce: string) => {
      const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }));
      const timestamp = new Date().toISOString();
      const proof = signAgentRequest(privateKey, { method: "POST", path: "/mcp", body, timestamp, nonce });
      const response = await handler.handle(new Request("http://100.64.0.1:45873/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Agent ${token}`,
          "x-agent-proof": proof,
          "x-agent-timestamp": timestamp,
          "x-agent-nonce": nonce,
        },
        body,
      }), "100.64.0.2");
      expect(response.status).toBe(200);
      const parsed = (await response.json()) as { result: { tools: Array<{ name: string }> } };
      return parsed.result.tools.map((t) => t.name);
    };

    const agentToken = authority.issue({ runId: "run-1", nodeId: "node-1", publicKey, lifetimeMs: 60_000 });
    const emToken = authority.issue({
      runId: "em-1", nodeId: "node-1", publicKey, lifetimeMs: 60_000,
      role: "email_manager", principalName: "email-manager", scopes: EMAIL_MANAGER_SCOPES,
    });

    const agentTools = await listTools(agentToken, "nonce-1");
    const emTools = await listTools(emToken, "nonce-2");
    expect(agentTools).not.toContain("accounts");
    expect(emTools).toContain("accounts");
    expect(emTools).not.toContain("magic_link");
    expect(emTools).not.toContain("attachments");

    // Verify /#launchpad mount contract & pinned static assets match exact reviewed SHA-256 hashes.
    expect(pageScript).toContain('location.hash === "#launchpad"');
    expect(pageScript).toContain("window.LaunchpadMail.mount");
    expect(pageScript).toContain("teardownLaunchpad");
    expect(pageHtml).not.toContain("data:,");
    expect(oauthCallbackHtml).not.toContain("data:,");
    expect(oauthCallbackHtml).toContain("/oauth-callback.js");
    expect(() => new Script(launchpadMailScript)).not.toThrow();
    expect(launchpadMailScript).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|localStorage|sessionStorage|console\./);
    expect(launchpadMailScriptSha256).toBe("37e804e736eb22d24bdbcc7347a637df2aa305563dd7ff7174bc8b317ff9a168");
    expect(launchpadMailStyleSha256).toBe("d0fc694c074ff645cd3cf159722afb2598bb4073a238bb4116593fc57404fe67");
    expect(createHash("sha256").update(launchpadMailScript).digest("hex")).toBe(launchpadMailScriptSha256);
    expect(createHash("sha256").update(launchpadMailStyle).digest("hex")).toBe(launchpadMailStyleSha256);
  });
});

describe("OperatorPageServer Launchpad assets and OAuth callback over HTTPS", () => {
  it("serves pinned Launchpad assets, enforces passkey confirmation on accounts/update and accounts/remove, and completes Google OAuth callback without reflecting query params", async () => {
    const dir = makeTempDir("mail-op-https-");
    const name = "mail.tailnet.invalid";
    const origin = `https://${name}:45874`;
    const cert = testCertificate(name);
    const phone = new SoftwarePasskey();
    const key = randomBytes(32);
    const vault = new CredentialVault({ databasePath: join(dir, "vault.sqlite"), masterKey: key });
    const closedVault = new CredentialVault({ databasePath: join(dir, "closed.sqlite"), masterKey: key });
    const store = openAccountStore(join(dir, "accounts.sqlite"));
    const files = pageFiles(dir);
    writeFileSync(files.certificatePath, cert.cert);
    writeFileSync(files.keyPath, cert.key);
    writeFileSync(files.settingsPath, JSON.stringify({
      origin,
      word: "blue heron",
      owner: "1001",
      passkeys: [{
        id: phone.id,
        public_key: phone.create("x", origin).public_key,
        name: "Phone",
        added_at: "2027-01-02T10:00:00.000Z",
      }],
    } satisfies PageSettings));

    vault.put({
      grantId: "studio",
      label: "Studio",
      provider: "imap-smtp",
      secret: passwordSecret("hello", {
        sendAsOptions: ["hello@studio.invalid", "desk@studio.invalid"],
      }),
    });

    const manager = new AccountManager({
      vault,
      connections: new VaultMailboxConnectionSource({ vault, other: closedVault }),
      closed: { vault: closedVault, connections: new VaultMailboxConnectionSource({ vault: closedVault, other: vault }) },
      store,
      emailManagerEnabled: true,
      oauthProviders: {
        google: { clientId: "synthetic-google-cid", clientSecret: "synthetic-google-csec" },
      },
      audit: () => undefined,
      check: async () => "works",
      sync: async () => "works",
      fetch: async () => Response.json({
        access_token: "SYNTHETIC-GOO-ACCESS",
        refresh_token: "SYNTHETIC-GOO-REFRESH",
        expires_in: 3600,
      }),
      resolve: async () => ["203.0.113.10"],
    });

    let person: { nodeId: string; userId: string; device: string; person: string } | undefined = {
      nodeId: "node-phone",
      userId: "1001",
      device: "phone",
      person: "owner@studio.invalid",
    };
    const desk = new OperatorDesk();
    const server = new OperatorPageServer({
      manager,
      desk,
      host: "127.0.0.1",
      ...files,
      port: 0,
      tailnet: {
        identifyPerson: async () => { if (!person) throw new Error("tagged"); return person; },
        identifyLocal: async () => ({ nodeId: "node-server" }),
        isPeer: () => true,
      },
      audit: () => undefined,
    });
    const port = await server.start();

    const send = (method: string, path: string, body?: unknown, headers: Record<string, string | undefined> = {}) =>
      new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; text: string; body: Record<string, any> }>((resolve, reject) => {
        const all = {
          host: `${name}:45874`,
          ...(method === "POST" ? { origin, "content-type": "application/json" } : {}),
          ...headers,
        };
        const req = httpsRequest({
          host: "127.0.0.1",
          localAddress: "127.0.0.2",
          port,
          path,
          method,
          ca: cert.cert,
          servername: name,
          agent: false,
          headers: Object.fromEntries(Object.entries(all).filter((entry): entry is [string, string] => entry[1] !== undefined)),
        }, (res) => {
          let text = "";
          res.setEncoding("utf8").on("data", (chunk: string) => { text += chunk; }).on("end", () => {
            let parsed: Record<string, any> = {};
            try { parsed = JSON.parse(text) as Record<string, any>; } catch { /* static asset */ }
            resolve({ status: res.statusCode ?? 0, headers: res.headers, text, body: parsed });
          });
        });
        req.once("error", reject);
        req.end(body === undefined ? undefined : JSON.stringify(body));
      });

    try {
      // Static assets served with strict security headers and exact reviewed SHA-256 bytes.
      const jsResp = await send("GET", "/launchpad-mail.js");
      expect(jsResp.status).toBe(200);
      expect(jsResp.headers["x-frame-options"]).toBe("DENY");
      expect(createHash("sha256").update(jsResp.text).digest("hex"))
        .toBe("37e804e736eb22d24bdbcc7347a637df2aa305563dd7ff7174bc8b317ff9a168");

      const cssResp = await send("GET", "/launchpad-mail.css");
      expect(cssResp.status).toBe(200);
      expect(createHash("sha256").update(cssResp.text).digest("hex"))
        .toBe("d0fc694c074ff645cd3cf159722afb2598bb4073a238bb4116593fc57404fe67");

      const cbJsResp = await send("GET", "/oauth-callback.js");
      expect(cbJsResp.status).toBe(200);

      const faviconResp = await send("GET", "/favicon.ico");
      expect(faviconResp.status).toBe(204);
      expect(faviconResp.headers["content-security-policy"]).toContain("img-src 'self'");

      // Sign in with passkey.
      const challengeResp = await send("POST", "/api/sign-in/request", {});
      const signInResp = await send("POST", "/api/sign-in", phone.get(challengeResp.body.challenge as string, origin));
      expect(signInResp.status).toBe(200);
      const cookie = String(signInResp.headers["set-cookie"]).split(";")[0]!;
      const pageToken = String(signInResp.body.page_token);
      const sessionHeaders = { cookie, "x-page-token": pageToken };

      // accounts/sync works without re-confirming passkey and returns Design B fields.
      const syncResp = await send("POST", "/api/do/accounts/sync", { input: { account: "studio" } }, sessionHeaders);
      expect(syncResp.status).toBe(200);
      expect(syncResp.body.synced).toBe(true);
      const rev = String(syncResp.body.accounts[0].revision);

      // accounts/update requires passkey re-confirmation.
      const updateInput = {
        account: "studio",
        revision: rev,
        label: "Studio Updated",
        display_name: "Studio Desk",
        send_as: "desk@studio.invalid",
        labels: ["Ops"],
      };
      const unconfirmedUpdate = await send("POST", "/api/do/accounts/update", { input: updateInput }, sessionHeaders);
      expect(unconfirmedUpdate.status).toBe(403);

      const confirmChallenge = await send("POST", "/api/confirm/request", { action: "accounts/update", input: updateInput }, sessionHeaders);
      const confirmedUpdate = await send(
        "POST",
        "/api/do/accounts/update",
        { input: updateInput, confirm: phone.get(confirmChallenge.body.challenge as string, origin) },
        sessionHeaders,
      );
      expect(confirmedUpdate.status).toBe(200);
      expect(confirmedUpdate.body.accounts[0].display_name).toBe("Studio Desk");

      // Google OAuth start requires passkey confirmation; callback completes without reflecting query params.
      const googleInput = { label: "Google Studio", address: "studio@google.invalid" };
      const googleConfirm = await send("POST", "/api/confirm/request", { action: "oauth/google/start", input: googleInput }, sessionHeaders);
      const googleStart = await send(
        "POST",
        "/api/do/oauth/google/start",
        { input: googleInput, confirm: phone.get(googleConfirm.body.challenge as string, origin) },
        sessionHeaders,
      );
      expect(googleStart.status).toBe(200);
      const oauthState = String(googleStart.body.state);

      // Non-owner peer is rejected at /oauth/google/callback.
      const savedPerson = person;
      person = { ...savedPerson, userId: "2002" };
      const foreignCb = await send("GET", `/oauth/google/callback?state=${encodeURIComponent(oauthState)}&code=synthetic-code`);
      expect(foreignCb.status).toBe(403);
      person = savedPerson;

      // Unknown-state callback with XSS-like error param never reflects parameters into HTML.
      const errorCbResp = await send(
        "GET",
        "/oauth/google/callback?state=bogus-state&error=%3Cscript%3Ealert(1)%3C/script%3E",
      );
      expect(errorCbResp.status).toBe(200);
      expect(errorCbResp.text).not.toContain("<script>alert(1)");

      // Owner peer completes callback; HTML reflects no query params or tokens.
      const callbackResp = await send(
        "GET",
        `/oauth/google/callback?state=${encodeURIComponent(oauthState)}&code=synthetic-code`,
      );
      expect(callbackResp.status).toBe(200);
      expect(callbackResp.text).not.toContain("synthetic-code");
      expect(callbackResp.text).not.toContain("SYNTHETIC-GOO");

      const oauthStatus = await send("POST", "/api/do/oauth/google/status", { input: { state: oauthState } }, sessionHeaders);
      expect(oauthStatus.status).toBe(200);
      expect(oauthStatus.body.connected).toBe(true);
    } finally {
      await server.stop();
      store.close();
      vault.close();
      closedVault.close();
    }
  });
});

describe("ImapSmtpProvider Email Manager CRUD operations", () => {
  function mockImapClient(uidValidity = 42n) {
    const mailboxes: ListResponse[] = [
      { path: "INBOX", pathAsListed: "INBOX", name: "INBOX", delimiter: "/", parent: [], parentPath: "", flags: new Set(["\\Inbox"]), listed: true, subscribed: true, specialUse: "\\Inbox" },
      { path: "Drafts", pathAsListed: "Drafts", name: "Drafts", delimiter: "/", parent: [], parentPath: "", flags: new Set(["\\Drafts"]), listed: true, subscribed: true, specialUse: "\\Drafts" },
      { path: "Container", pathAsListed: "Container", name: "Container", delimiter: "/", parent: [], parentPath: "", flags: new Set(), listed: true, subscribed: true },
      { path: "Container/Archive", pathAsListed: "Container/Archive", name: "Archive", delimiter: "/", parent: ["Container"], parentPath: "Container", flags: new Set(["\\Archive"]), listed: true, subscribed: true, specialUse: "\\Archive" },
      { path: "Projects", pathAsListed: "Projects", name: "Projects", delimiter: "/", parent: [], parentPath: "", flags: new Set(), listed: true, subscribed: true },
    ];
    vi.spyOn(ImapFlow.prototype, "connect").mockImplementation(async function (this: ImapFlow) {
      this.capabilities.set("IMAP4rev1", true);
      this.capabilities.set("NAMESPACE", true);
      Object.assign(this, {
        namespace: { prefix: "", delimiter: "/" },
        mailbox: { uidValidity },
        async exec(command: string, _attributes: unknown, options: { untagged: Record<string, (reply: unknown) => Promise<void>> }) {
          if (command === "NAMESPACE") {
            await options.untagged.NAMESPACE?.({
              attributes: [[[{ type: "STRING", value: "" }, { type: "STRING", value: "/" }]], null, null],
            });
          }
          return { next: () => undefined };
        },
      });
    });
    vi.spyOn(ImapFlow.prototype, "logout").mockResolvedValue(undefined);
    vi.spyOn(ImapFlow.prototype, "close").mockImplementation(() => undefined);
    vi.spyOn(ImapFlow.prototype, "list").mockResolvedValue(mailboxes);
    vi.spyOn(ImapFlow.prototype, "getMailboxLock").mockResolvedValue({ path: "INBOX", release: () => undefined });
    const fetchOne = vi.spyOn(ImapFlow.prototype, "fetchOne").mockResolvedValue({ uid: 7, flags: new Set(["\\Draft"]) } as never);
    const flagsAdd = vi.spyOn(ImapFlow.prototype, "messageFlagsAdd").mockResolvedValue(true);
    const flagsRemove = vi.spyOn(ImapFlow.prototype, "messageFlagsRemove").mockResolvedValue(true);
    const append = vi.spyOn(ImapFlow.prototype, "append").mockResolvedValue({ destination: "Drafts", uid: 9, uidValidity } as never);
    const del = vi.spyOn(ImapFlow.prototype, "messageDelete").mockResolvedValue(true);
    const rename = vi.spyOn(ImapFlow.prototype, "mailboxRename").mockResolvedValue({ path: "Projects", newPath: "Projects/2027" } as never);
    const provider = new ImapSmtpProvider({
      grant: { grantId: "em-test", label: "Studio", provider: "google-oauth" },
      connections: {
        getConnection: async () => ({
          mailboxAddress: "hello@studio.invalid",
          displayName: "Studio Desk",
          sendAs: "desk@studio.invalid",
          username: "hello@studio.invalid",
          accessToken: "synthetic-token",
          imap: { host: "localhost", port: 143, secure: false },
          smtp: { host: "localhost", port: 25, secure: false },
        }),
      },
    });
    const ref = (folder: string, uid = 7, validity = uidValidity) =>
      `imap1:${Buffer.from(JSON.stringify({ version: 1, folder, uidValidity: validity.toString(), uid }), "utf8").toString("base64url")}`;
    return { provider, fetchOne, flagsAdd, flagsRemove, append, del, rename, ref };
  }

  it("renames ordinary folders while refusing system folders, parent folders containing system folders, and password providers", async () => {
    const { provider, rename } = mockImapClient();
    await expect(provider.renameFolder({ fromFolder: "INBOX", toFolder: "Primary" })).rejects.toThrow("System folders cannot be renamed");
    await expect(provider.renameFolder({ fromFolder: "Drafts", toFolder: "MyDrafts" })).rejects.toThrow("System folders cannot be renamed");
    await expect(provider.renameFolder({ fromFolder: "Container", toFolder: "Container2" })).rejects.toThrow("containing system folders");
    await expect(provider.renameFolder({ fromFolder: "Projects", toFolder: "Projects/2027" })).resolves.toEqual({
      fromFolder: "Projects",
      toFolder: "Projects/2027",
    });
    expect(rename).toHaveBeenCalledWith("Projects", "Projects/2027");

    // RFC 6154 LIST RETURN (SPECIAL-USE) blocks renaming a system folder even when plain LIST omits specialUse.
    vi.restoreAllMocks();
    vi.spyOn(ImapFlow.prototype, "connect").mockImplementation(async function (this: ImapFlow) {
      this.capabilities.set("IMAP4rev1", true);
      this.capabilities.set("NAMESPACE", true);
      this.capabilities.set("SPECIAL-USE", true);
      Object.assign(this, {
        namespace: { prefix: "", delimiter: "/" },
        async exec(command: string, attributes: unknown, options: { untagged: Record<string, (reply: unknown) => Promise<void>> }) {
          if (command === "NAMESPACE") {
            await options.untagged.NAMESPACE?.({
              attributes: [[[{ type: "STRING", value: "" }, { type: "STRING", value: "/" }]], null, null],
            });
          } else if (command === "LIST" && Array.isArray(attributes)) {
            await options.untagged.LIST?.({
              attributes: [[{ value: "\\Sent" }], { value: "/" }, { value: "Sent Items" }],
            });
          }
          return { next: () => undefined };
        },
      });
    });
    vi.spyOn(ImapFlow.prototype, "logout").mockResolvedValue(undefined);
    vi.spyOn(ImapFlow.prototype, "close").mockImplementation(() => undefined);
    vi.spyOn(ImapFlow.prototype, "list").mockResolvedValue([
      { path: "Sent Items", pathAsListed: "Sent Items", name: "Sent Items", delimiter: "/", parent: [], parentPath: "", flags: new Set(), listed: true, subscribed: true },
    ]);
    const rfcRename = vi.spyOn(ImapFlow.prototype, "mailboxRename");
    const rfcProvider = new ImapSmtpProvider({
      grant: { grantId: "em-rfc6154", label: "RFC6154", provider: "google-oauth" },
      connections: {
        getConnection: async () => ({
          mailboxAddress: "hello@studio.invalid",
          username: "hello@studio.invalid",
          accessToken: "synthetic-token",
          imap: { host: "localhost", port: 143, secure: false },
          smtp: { host: "localhost", port: 25, secure: false },
        }),
      },
    });
    await expect(rfcProvider.renameFolder({ fromFolder: "Sent Items", toFolder: "Old Sent" })).rejects.toThrow("System folders cannot be renamed");
    expect(rfcRename).not.toHaveBeenCalled();

    const pwProvider = new ImapSmtpProvider({
      grant: { grantId: "pw", label: "PW", provider: "imap-smtp" },
      connections: { getConnection: async () => { throw new Error("should not connect"); } },
    });
    await expect(pwProvider.renameFolder({ fromFolder: "Projects", toFolder: "Archive" })).rejects.toThrow("Renaming folders is not supported");
  });

  it("updates allowed flags, replaces drafts append-before-delete with displayName + sendAs, and checks UIDVALIDITY before permanentDelete", async () => {
    const { provider, fetchOne, flagsAdd, flagsRemove, append, del, ref } = mockImapClient(42n);

    // updateFlags adds/removes allowlisted flags and rejects \Deleted.
    await expect(provider.updateFlags({
      folder: "INBOX",
      messageRef: ref("INBOX", 7),
      addFlags: ["\\Deleted" as "\\Seen"],
      removeFlags: [],
    })).rejects.toThrow("flags may be edited");
    await provider.updateFlags({
      folder: "INBOX",
      messageRef: ref("INBOX", 7),
      addFlags: ["\\Flagged"],
      removeFlags: ["\\Seen"],
    });
    expect(flagsAdd).toHaveBeenCalledWith(7, ["\\Flagged"], { uid: true });
    expect(flagsRemove).toHaveBeenCalledWith(7, ["\\Seen"], { uid: true });

    // updateDraft refuses non-Drafts folders and non-\Draft messages (including zero-flag messages).
    await expect(provider.updateDraft({
      folder: "INBOX",
      messageRef: ref("INBOX", 7),
      to: ["client@partner.invalid"],
      cc: [],
      bcc: [],
      subject: "Hello",
      text: "Body",
    })).rejects.toThrow("Drafts folder");
    fetchOne.mockResolvedValueOnce({ uid: 7, flags: new Set() } as never);
    await expect(provider.updateDraft({
      folder: "Drafts",
      messageRef: ref("Drafts", 7),
      to: ["client@partner.invalid"],
      cc: [],
      bcc: [],
      subject: "Hello",
      text: "Body",
    })).rejects.toThrow("Only draft messages can be updated");
    const updated = await provider.updateDraft({
      folder: "Drafts",
      messageRef: ref("Drafts", 7),
      to: ["client@partner.invalid"],
      cc: [],
      bcc: [],
      subject: "Hello v2",
      text: "Body v2",
    });
    expect(updated.folder).toBe("Drafts");
    expect(append).toHaveBeenCalledTimes(1);
    const rawDraft = String(append.mock.calls[0]?.[1] ?? "");
    expect(rawDraft).toContain("From: Studio Desk <desk@studio.invalid>");
    expect(del).toHaveBeenCalledWith(7, { uid: true });

    // updateDraft supports omitted folder on Gmail/localized Drafts folders.
    const gmailProvider = new ImapSmtpProvider({
      grant: { grantId: "em-gmail", label: "Gmail", provider: "google-oauth" },
      connections: {
        getConnection: async () => ({
          mailboxAddress: "hello@studio.invalid",
          username: "hello@studio.invalid",
          accessToken: "synthetic-token",
          imap: { host: "localhost", port: 143, secure: false },
          smtp: { host: "localhost", port: 25, secure: false },
        }),
      },
    });
    vi.spyOn(ImapFlow.prototype, "list").mockResolvedValueOnce([
      { path: "INBOX", pathAsListed: "INBOX", name: "INBOX", delimiter: "/", parent: [], parentPath: "", flags: new Set(["\\Inbox"]), listed: true, subscribed: true, specialUse: "\\Inbox" },
      { path: "[Gmail]/Drafts", pathAsListed: "[Gmail]/Drafts", name: "Drafts", delimiter: "/", parent: ["[Gmail]"], parentPath: "[Gmail]", flags: new Set(["\\Drafts"]), listed: true, subscribed: true, specialUse: "\\Drafts" },
    ]);
    const gmailUpdated = await gmailProvider.updateDraft({
      folder: "",
      messageRef: ref("[Gmail]/Drafts", 7),
      to: ["client@partner.invalid"],
      cc: [],
      bcc: [],
      subject: "Gmail draft",
      text: "Body",
    });
    expect(gmailUpdated.folder).toBe("[Gmail]/Drafts");

    // permanentDelete refuses stale UIDVALIDITY and deletes exact UID when matching.
    await expect(provider.permanentDelete({
      folder: "INBOX",
      messageRef: ref("INBOX", 7, 99n),
    })).rejects.toThrow("message reference expired");
    const deleted = await provider.permanentDelete({
      folder: "INBOX",
      messageRef: ref("INBOX", 7, 42n),
    });
    expect(deleted).toEqual({ folder: "INBOX", messageRef: ref("INBOX", 7, 42n), deleted: true });
  });

  it("propagates failed sign-out confirmation in launchpadSignOut while clearing local page state", async () => {
    let mountedSignOut: (() => Promise<void>) | undefined;
    let cleanupCalled = 0;
    let welcomeCalls = 0;
    const makeEl = (tag: string) => ({
      tag,
      children: [] as unknown[],
      append(...nodes: unknown[]) { this.children.push(...nodes); },
      replaceChildren(...nodes: unknown[]) { this.children = [...nodes]; },
      addEventListener() {},
      setAttribute() {},
      remove() {},
    });
    const main = makeEl("main");
    const status = makeEl("div");
    const head = makeEl("head");
    const body = makeEl("body");
    const sandbox = {
      document: {
        getElementById: (id: string) => (id === "main" ? main : status),
        createElement: makeEl,
        querySelector: () => null,
        head,
        body,
      },
      window: {
        addEventListener() {},
        removeEventListener() {},
        LaunchpadMail: {
          mount: (opts: { signOut: () => Promise<void> }) => {
            mountedSignOut = opts.signOut;
            return () => { cleanupCalled += 1; };
          },
        },
      },
      location: { hash: "#launchpad", origin: "https://mail.tailnet.invalid:45874", reload() {} },
      fetch: async (url: string) => {
        if (url === "/api/welcome") {
          welcomeCalls += 1;
          return { ok: true, status: 200, json: async () => ({ signed_in: true, passkeys: true, word: "blue heron" }) };
        }
        if (url === "/api/sign-out") {
          return { ok: false, status: 503, json: async () => ({ problem: "internal", text: "Sign-out failed." }) };
        }
        return { ok: true, status: 200, json: async () => ({}) };
      },
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      Intl,
    };
    runInNewContext(pageScript, sandbox);
    for (let i = 0; i < 10 && !mountedSignOut; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(mountedSignOut).toBeTypeOf("function");
    expect(welcomeCalls).toBe(1);
    await expect(mountedSignOut!()).rejects.toMatchObject({ problem: "internal" });
    expect(cleanupCalled).toBe(1);
    // Must not overwrite the Launchpad sign-out warning with welcome() on unconfirmed sign-out.
    expect(welcomeCalls).toBe(1);
  });

  it("returns typed cancelled error when a passkey prompt is dismissed and keeps classic bookmark copy accurate", async () => {
    let mountedCall: ((action: string, input: Record<string, unknown>) => Promise<unknown>) | undefined;
    const makeEl = (tag: string) => ({
      tag,
      children: [] as unknown[],
      append(...nodes: unknown[]) { this.children.push(...nodes); },
      replaceChildren(...nodes: unknown[]) { this.children = [...nodes]; },
      addEventListener() {},
      setAttribute() {},
      remove() {},
    });
    const main = makeEl("main");
    const status = makeEl("div");
    const sandbox = {
      document: {
        getElementById: (id: string) => (id === "main" ? main : status),
        createElement: makeEl,
        querySelector: () => null,
        head: makeEl("head"),
        body: makeEl("body"),
      },
      window: {
        addEventListener() {},
        removeEventListener() {},
        LaunchpadMail: {
          mount: (opts: { call: (action: string, input: Record<string, unknown>) => Promise<unknown> }) => {
            mountedCall = opts.call;
            return () => undefined;
          },
        },
      },
      navigator: {
        credentials: {
          get: async () => { throw new Error("NotAllowedError"); },
        },
      },
      location: { hash: "#launchpad", origin: "https://mail.tailnet.invalid:45874", reload() {} },
      fetch: async (url: string) => {
        if (url === "/api/welcome") return { ok: true, status: 200, json: async () => ({ signed_in: true, passkeys: true, word: "blue heron" }) };
        if (url === "/api/confirm/request") return { ok: true, status: 200, json: async () => ({ challenge: "YWJj", rp_id: "mail.tailnet.invalid", passkeys: ["YWJj"] }) };
        return { ok: true, status: 200, json: async () => ({}) };
      },
      atob,
      btoa,
      Uint8Array,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      Intl,
    };
    runInNewContext(pageScript, sandbox);
    for (let i = 0; i < 10 && !mountedCall; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(mountedCall).toBeTypeOf("function");
    await expect(mountedCall!("accounts/remove", { account: "studio", revision: "rev-1" }))
      .rejects.toMatchObject({ problem: "cancelled" });
    expect(pageScript).toContain("Disconnect the account to end Email Manager access.");
    expect(pageScript).toContain("Sign-out could not be confirmed");
  });

  it("cleans up identity.sock on Email Manager socket startup failure and isolates socket permissions unless --email-manager-enrollment-by-directory is explicitly enabled", async () => {
    const dir = makeTempDir("mail-svc-id-");
    chmodSync(dir, 0o750);
    const runtimeDir = join(dir, "run");
    const emDir = join(dir, "em-run");
    mkdirSync(runtimeDir, { mode: 0o750 });
    mkdirSync(emDir, { mode: 0o750 });
    const secretFile = join(dir, "em-secret");
    writeFileSync(secretFile, `${TEST_ENROLLMENT_VALUE}\n`, { mode: 0o640 });
    const authority = new AgentIdentityAuthority({ signingKey: randomBytes(32) });
    const nodeIdentity = { identifyLocal: async () => ({ nodeId: "node-server-1" }) };
    const uid = process.getuid!();

    // Failing Email Manager socket bind cleans up already-started identity.sock (High #4).
    const identitySock = join(runtimeDir, "identity.sock");
    await expect(startIdentityServers({
      authority,
      nodeIdentity,
      identitySocketPath: identitySock,
      enrollmentByDirectory: true,
      emailManagerPolicy: { enabled: true, principalId: "email-manager" },
      emailManagerSocketPath: join(dir, "missing-dir", "em.sock"),
      emailManagerSecretFile: secretFile,
      secretOwnerUid: uid,
    })).rejects.toThrow();
    expect(existsSync(identitySock)).toBe(false);

    // Pre-existing regular file at emailManagerSocketPath is refused AND preserved untouched on cleanup.
    const existingFile = join(emDir, "do-not-delete.txt");
    writeFileSync(existingFile, "keep-me", { mode: 0o600 });
    await expect(startIdentityServers({
      authority,
      nodeIdentity,
      identitySocketPath: identitySock,
      enrollmentByDirectory: false,
      emailManagerPolicy: { enabled: true, principalId: "email-manager" },
      emailManagerSocketPath: existingFile,
      emailManagerSecretFile: secretFile,
      secretOwnerUid: uid,
    })).rejects.toThrow("non-socket file");
    expect(existsSync(existingFile)).toBe(true);
    expect(existsSync(identitySock)).toBe(false);

    // Rejects --email-manager-socket colliding with identity.sock.
    await expect(startIdentityServers({
      authority,
      nodeIdentity,
      identitySocketPath: identitySock,
      enrollmentByDirectory: false,
      emailManagerPolicy: { enabled: true, principalId: "email-manager" },
      emailManagerSocketPath: identitySock,
      emailManagerSecretFile: secretFile,
      secretOwnerUid: uid,
    })).rejects.toThrow("separate from identity.sock");

    // Default Email Manager socket stays 0600 even when generic enrollmentByDirectory is true.
    const emSock = join(emDir, "email-manager.sock");
    const startedDefault = await startIdentityServers({
      authority,
      nodeIdentity,
      identitySocketPath: identitySock,
      enrollmentByDirectory: true,
      emailManagerPolicy: { enabled: true, principalId: "email-manager" },
      emailManagerSocketPath: emSock,
      emailManagerSecretFile: secretFile,
      secretOwnerUid: uid,
    });
    try {
      expect(statSync(identitySock).mode & 0o777).toBe(0o666);
      expect(statSync(emSock).mode & 0o777).toBe(0o600);
    } finally {
      await startedDefault.stop();
    }

    // Explicit emailManagerEnrollmentByDirectory enables 0666 inside its dedicated directory (High #3).
    const startedByDir = await startIdentityServers({
      authority,
      nodeIdentity,
      identitySocketPath: identitySock,
      enrollmentByDirectory: false,
      emailManagerPolicy: { enabled: true, principalId: "email-manager" },
      emailManagerSocketPath: emSock,
      emailManagerSecretFile: secretFile,
      emailManagerEnrollmentByDirectory: true,
      secretOwnerUid: uid,
    });
    try {
      expect(statSync(identitySock).mode & 0o777).toBe(0o600);
      expect(statSync(emSock).mode & 0o777).toBe(0o666);
    } finally {
      await startedByDir.stop();
    }

    // Rejects --email-manager-enrollment-by-directory when Email Manager is disabled.
    await expect(startIdentityServers({
      authority,
      nodeIdentity,
      identitySocketPath: identitySock,
      enrollmentByDirectory: false,
      emailManagerEnrollmentByDirectory: true,
      secretOwnerUid: uid,
    })).rejects.toThrow("enabled: true");
  });
});
