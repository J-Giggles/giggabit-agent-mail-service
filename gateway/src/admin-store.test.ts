import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { AccountStore } from "./account-store.js";
import { store } from "./admin-main.js";
import { checkState } from "./state-check.js";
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
    store(vault, closed, join(directory, "none"), details, provider, { type: "new" });
    expect(vault.list()).toEqual([]);
    expect(closed.get("main")).toMatchObject({ auth: { type: "new" }, outboundLimits: limits });
  });

  it("keeps the limits of an open account, and gives a new one the defaults", () => {
    vault.put({ grantId: "main", label: "Main", provider: "imap-smtp", secret: { auth: "old", outboundLimits: limits } });
    store(vault, closed, join(directory, "none"), details, "imap-smtp", { type: "new" });
    expect(vault.get("main")).toMatchObject({ auth: { type: "new" }, outboundLimits: limits });
    store(vault, closed, join(directory, "none"), { ...details, grantId: "other" }, "imap-smtp", { type: "new" });
    expect(vault.get("other")).toMatchObject({ outboundLimits: { perMinute: 10, maxRecipients: 25 } });
  });

  it("forgets the last test of the former login, and keeps the other name for sending", () => {
    const path = join(directory, "accounts.sqlite");
    const before = new AccountStore(path);
    for (const id of ["main", "other"]) before.saveCheck(id, { reason: "signin_refused", testedAt: "2026-01-01T00:00:00.000Z" });
    before.close();
    vault.put({ grantId: "main", label: "Main", provider: "imap-smtp", secret: { auth: "old", username: details.username, smtpUsername: "for-sending" } });
    store(vault, closed, path, details, "imap-smtp", { type: "new" });
    const after = new AccountStore(path);
    expect([after.check("main"), after.check("other")?.reason]).toEqual([undefined, "signin_refused"]);
    after.close();
    expect(vault.get("main")).toMatchObject({ smtpUsername: "for-sending" });
    store(vault, closed, path, { ...details, username: "another" }, "imap-smtp", { type: "new" });
    expect(vault.get("main")).not.toHaveProperty("smtpUsername");
  });

  it("checks the accounts that are closed to agents too, before an upgrade relies on them", async () => {
    const report = () => checkState(vault, directory, { closed });
    expect(await report()).not.toHaveProperty("closed_accounts");
    closed.put({ grantId: "main", label: "Main", provider: "imap-smtp", secret: { auth: "x" } });
    expect(await report()).toMatchObject({ ok: true, closed_accounts: { readable: 1, unreadable: 0 }, problems: [] });
    const other = new CredentialVault({ databasePath: join(directory, "closed.sqlite"), masterKey: Buffer.alloc(32, 9) });
    other.put({ grantId: "damaged", label: "Damaged", provider: "imap-smtp", secret: { auth: "x" } });
    other.close();
    expect(await report()).toMatchObject({ ok: false, logins: { unreadable: 0 }, closed_accounts: { readable: 1, unreadable: 1 }, problems: ["closed_accounts"] });
  });
});
