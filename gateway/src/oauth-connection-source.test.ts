import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { VaultMailboxConnectionSource } from "./oauth-connection-source.js";
import { CredentialVault } from "./vault.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("OAuth provider connection seam", () => {
  it("hydrates an access token in memory and persists only an encrypted rotated refresh token", async () => {
    const directory = await mkdtemp(join(tmpdir(), "giggabit-agent-mail-service-oauth-"));
    temporaryDirectories.push(directory);
    const vault = new CredentialVault({ databasePath: join(directory, "vault.sqlite"), masterKey: Buffer.alloc(32, 5) });
    vault.put({
      grantId: "google-mailbox",
      label: "Google mailbox",
      provider: "google",
      secret: {
        mailboxAddress: "owner@example.invalid",
        username: "owner@example.invalid",
        imap: { host: "imap.gmail.com", port: 993, secure: true },
        smtp: { host: "smtp.gmail.com", port: 465, secure: true },
        auth: {
          type: "oauth2",
          tokenEndpoint: "https://oauth2.googleapis.com/token",
          clientId: "client-id",
          clientSecret: "client-secret",
          refreshToken: "initial-refresh-token",
        },
      },
    });
    const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(String(init?.body)).toContain("refresh_token=initial-refresh-token");
      return Response.json({
        access_token: "short-lived-access-token",
        expires_in: 3600,
        refresh_token: "rotated-refresh-token",
      });
    });
    const source = new VaultMailboxConnectionSource({ vault, fetch });

    // Calls at the same time share one renewal, because the provider may accept the old token only once.
    const together = await Promise.all([1, 2, 3].map(() => source.getConnection("google-mailbox")));
    expect(new Set(together.map((connection) => connection.accessToken)).size).toBe(1);
    await expect(source.getConnection("google-mailbox")).resolves.toMatchObject({
      mailboxAddress: "owner@example.invalid",
      username: "owner@example.invalid",
      accessToken: "short-lived-access-token",
      imap: { host: "imap.gmail.com", port: 993, secure: true },
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(vault.get("google-mailbox")).toMatchObject({
      auth: { refreshToken: "rotated-refresh-token" },
    });
    vault.close();
  });

  it("aborts a stalled token refresh when the refresh timeout expires", async () => {
    const directory = await mkdtemp(join(tmpdir(), "giggabit-agent-mail-service-oauth-timeout-"));
    temporaryDirectories.push(directory);
    const vault = new CredentialVault({ databasePath: join(directory, "vault.sqlite"), masterKey: Buffer.alloc(32, 6) });
    vault.put({
      grantId: "google-slow",
      label: "Slow Google mailbox",
      provider: "google",
      secret: {
        mailboxAddress: "owner@example.invalid",
        username: "owner@example.invalid",
        imap: { host: "imap.gmail.com", port: 993, secure: true },
        smtp: { host: "smtp.gmail.com", port: 465, secure: true },
        auth: {
          type: "oauth2",
          tokenEndpoint: "https://oauth2.googleapis.com/token",
          clientId: "client-id",
          refreshToken: "initial-refresh-token",
        },
      },
    });
    let aborted = false;
    const fetch = vi.fn(
      (_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            aborted = true;
            reject(init.signal?.reason ?? new Error("aborted"));
          });
        }),
    );
    const source = new VaultMailboxConnectionSource({ vault, fetch, tokenTimeoutMs: 30 });
    const started = performance.now();
    try {
      await expect(source.getConnection("google-slow")).rejects.toMatchObject({
        reason: "unreachable",
        message: "mailbox OAuth token refresh failed",
      });
      expect(aborted).toBe(true);
      expect(performance.now() - started).toBeLessThan(2_000);
    } finally {
      vault.close();
    }
  });

  it("maps a timeout or stream drop while reading the token response body to unreachable without masking malformed JSON", async () => {
    const directory = await mkdtemp(join(tmpdir(), "giggabit-agent-mail-service-oauth-body-timeout-"));
    temporaryDirectories.push(directory);
    const vault = new CredentialVault({ databasePath: join(directory, "vault.sqlite"), masterKey: Buffer.alloc(32, 7) });
    try {
      vault.put({
        grantId: "google-body-slow",
        label: "Slow body mailbox",
        provider: "google",
        secret: {
          mailboxAddress: "owner@example.invalid",
          username: "owner@example.invalid",
          imap: { host: "imap.gmail.com", port: 993, secure: true },
          smtp: { host: "smtp.gmail.com", port: 465, secure: true },
          auth: {
            type: "oauth2",
            tokenEndpoint: "https://oauth2.googleapis.com/token",
            clientId: "client-id",
            refreshToken: "initial-refresh-token",
          },
        },
      });
      const stalledBodyFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            if (init?.signal?.aborted) {
              controller.error(init.signal.reason ?? new Error("aborted"));
              return;
            }
            init?.signal?.addEventListener("abort", () => {
              controller.error(init.signal?.reason ?? new Error("aborted"));
            });
          },
        });
        return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
      });
      const slowSource = new VaultMailboxConnectionSource({ vault, fetch: stalledBodyFetch, tokenTimeoutMs: 30 });
      await expect(slowSource.getConnection("google-body-slow")).rejects.toMatchObject({
        reason: "unreachable",
        message: "mailbox OAuth token refresh failed",
      });
      expect(stalledBodyFetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);

      const droppedBodyFetch = vi.fn(async () => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.error(new TypeError("terminated"));
          },
        });
        return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
      });
      const droppedSource = new VaultMailboxConnectionSource({ vault, fetch: droppedBodyFetch, tokenTimeoutMs: 1_000 });
      await expect(droppedSource.getConnection("google-body-slow")).rejects.toMatchObject({
        reason: "unreachable",
        message: "mailbox OAuth token refresh failed",
      });

      const malformedJsonFetch = vi.fn(async () => new Response("{not json", { status: 200 }));
      const malformedSource = new VaultMailboxConnectionSource({ vault, fetch: malformedJsonFetch, tokenTimeoutMs: 1_000 });
      await expect(malformedSource.getConnection("google-body-slow")).rejects.toThrow(SyntaxError);
    } finally {
      vault.close();
    }
  });
});
