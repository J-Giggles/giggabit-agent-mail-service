import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { store } from "./admin-main.js";
import { CredentialVault } from "./vault.js";

const server = { host: "mail.example.com", port: 993, secure: true };
const details = { grantId: "main", label: "Main", mailboxAddress: "owner@example.com", username: "owner@example.com", imap: server, smtp: server };
const limits = { perMinute: 1, perHour: 1, perDay: 1, maxRecipients: 1 };

describe("adding an account that is there already", () => {
  let directory: string;
  let vault: CredentialVault;
  let closed: CredentialVault;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "admin-store-"));
    vault = new CredentialVault({ databasePath: join(directory, "vault.sqlite"), masterKey: Buffer.alloc(32, 1) });
    closed = new CredentialVault({ databasePath: join(directory, "closed.sqlite"), masterKey: Buffer.alloc(32, 1) });
  });
  afterEach(() => {
    closed.close();
    vault.close();
    rmSync(directory, { recursive: true, force: true });
  });

  it.each(["imap-smtp", "google-oauth", "microsoft-oauth"])("keeps it closed to agents, with its limits (%s)", (provider) => {
    closed.put({ grantId: "main", label: "Main", provider, secret: { auth: "old", outboundLimits: limits } });
    store(vault, closed, details, provider, { type: "new" });
    expect(vault.list()).toEqual([]);
    expect(closed.get("main")).toMatchObject({ auth: { type: "new" }, outboundLimits: limits });
  });

  it("keeps the limits of an open account, and gives a new one the defaults", () => {
    vault.put({ grantId: "main", label: "Main", provider: "imap-smtp", secret: { auth: "old", outboundLimits: limits } });
    store(vault, closed, details, "imap-smtp", { type: "new" });
    expect(vault.get("main")).toMatchObject({ auth: { type: "new" }, outboundLimits: limits });
    store(vault, closed, { ...details, grantId: "other" }, "imap-smtp", { type: "new" });
    expect(vault.get("other")).toMatchObject({ outboundLimits: { perMinute: 10, maxRecipients: 25 } });
  });
});
