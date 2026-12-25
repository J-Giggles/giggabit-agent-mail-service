import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { settleAccounts } from "./account-manager.js";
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

  it.each(["imap-smtp", "google-oauth", "microsoft-oauth"])("adds a new account closed to agents, and never changes that when somebody signs in again (%s)", (provider) => {
    const add = (grantId: string) => store(vault, closed, join(directory, "none"), { ...details, grantId }, provider, { type: "new" });
    const places = () => [vault, closed].map((shelf) => shelf.list().map((grant) => grant.grantId));
    vault.put({ grantId: "open", label: "Open", provider, secret: { auth: "old" } });
    expect(add("new")).toBe(false);
    expect(places()).toEqual([["open"], ["new"]]);
    expect([add("new"), add("open"), add("new"), add("open")]).toEqual([false, true, false, true]);
    expect(places()).toEqual([["open"], ["new"]]);
    expect([vault.get("open"), closed.get("new")]).toMatchObject([{ auth: { type: "new" } }, { auth: { type: "new" } }]);
  });

  it("refuses the ID of another mailbox, so that a new one never takes over that agents may use it", () => {
    const other = { ...details, mailboxAddress: "private@example.com", username: "private@example.com" };
    vault.put({ grantId: "main", label: "Main", provider: "imap-smtp", secret: { auth: "old", mailboxAddress: "Owner@example.com" } });
    closed.put({ grantId: "shut", label: "Shut", provider: "imap-smtp", secret: { auth: "old", mailboxAddress: "owner@example.com" } });
    const before = [vault.get("main"), closed.get("shut")];
    for (const provider of ["imap-smtp", "google-oauth", "microsoft-oauth"]) for (const grantId of ["main", "shut"]) {
      expect(() => store(vault, closed, join(directory, "none"), { ...other, grantId }, provider, { type: "new" }), `${provider} ${grantId}`).toThrow("Choose another ID.");
    }
    expect([vault.get("main"), closed.get("shut")]).toEqual(before);
    // The same address in another spelling is the same mailbox.
    expect(store(vault, closed, join(directory, "none"), details, "imap-smtp", { type: "new" })).toBe(true);
  });

  it("keeps an account with a damaged login where it is", () => {
    for (const [file, id] of [["vault.sqlite", "open"], ["closed.sqlite", "shut"]] as const) {
      const other = new CredentialVault({ databasePath: join(directory, file), masterKey: Buffer.alloc(32, 9) });
      other.put({ grantId: id, label: id, provider: "imap-smtp", secret: { auth: "x" } });
      other.close();
    }
    expect(["open", "shut"].map((grantId) => store(vault, closed, join(directory, "none"), { ...details, grantId }, "imap-smtp", { type: "new" }))).toEqual([true, false]);
    expect([vault.get("open"), closed.get("shut")]).toMatchObject([{ auth: { type: "new" } }, { auth: { type: "new" } }]);
  });

  it("keeps who is open and who is closed when a saved copy is put back", () => {
    vault.put({ grantId: "open", label: "Open", provider: "imap-smtp", secret: { auth: "x" } });
    closed.put({ grantId: "shut", label: "Shut", provider: "imap-smtp", secret: { auth: "x" } });
    // As the upgrade saves the stored data, and as the guide puts it back.
    const copy = execFileSync("tar", ["-C", directory, "-cf", "-", "."]);
    const restored = join(directory, "restored");
    mkdirSync(restored);
    execFileSync("tar", ["-x", "-f", "-", "-C", restored], { input: copy });
    const shelves = ["vault.sqlite", "closed.sqlite"].map((file) => new CredentialVault({ databasePath: join(restored, file), masterKey: Buffer.alloc(32, 1) }));
    settleAccounts(shelves[0]!, shelves[1]!);
    expect(shelves.map((shelf) => shelf.list().map((grant) => grant.grantId))).toEqual([["open"], ["shut"]]);
    for (const shelf of shelves) shelf.close();
  });

  it("keeps the limits of an open account, and gives a new one the defaults", () => {
    vault.put({ grantId: "main", label: "Main", provider: "imap-smtp", secret: { auth: "old", outboundLimits: limits } });
    store(vault, closed, join(directory, "none"), details, "imap-smtp", { type: "new" });
    expect(vault.get("main")).toMatchObject({ auth: { type: "new" }, outboundLimits: limits });
    store(vault, closed, join(directory, "none"), { ...details, grantId: "other" }, "imap-smtp", { type: "new" });
    expect(closed.get("other")).toMatchObject({ outboundLimits: { perMinute: 10, maxRecipients: 25 } });
  });

  it("forgets the last test of the former login, and keeps the other name for sending", () => {
    const path = join(directory, "accounts.sqlite");
    const before = new AccountStore(path);
    for (const id of ["main", "other"]) before.saveCheck(id, { reason: "signin_refused", testedAt: "2026-01-01T00:00:00.000Z" });
    before.close();
    vault.put({ grantId: "main", label: "Main", provider: "imap-smtp", secret: { auth: "old", username: details.username, smtp: server, smtpUsername: "for-sending" } });
    store(vault, closed, path, details, "imap-smtp", { type: "new" });
    const after = new AccountStore(path);
    expect([after.check("main"), after.check("other")?.reason]).toEqual([undefined, "signin_refused"]);
    after.close();
    expect(vault.get("main")).toMatchObject({ smtpUsername: "for-sending" });
    const stored = vault.get("main")!;
    for (const change of [{ username: "another" }, { smtp: { ...server, host: "mail.new.example" } }]) {
      vault.put({ grantId: "main", label: "Main", provider: "imap-smtp", secret: stored });
      store(vault, closed, path, { ...details, ...change }, "imap-smtp", { type: "new" });
      expect(vault.get("main"), JSON.stringify(change)).not.toHaveProperty("smtpUsername");
    }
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
