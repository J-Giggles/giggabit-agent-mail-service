import { constants, createDecipheriv, generateKeyPairSync, privateDecrypt, type KeyObject } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import { HostMailGateway } from "./gateway.js";
import { messageForAgents } from "./mcp-handler.js";
import { ReadableRefusal, type MailMessageDetail, type MailMessageSummary, type MailboxProvider, type SkippedMessage } from "./provider.js";

const magicLinkPolicy = {
  rules: [
    {
      grantId: "mailbox-1",
      expectedSenders: ["login@example.invalid"],
      expectedHostnames: ["staging.example.invalid"],
    },
  ],
};

const weakRsaPublicKey = `-----BEGIN PUBLIC KEY-----
MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDob1iT881srvvUkGikGbV8Z57L
i16z/jqMJ7D6uayt+hhST+ETCo0RW8ouKV4cUoQcNMMhHNhE6DYCgZjY+LLd8sX8
Xf8MwFosctLoDHBI44RPew21p77yddM0zRbryJ4n0Ip+FMej0wy/v8+2ON4DRML+
GAn0c5wnv+93h4DZAwIDAQAB
-----END PUBLIC KEY-----`;

function decryptMagicLink(result: Record<string, unknown>, privateKey: KeyObject): string {
  const contentKey = privateDecrypt(
    { key: privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" },
    Buffer.from(result.encrypted_key as string, "base64"),
  );
  const decipher = createDecipheriv(
    "aes-256-gcm",
    contentKey,
    Buffer.from(result.iv as string, "base64"),
  );
  decipher.setAuthTag(Buffer.from(result.auth_tag as string, "base64"));
  return Buffer.concat([
    decipher.update(Buffer.from(result.ciphertext as string, "base64")),
    decipher.final(),
  ]).toString("utf8");
}

async function claimHtmlLink(html: string, suffix: string) {
  const detail = {
    messageRef: `INBOX:${suffix}`,
    folder: "INBOX",
    subject: "Sign in",
    from: "login@example.invalid",
    sender: { address: "login@example.invalid" },
    to: ["test-alias@example.invalid"],
    receivedAt: "2026-07-12T07:59:30.000Z",
    arrivedAt: "2026-07-12T07:59:30.000Z",
    text: "",
    html,
    attachments: [],
  } satisfies MailMessageDetail & { html: string };
  const provider: MailboxProvider = {
    grant: { grantId: "mailbox-1", label: "Test mailbox", provider: "fake" },
    listFolders: async () => [],
    search: async () => [{ ...detail, snippet: "Continue" }],
    read: async () => detail,
  };
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const gateway = new HostMailGateway({
    providers: [provider],
    audit: () => undefined,
    magicLinkPolicy,
    now: () => new Date("2026-07-12T08:00:00.000Z"),
  });
  const result = await gateway.callTool(
    { tokenId: `token-${suffix}`, runId: `run-${suffix}`, nodeId: "node-1", expiresAt: "2026-07-12T09:00:00.000Z" },
    "magic_link",
    {
      action: "claim",
      grant_id: "mailbox-1",
      attempt_id: `attempt-${suffix}`,
      request_time: "2026-07-12T07:59:00.000Z",
      recipient_alias: "test-alias@example.invalid",
      expected_sender: "login@example.invalid",
      expected_hostname: "staging.example.invalid",
      public_key: publicKey.export({ type: "spki", format: "pem" }).toString(),
    },
  );
  return { result, decryptedUrl: decryptMagicLink(result, privateKey) };
}

describe("Magic-link claim gateway seam", () => {
  it("rejects a claim outside the operator sender and exact-host policy", async () => {
    const search = vi.fn(async () => []);
    const provider: MailboxProvider = {
      grant: { grantId: "mailbox-1", label: "Test mailbox", provider: "fake" },
      listFolders: async () => [],
      search,
      read: async () => { throw new Error("not used"); },
    };
    const { publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const gateway = new HostMailGateway({ providers: [provider], audit: () => undefined, magicLinkPolicy });

    await expect(
      gateway.callTool(
        { tokenId: "token-policy", runId: "run-policy", nodeId: "node-1", expiresAt: "2026-07-12T09:00:00.000Z" },
        "magic_link",
        {
          action: "claim",
          grant_id: "mailbox-1",
          attempt_id: "attempt-policy",
          request_time: "2026-07-12T07:59:00.000Z",
          recipient_alias: "test-alias@example.invalid",
          expected_sender: "attacker@example.invalid",
          expected_hostname: "lookalike.example.invalid",
          public_key: publicKey.export({ type: "spki", format: "pem" }).toString(),
        },
      ),
    ).rejects.toThrow("magic link is not allowed by operator policy");
    expect(search).not.toHaveBeenCalled();
  });

  it("claims only the newer expected-sender message and returns an encrypted bearer URL", async () => {
    const now = new Date("2026-07-12T08:00:00.000Z");
    const requestTime = "2026-07-12T07:59:00.000Z";
    const validDetail: MailMessageDetail = {
      messageRef: "INBOX:valid",
      folder: "INBOX",
      subject: "Sign in",
      from: "login@example.invalid",
      sender: { address: "login@example.invalid" },
      to: ["test-alias@example.invalid"],
      receivedAt: "2026-07-12T07:59:30.000Z",
      arrivedAt: "2026-07-12T07:59:30.000Z",
      text: "Open https://staging.example.invalid/auth/callback?token=secret-value",
      attachments: [],
    };
    const provider: MailboxProvider = {
      grant: { grantId: "mailbox-1", label: "Test mailbox", provider: "fake" },
      listFolders: async () => [],
      search: async () => [
        { ...validDetail, messageRef: "INBOX:old", receivedAt: "2026-07-12T07:58:59.000Z", arrivedAt: "2026-07-12T07:58:59.000Z", snippet: "old" },
        { ...validDetail, messageRef: "INBOX:wrong", from: "attacker@example.invalid", sender: { address: "attacker@example.invalid" }, snippet: "wrong" },
        { ...validDetail, snippet: "valid" },
      ],
      read: async ({ messageRef }) => {
        if (messageRef !== validDetail.messageRef) throw new Error("unexpected message read");
        return validDetail;
      },
    };
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const gateway = new HostMailGateway({
      providers: [provider],
      audit: () => undefined,
      magicLinkPolicy,
      now: () => now,
    });

    const result = await gateway.callTool(
      { tokenId: "token-1", runId: "run-1", nodeId: "node-1", expiresAt: "2026-07-12T09:00:00.000Z" },
      "magic_link",
      {
        action: "claim",
        grant_id: "mailbox-1",
        folder: "INBOX",
        attempt_id: "attempt-1",
        request_time: requestTime,
        recipient_alias: "test-alias@example.invalid",
        expected_sender: "login@example.invalid",
        expected_hostname: "staging.example.invalid",
        public_key: publicKey.export({ type: "spki", format: "pem" }).toString(),
      },
    );

    expect(result).toMatchObject({
      action: "claim",
      attempt_id: "attempt-1",
      algorithm: "RSA-OAEP-256+A256GCM",
      trust: "ephemeral_bearer_ciphertext",
    });
    expect(typeof result.claim_id).toBe("string");
    expect(typeof result.ciphertext).toBe("string");
    expect(JSON.stringify(result)).not.toContain("https://");
    expect(decryptMagicLink(result, privateKey)).toBe(
      "https://staging.example.invalid/auth/callback?token=secret-value",
    );
  });

  it("accepts an HTML-only link while keeping the link out of the tool result", async () => {
    const { result, decryptedUrl } = await claimHtmlLink(
      '<p><a href="https://staging.example.invalid/auth/callback?token=html-secret&amp;next=%2Fhome">Continue</a></p>',
      "html",
    );

    expect(JSON.stringify(result)).not.toContain("html-secret");
    expect(decryptedUrl).toBe("https://staging.example.invalid/auth/callback?token=html-secret&next=%2Fhome");
  });

  it("decodes exactly one HTML entity layer in a bearer URL", async () => {
    const { decryptedUrl } = await claimHtmlLink(
      '<a href="https://staging.example.invalid/auth/callback?token=double&amp;quot;encoded">Continue</a>',
      "encoded-html",
    );

    expect(decryptedUrl).toBe("https://staging.example.invalid/auth/callback?token=double&quot;encoded");
  });

  it("prevents two agent runs from claiming the same message", async () => {
    const detail: MailMessageDetail = {
      messageRef: "INBOX:shared",
      folder: "INBOX",
      subject: "Sign in",
      from: "login@example.invalid",
      sender: { address: "login@example.invalid" },
      to: ["test-alias@example.invalid"],
      receivedAt: "2026-07-12T07:59:30.000Z",
      arrivedAt: "2026-07-12T07:59:30.000Z",
      text: "https://staging.example.invalid/auth/callback?token=shared-secret",
      attachments: [],
    };
    const provider: MailboxProvider = {
      grant: { grantId: "mailbox-1", label: "Test mailbox", provider: "fake" },
      listFolders: async () => [],
      search: async () => [{ ...detail, snippet: "Sign in" }],
      read: async () => detail,
    };
    const { publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const gateway = new HostMailGateway({
      providers: [provider],
      audit: () => undefined,
      magicLinkPolicy,
      now: () => new Date("2026-07-12T08:00:00.000Z"),
    });
    const input = {
      action: "claim",
      grant_id: "mailbox-1",
      attempt_id: "attempt-shared",
      request_time: "2026-07-12T07:59:00.000Z",
      recipient_alias: "test-alias@example.invalid",
      expected_sender: "login@example.invalid",
      expected_hostname: "staging.example.invalid",
      public_key: publicKey.export({ type: "spki", format: "pem" }).toString(),
    };

    await gateway.callTool(
      { tokenId: "token-1", runId: "run-1", nodeId: "node-1", expiresAt: "2026-07-12T09:00:00.000Z" },
      "magic_link",
      input,
    );
    await expect(
      gateway.callTool(
        { tokenId: "token-2", runId: "run-2", nodeId: "node-1", expiresAt: "2026-07-12T09:00:00.000Z" },
        "magic_link",
        { ...input, attempt_id: "attempt-other" },
      ),
    ).rejects.toThrow("magic link message is already claimed");
  });

  it.each([
    ["an HTTP destination", "http://staging.example.invalid/auth/callback?token=secret"],
    ["a lookalike subdomain", "https://staging.example.invalid.attacker.test/auth/callback?token=secret"],
    [
      "multiple candidate links",
      "https://staging.example.invalid/auth/first?token=one https://staging.example.invalid/auth/second?token=two",
    ],
  ])("rejects %s", async (_caseName, text) => {
    const detail: MailMessageDetail = {
      messageRef: "INBOX:invalid",
      folder: "INBOX",
      subject: "Sign in",
      from: "login@example.invalid",
      sender: { address: "login@example.invalid" },
      to: ["test-alias@example.invalid"],
      receivedAt: "2026-07-12T07:59:30.000Z",
      arrivedAt: "2026-07-12T07:59:30.000Z",
      text,
      attachments: [],
    };
    const provider: MailboxProvider = {
      grant: { grantId: "mailbox-1", label: "Test mailbox", provider: "fake" },
      listFolders: async () => [],
      search: async () => [{ ...detail, snippet: "Sign in" }],
      read: async () => detail,
    };
    const { publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const gateway = new HostMailGateway({ providers: [provider], audit: () => undefined, magicLinkPolicy });

    await expect(
      gateway.callTool(
        { tokenId: "token-invalid", runId: "run-invalid", nodeId: "node-1", expiresAt: "2026-07-12T09:00:00.000Z" },
        "magic_link",
        {
          action: "claim",
          grant_id: "mailbox-1",
          attempt_id: "attempt-invalid",
          request_time: "2026-07-12T07:59:00.000Z",
          recipient_alias: "test-alias@example.invalid",
          expected_sender: "login@example.invalid",
          expected_hostname: "staging.example.invalid",
          public_key: publicKey.export({ type: "spki", format: "pem" }).toString(),
        },
      ),
    ).rejects.toThrow("magic link message is ambiguous or invalid");
  });

  it("expires an abandoned claim before allowing another run to reclaim the message", async () => {
    const detail: MailMessageDetail = {
      messageRef: "INBOX:expired",
      folder: "INBOX",
      subject: "Sign in",
      from: "login@example.invalid",
      sender: { address: "login@example.invalid" },
      to: ["test-alias@example.invalid"],
      receivedAt: "2026-07-12T07:59:30.000Z",
      arrivedAt: "2026-07-12T07:59:30.000Z",
      text: "https://staging.example.invalid/auth/callback?token=expiry-secret",
      attachments: [],
    };
    const provider: MailboxProvider = {
      grant: { grantId: "mailbox-1", label: "Test mailbox", provider: "fake" },
      listFolders: async () => [],
      search: async () => [{ ...detail, snippet: "Sign in" }],
      read: async () => detail,
    };
    const { publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    let now = new Date("2026-07-12T08:00:00.000Z");
    const gateway = new HostMailGateway({
      providers: [provider],
      audit: () => undefined,
      magicLinkPolicy,
      now: () => now,
    });
    const input = {
      action: "claim",
      grant_id: "mailbox-1",
      attempt_id: "attempt-expiry",
      request_time: "2026-07-12T07:59:00.000Z",
      recipient_alias: "test-alias@example.invalid",
      expected_sender: "login@example.invalid",
      expected_hostname: "staging.example.invalid",
      public_key: publicKey.export({ type: "spki", format: "pem" }).toString(),
    };

    await gateway.callTool(
      { tokenId: "token-first", runId: "run-first", nodeId: "node-1", expiresAt: "2026-07-12T09:00:00.000Z" },
      "magic_link",
      input,
    );
    now = new Date("2026-07-12T08:05:00.001Z");

    await expect(
      gateway.callTool(
        { tokenId: "token-next", runId: "run-next", nodeId: "node-1", expiresAt: "2026-07-12T09:00:00.000Z" },
        "magic_link",
        { ...input, attempt_id: "attempt-after-expiry" },
      ),
    ).resolves.toMatchObject({ action: "claim", attempt_id: "attempt-after-expiry" });
  });

  it("allows only the claiming run to consume and recoverably trash the message", async () => {
    const detail: MailMessageDetail = {
      messageRef: "INBOX:consume",
      folder: "INBOX",
      subject: "Sign in",
      from: "login@example.invalid",
      sender: { address: "login@example.invalid" },
      to: ["test-alias@example.invalid"],
      receivedAt: "2026-07-12T07:59:30.000Z",
      arrivedAt: "2026-07-12T07:59:30.000Z",
      text: "https://staging.example.invalid/auth/callback?token=consume-secret",
      attachments: [],
    };
    const trash = vi.fn(async () => ({ messageRef: "Trash:consumed", folder: "Trash" }));
    const provider: MailboxProvider = {
      grant: { grantId: "mailbox-1", label: "Test mailbox", provider: "fake" },
      listFolders: async () => [],
      search: async () => [{ ...detail, snippet: "Sign in" }],
      read: async () => detail,
      trash,
    };
    const { publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const gateway = new HostMailGateway({
      providers: [provider],
      audit: () => undefined,
      magicLinkPolicy,
      now: () => new Date("2026-07-12T08:00:00.000Z"),
    });
    const owner = { tokenId: "token-1", runId: "run-owner", nodeId: "node-1", expiresAt: "2026-07-12T09:00:00.000Z" };
    const claim = await gateway.callTool(owner, "magic_link", {
      action: "claim",
      grant_id: "mailbox-1",
      attempt_id: "attempt-consume",
      request_time: "2026-07-12T07:59:00.000Z",
      recipient_alias: "test-alias@example.invalid",
      expected_sender: "login@example.invalid",
      expected_hostname: "staging.example.invalid",
      public_key: publicKey.export({ type: "spki", format: "pem" }).toString(),
    });

    await expect(
      gateway.callTool(
        { ...owner, tokenId: "token-2", runId: "run-other" },
        "magic_link",
        { action: "consume", grant_id: "mailbox-1", claim_id: claim.claim_id },
      ),
    ).rejects.toThrow("magic link claim does not belong to this run");
    const consumed = await gateway.callTool(owner, "magic_link", {
      action: "consume",
      grant_id: "mailbox-1",
      claim_id: claim.claim_id,
    });

    expect(consumed).toEqual({
      action: "consume",
      grant_id: "mailbox-1",
      claim_id: claim.claim_id,
      consumed: true,
    });
    expect(trash).toHaveBeenCalledOnce();
    expect(JSON.stringify(consumed)).not.toContain("INBOX:consume");
    expect(JSON.stringify(consumed)).not.toContain("Trash:consumed");
  });

  it("allows only the claiming run to release a message for another attempt", async () => {
    const detail: MailMessageDetail = {
      messageRef: "INBOX:release",
      folder: "INBOX",
      subject: "Sign in",
      from: "login@example.invalid",
      sender: { address: "login@example.invalid" },
      to: ["test-alias@example.invalid"],
      receivedAt: "2026-07-12T07:59:30.000Z",
      arrivedAt: "2026-07-12T07:59:30.000Z",
      text: "https://staging.example.invalid/auth/callback?token=release-secret",
      attachments: [],
    };
    const provider: MailboxProvider = {
      grant: { grantId: "mailbox-1", label: "Test mailbox", provider: "fake" },
      listFolders: async () => [],
      search: async () => [{ ...detail, snippet: "Sign in" }],
      read: async () => detail,
    };
    const { publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const gateway = new HostMailGateway({
      providers: [provider],
      audit: () => undefined,
      magicLinkPolicy,
      now: () => new Date("2026-07-12T08:00:00.000Z"),
    });
    const owner = { tokenId: "token-1", runId: "run-owner", nodeId: "node-1", expiresAt: "2026-07-12T09:00:00.000Z" };
    const other = { ...owner, tokenId: "token-2", runId: "run-other" };
    const input = {
      action: "claim",
      grant_id: "mailbox-1",
      attempt_id: "attempt-release",
      request_time: "2026-07-12T07:59:00.000Z",
      recipient_alias: "test-alias@example.invalid",
      expected_sender: "login@example.invalid",
      expected_hostname: "staging.example.invalid",
      public_key: publicKey.export({ type: "spki", format: "pem" }).toString(),
    };
    const claim = await gateway.callTool(owner, "magic_link", input);

    await expect(
      gateway.callTool(other, "magic_link", { action: "release", grant_id: "mailbox-1", claim_id: claim.claim_id }),
    ).rejects.toThrow("magic link claim does not belong to this run");
    await expect(
      gateway.callTool(owner, "magic_link", { action: "release", grant_id: "mailbox-1", claim_id: claim.claim_id }),
    ).resolves.toEqual({ action: "release", grant_id: "mailbox-1", claim_id: claim.claim_id, released: true });
    await expect(
      gateway.callTool(other, "magic_link", { ...input, attempt_id: "attempt-after-release" }),
    ).resolves.toMatchObject({ action: "claim", attempt_id: "attempt-after-release" });
  });

  it("encrypts a long bearer URL without relying on the RSA payload limit", async () => {
    const longUrl = `https://staging.example.invalid/auth/callback?token=${"x".repeat(600)}`;
    const detail: MailMessageDetail = {
      messageRef: "INBOX:long",
      folder: "INBOX",
      subject: "Sign in",
      from: "login@example.invalid",
      sender: { address: "login@example.invalid" },
      to: ["test-alias@example.invalid"],
      receivedAt: "2026-07-12T07:59:30.000Z",
      arrivedAt: "2026-07-12T07:59:30.000Z",
      text: longUrl,
      attachments: [],
    };
    const provider: MailboxProvider = {
      grant: { grantId: "mailbox-1", label: "Test mailbox", provider: "fake" },
      listFolders: async () => [],
      search: async () => [{ ...detail, snippet: "Sign in" }],
      read: async () => detail,
    };
    const { publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const gateway = new HostMailGateway({ providers: [provider], audit: () => undefined, magicLinkPolicy });

    await expect(
      gateway.callTool(
        { tokenId: "token-long", runId: "run-long", nodeId: "node-1", expiresAt: "2026-07-12T09:00:00.000Z" },
        "magic_link",
        {
          action: "claim",
          grant_id: "mailbox-1",
          attempt_id: "attempt-long",
          request_time: "2026-07-12T07:59:00.000Z",
          recipient_alias: "test-alias@example.invalid",
          expected_sender: "login@example.invalid",
          expected_hostname: "staging.example.invalid",
          public_key: publicKey.export({ type: "spki", format: "pem" }).toString(),
        },
      ),
    ).resolves.toMatchObject({ action: "claim", attempt_id: "attempt-long" });
  });

  it("rejects an encryption key below RSA-2048", async () => {
    const detail: MailMessageDetail = {
      messageRef: "INBOX:weak-key",
      folder: "INBOX",
      subject: "Sign in",
      from: "login@example.invalid",
      sender: { address: "login@example.invalid" },
      to: ["test-alias@example.invalid"],
      receivedAt: "2026-07-12T07:59:30.000Z",
      arrivedAt: "2026-07-12T07:59:30.000Z",
      text: "https://staging.example.invalid/auth/callback?token=secret",
      attachments: [],
    };
    const provider: MailboxProvider = {
      grant: { grantId: "mailbox-1", label: "Test mailbox", provider: "fake" },
      listFolders: async () => [],
      search: async () => [{ ...detail, snippet: "Sign in" }],
      read: async () => detail,
    };
    const gateway = new HostMailGateway({ providers: [provider], audit: () => undefined, magicLinkPolicy });

    await expect(
      gateway.callTool(
        { tokenId: "token-weak", runId: "run-weak", nodeId: "node-1", expiresAt: "2026-07-12T09:00:00.000Z" },
        "magic_link",
        {
          action: "claim",
          grant_id: "mailbox-1",
          attempt_id: "attempt-weak",
          request_time: "2026-07-12T07:59:00.000Z",
          recipient_alias: "test-alias@example.invalid",
          expected_sender: "login@example.invalid",
          expected_hostname: "staging.example.invalid",
          public_key: weakRsaPublicKey,
        },
      ),
    ).rejects.toThrow("public_key must be RSA-2048 or stronger");
  });

  const signIn = (token: string, overrides: Partial<MailMessageDetail> = {}): MailMessageDetail => ({
    messageRef: `INBOX:${token}`,
    folder: "INBOX",
    subject: "Sign in",
    from: "Site <login@example.invalid>",
    sender: { address: "login@example.invalid" },
    to: ["test-alias@example.invalid"],
    receivedAt: "2026-07-12T07:59:30.000Z",
    arrivedAt: "2026-07-12T07:59:30.000Z",
    text: `https://staging.example.invalid/auth/callback?token=${token}`,
    attachments: [],
    ...overrides,
  });

  async function claim(details: MailMessageDetail[], options: { policy?: typeof magicLinkPolicy | null; requestTime?: string } = {}) {
    const search = vi.fn(async () => details.map((detail) => ({ ...detail, snippet: "" })));
    const events: string[] = [];
    const policy = options.policy === undefined ? magicLinkPolicy : options.policy;
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const gateway = new HostMailGateway({
      providers: [{
        grant: { grantId: "mailbox-1", label: "Test mailbox", provider: "fake" },
        listFolders: async () => [],
        search,
        read: async ({ messageRef }) => details.find((detail) => detail.messageRef === messageRef)!,
      }],
      audit: (event) => {
        events.push(event.action);
      },
      ...(policy ? { magicLinkPolicy: policy } : {}),
      now: () => new Date("2026-07-12T08:00:00.000Z"),
    });
    const result = await gateway.callTool(
      { tokenId: "token-1", runId: "run-1", nodeId: "node-1", expiresAt: "2026-07-12T09:00:00.000Z" },
      "magic_link",
      {
        action: "claim",
        grant_id: "mailbox-1",
        attempt_id: "attempt-1",
        request_time: options.requestTime ?? "2026-07-12T07:59:00.000Z",
        recipient_alias: "test-alias@example.invalid",
        expected_sender: "Login@Example.invalid",
        expected_hostname: "staging.example.invalid",
        public_key: publicKey.export({ type: "spki", format: "pem" }).toString(),
      },
    );
    return { events, result, search, url: result.encrypted_key ? decryptMagicLink(result, privateKey) : undefined };
  }

  it.each<[string, Partial<MailMessageDetail>]>([
    ["comes from another address that displays the expected one", {
      from: "evil@attacker.invalid, Site <login@example.invalid>",
      sender: { warning: "Confirm it." },
    }],
    ["has an unusual sender", { sender: { address: "login@example.invalid", warning: "Confirm it." } }],
    ["has a different parsed sender", { sender: { address: "evil@attacker.invalid" } }],
    ["has no sender information", { sender: {} }],
    ["arrived before the request but carries a later date", {
      receivedAt: "2044-07-12T08:00:00.000Z",
      arrivedAt: "2026-07-12T07:58:59.000Z",
    }],
    ["has no arrival time from the mail server", { arrivedAt: "" }],
  ])("refuses a message that %s, and still claims the genuine one beside it", async (_name, overrides) => {
    const crafted = signIn("crafted", overrides);
    await expect(claim([crafted])).rejects.toThrow("No matching magic-link message has arrived yet.");
    expect((await claim([crafted, signIn("genuine")])).url).toContain("token=genuine");
  });

  it("distinguishes zero matching messages (readable retry refusal) from two matching messages (generic failure)", async () => {
    const emptyError = await claim([]).catch((value) => value);
    expect(emptyError).toBeInstanceOf(ReadableRefusal);
    expect(messageForAgents(emptyError)).toBe("No matching magic-link message has arrived yet.");

    const ambiguousError = await claim([signIn("one"), signIn("two")]).catch((value) => value);
    expect(ambiguousError).toBeInstanceOf(Error);
    expect(ambiguousError).not.toBeInstanceOf(ReadableRefusal);
    expect((ambiguousError as Error).message).toBe("magic link message correlation failed");
    expect(messageForAgents(ambiguousError)).toBe("Mail gateway operation failed.");
  });

  it("accepts a message that arrived in the same second as the request", async () => {
    const { url } = await claim([signIn("genuine")], { requestTime: "2026-07-12T07:59:30.900Z" });
    expect(url).toContain("token=genuine");
  });

  it.each([
    ["no operator policy", null],
    ["a policy for another mailbox", { rules: [{ ...magicLinkPolicy.rules[0]!, grantId: "mailbox-2" }] }],
  ])("says that it is turned off, and reads no mail, with %s", async (_name, policy) => {
    const { events, result, search } = await claim([signIn("genuine")], { policy });
    expect(result).toEqual({
      action: "claim",
      grant_id: "mailbox-1",
      success: false,
      outcome: "disabled",
      detail: expect.stringContaining("turned off"),
    });
    expect(search).not.toHaveBeenCalled();
    expect(events).toEqual(["magic_link.refused.disabled"]);
  });

  it.each([
    ["a local timestamp without a time zone", "2026-07-12T07:59:00"],
    ["a bare date", "2026-07-12"],
    ["a non-ISO date string", "July 12, 2026 07:59:00"],
    ["an invalid calendar date", "2026-02-30T07:59:00Z"],
    ["an out-of-range offset", "2026-07-12T07:59:00+25:00"],
    ["fractional minutes without seconds", "2026-07-12T07:59.5Z"],
    ["an hour-only offset", "2026-07-12T07:59:00+02"],
  ])("rejects request_time with %s as a readable refusal", async (_label, badRequestTime) => {
    const error = await claim([signIn("genuine")], { requestTime: badRequestTime }).catch((value) => value);
    expect(error).toBeInstanceOf(ReadableRefusal);
    expect(messageForAgents(error)).toContain("time zone");
    expect(messageForAgents(error)).toContain("2026-07-12T07:59:00Z");
  });

  it("accepts request_time with optional seconds, compact offset, positive offset, and negative offset", async () => {
    // All four resolve to 07:59:00Z, before the message's 07:59:30Z arrival.
    for (const valid of [
      "2026-07-12T07:59Z",
      "2026-07-12T09:59:00+02:00",
      "2026-07-12T09:59:00+0200",
      "2026-07-12T02:59:00-05:00",
    ]) {
      const { url } = await claim([signIn("genuine")], { requestTime: valid });
      expect(url).toContain("token=genuine");
    }
    // 10:00:00+02:00 and 03:00:00-05:00 both equal 08:00:00Z, after the message's 07:59:30Z arrival.
    await expect(claim([signIn("genuine")], { requestTime: "2026-07-12T10:00:00+02:00" })).rejects.toThrow("No matching magic-link message has arrived yet.");
    await expect(claim([signIn("genuine")], { requestTime: "2026-07-12T03:00:00-05:00" })).rejects.toThrow("No matching magic-link message has arrived yet.");
  });

  it("ignores pre-request truncated and skipped messages, while failing closed on undated or post-request ones", async () => {
    const genuine = signIn("genuine");
    const runSearch = async (entries: Array<MailMessageSummary | SkippedMessage>, onLimited?: boolean, events: string[] = []) => {
      const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
      const gateway = new HostMailGateway({
        providers: [{
          grant: { grantId: "mailbox-1", label: "Test mailbox", provider: "fake" },
          listFolders: async () => [],
          search: async (input) => {
            if (onLimited) input.onLimited?.();
            return entries;
          },
          read: async () => genuine,
        }],
        audit: (event) => {
          events.push(event.action);
        },
        magicLinkPolicy,
        now: () => new Date("2026-07-12T08:00:00.000Z"),
      });
      const result = await gateway.callTool(
        { tokenId: "token-1", runId: "run-1", nodeId: "node-1", expiresAt: "2026-07-12T09:00:00.000Z" },
        "magic_link",
        {
          action: "claim",
          grant_id: "mailbox-1",
          attempt_id: "attempt-1",
          request_time: "2026-07-12T07:59:00.000Z",
          recipient_alias: "test-alias@example.invalid",
          expected_sender: "login@example.invalid",
          expected_hostname: "staging.example.invalid",
          public_key: publicKey.export({ type: "spki", format: "pem" }).toString(),
        },
      );
      return { events, url: decryptMagicLink(result, privateKey) };
    };

    const oldTruncated: MailMessageSummary = { ...genuine, messageRef: "INBOX:old-trunc", arrivedAt: "2026-07-12T07:58:59.000Z", truncated: true, snippet: "" };
    const oldSkipped: SkippedMessage = { messageRef: "INBOX:old-skip", folder: "INBOX", skipped: "unparseable", arrivedAt: "2026-07-12T07:58:59.000Z" };
    const { url } = await runSearch([oldTruncated, oldSkipped, { ...genuine, snippet: "" }]);
    expect(url).toContain("token=genuine");

    // Undated truncated or skipped messages cannot be proved older and still fail closed.
    const { arrivedAt: _omittedArrival, ...genuineWithoutArrival } = genuine;
    const undatedTruncated: MailMessageSummary = { ...genuineWithoutArrival, messageRef: "INBOX:no-date-trunc", truncated: true, snippet: "" };
    await expect(runSearch([undatedTruncated, { ...genuine, snippet: "" }])).rejects.toThrow("correlation failed");

    const undatedSkipped: SkippedMessage = { messageRef: "INBOX:no-date-skip", folder: "INBOX", skipped: "unparseable" };
    await expect(runSearch([undatedSkipped, { ...genuine, snippet: "" }])).rejects.toThrow("correlation failed");

    // A limited search fails closed with a readable refusal and an audit record, even if one candidate was returned.
    const limitedEvents: string[] = [];
    const limitedError = await runSearch([{ ...genuine, snippet: "" }], true, limitedEvents).catch((value) => value);
    expect(limitedError).toBeInstanceOf(ReadableRefusal);
    expect(messageForAgents(limitedError)).toContain("message limit");
    expect(limitedEvents).toEqual(["magic_link.claim.refused.search_limited"]);
  });

  it("supports the early capability check via release with an unknown claim ID without reading mail", async () => {
    const listFolders = vi.fn(async () => []);
    const search = vi.fn(async () => []);
    const read = vi.fn(async () => {
      throw new Error("should not read mail");
    });
    const trash = vi.fn(async () => {
      throw new Error("should not trash mail");
    });
    const provider: MailboxProvider = {
      grant: { grantId: "mailbox-1", label: "Test mailbox", provider: "fake" },
      listFolders,
      search,
      read,
      trash,
    };
    const principal = { tokenId: "token-early", runId: "run-early", nodeId: "node-1", expiresAt: "2026-07-12T09:00:00.000Z" };

    // Allowed mailbox: release with a made-up claim ID rejects without reading mail, surfaced as generic failure to agents.
    const allowedEvents: string[] = [];
    const allowedGateway = new HostMailGateway({
      providers: [provider],
      audit: (event) => {
        allowedEvents.push(event.action);
      },
      magicLinkPolicy,
    });
    const allowedError = await allowedGateway
      .callTool(principal, "magic_link", { action: "release", grant_id: "mailbox-1", claim_id: "probe-claim-id" })
      .catch((value) => value);
    expect(allowedError).toBeInstanceOf(Error);
    expect((allowedError as Error).message).toBe("magic link claim was not found");
    expect(messageForAgents(allowedError)).toBe("Mail gateway operation failed.");

    // Unknown mailbox grant: produces the same generic agent failure, so the early check cannot tell it from an allowed one.
    const unknownError = await allowedGateway
      .callTool(principal, "magic_link", { action: "release", grant_id: "unknown-mailbox", claim_id: "probe-claim-id" })
      .catch((value) => value);
    expect(unknownError).toBeInstanceOf(Error);
    expect((unknownError as Error).message).toBe("mailbox grant was not found");
    expect(messageForAgents(unknownError)).toBe("Mail gateway operation failed.");
    expect(allowedEvents).toEqual([]);

    // Connected mailbox without a magic-link policy (while another mailbox is allowed): returns disabled and reads no mail.
    const disabledEvents: string[] = [];
    const disabledGateway = new HostMailGateway({
      providers: [provider],
      audit: (event) => {
        disabledEvents.push(event.action);
      },
      magicLinkPolicy: { rules: [{ ...magicLinkPolicy.rules[0]!, grantId: "mailbox-2" }] },
    });
    expect(disabledGateway.magicLinkEnabled).toBe(true);
    await expect(
      disabledGateway.callTool(principal, "magic_link", { action: "release", grant_id: "mailbox-1", claim_id: "probe-claim-id" }),
    ).resolves.toEqual({
      action: "release",
      grant_id: "mailbox-1",
      success: false,
      outcome: "disabled",
      detail: expect.stringContaining("turned off"),
    });
    expect(disabledEvents).toEqual(["magic_link.refused.disabled"]);
    expect(listFolders).not.toHaveBeenCalled();
    expect(search).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(trash).not.toHaveBeenCalled();
  });

  it("surfaces consume failures as generic errors without auditing magic_link.consume and rejects expired claims without calling trash", async () => {
    const detail: MailMessageDetail = {
      messageRef: "INBOX:consume-fail",
      folder: "INBOX",
      subject: "Sign in",
      from: "login@example.invalid",
      sender: { address: "login@example.invalid" },
      to: ["test-alias@example.invalid"],
      receivedAt: "2026-07-12T07:59:30.000Z",
      arrivedAt: "2026-07-12T07:59:30.000Z",
      text: "https://staging.example.invalid/auth/callback?token=consume-fail-secret",
      attachments: [],
    };
    const trash = vi.fn(async () => {
      throw new Error("provider trash failed");
    });
    const provider: MailboxProvider = {
      grant: { grantId: "mailbox-1", label: "Test mailbox", provider: "fake" },
      listFolders: async () => [],
      search: async () => [{ ...detail, snippet: "Sign in" }],
      read: async () => detail,
      trash,
    };
    const events: string[] = [];
    let now = new Date("2026-07-12T08:00:00.000Z");
    const gateway = new HostMailGateway({
      providers: [provider],
      audit: (event) => {
        events.push(event.action);
      },
      magicLinkPolicy,
      now: () => now,
    });
    const { publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const owner = { tokenId: "token-1", runId: "run-owner", nodeId: "node-1", expiresAt: "2026-07-12T09:00:00.000Z" };
    const claim = await gateway.callTool(owner, "magic_link", {
      action: "claim",
      grant_id: "mailbox-1",
      attempt_id: "attempt-consume-fail",
      request_time: "2026-07-12T07:59:00.000Z",
      recipient_alias: "test-alias@example.invalid",
      expected_sender: "login@example.invalid",
      expected_hostname: "staging.example.invalid",
      public_key: publicKey.export({ type: "spki", format: "pem" }).toString(),
    });

    const trashError = await gateway
      .callTool(owner, "magic_link", { action: "consume", grant_id: "mailbox-1", claim_id: claim.claim_id })
      .catch((value) => value);
    expect(trashError).toBeInstanceOf(Error);
    expect((trashError as Error).message).toBe("provider trash failed");
    expect(messageForAgents(trashError)).toBe("Mail gateway operation failed.");
    expect(trash).toHaveBeenCalledTimes(1);
    expect(events).toEqual(["magic_link.claim"]);

    // After the 5-minute claim expiry, consume rejects without calling provider.trash or auditing magic_link.consume.
    trash.mockClear();
    now = new Date("2026-07-12T08:05:00.001Z");
    const expiredError = await gateway
      .callTool(owner, "magic_link", { action: "consume", grant_id: "mailbox-1", claim_id: claim.claim_id })
      .catch((value) => value);
    expect(expiredError).toBeInstanceOf(Error);
    expect((expiredError as Error).message).toBe("magic link claim expired");
    expect(messageForAgents(expiredError)).toBe("Mail gateway operation failed.");
    expect(trash).not.toHaveBeenCalled();
    expect(events).toEqual(["magic_link.claim"]);
  });
});
