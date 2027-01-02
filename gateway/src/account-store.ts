import { chmodSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { checkReasons, type CheckReason } from "./connection-check.js";

export interface StoredCheck {
  reason: CheckReason;
  testedAt: string;
}

export interface PendingRevocation {
  id: string;
  label: string;
  address: string;
  provider: "google" | "microsoft" | "password";
  removed_at: string;
  text: string;
}

/** Results of tests, inbox sync timestamps, and pending provider-revocation reminders. Holds no secret or token. */
export class AccountStore {
  readonly #database: DatabaseSync;

  constructor(path: string) {
    this.#database = new DatabaseSync(path);
    try {
      chmodSync(path, 0o600);
      const [result] = this.#database.prepare("PRAGMA quick_check").all();
      if (result?.quick_check !== "ok") throw new Error("the stored results are damaged");
    } catch (error) {
      this.#database.close();
      throw error;
    }
    this.#database.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = DELETE;
      CREATE TABLE IF NOT EXISTS account_checks (
        grant_id TEXT PRIMARY KEY, reason TEXT NOT NULL, tested_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS account_syncs (
        grant_id TEXT PRIMARY KEY, synced_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS pending_revocations (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        address TEXT NOT NULL,
        provider TEXT NOT NULL,
        removed_at TEXT NOT NULL,
        text TEXT NOT NULL
      ) STRICT;
    `);
  }

  check(grantId: string): StoredCheck | undefined {
    const row = this.#database.prepare("SELECT reason, tested_at FROM account_checks WHERE grant_id = ?").get(grantId);
    if (!row || !Object.hasOwn(checkReasons, String(row.reason))) return undefined;
    return { reason: row.reason as CheckReason, testedAt: String(row.tested_at) };
  }

  saveCheck(grantId: string, check: StoredCheck): void {
    this.#database
      .prepare("INSERT INTO account_checks VALUES (?, ?, ?) ON CONFLICT(grant_id) DO UPDATE SET reason = excluded.reason, tested_at = excluded.tested_at")
      .run(grantId, check.reason, check.testedAt);
  }

  forgetCheck(grantId: string): void {
    this.#database.prepare("DELETE FROM account_checks WHERE grant_id = ?").run(grantId);
    this.#database.prepare("DELETE FROM account_syncs WHERE grant_id = ?").run(grantId);
  }

  sync(grantId: string): string | null {
    const row = this.#database.prepare("SELECT synced_at FROM account_syncs WHERE grant_id = ?").get(grantId);
    return row && typeof row.synced_at === "string" ? row.synced_at : null;
  }

  saveSync(grantId: string, syncedAt: string): void {
    this.#database
      .prepare("INSERT INTO account_syncs VALUES (?, ?) ON CONFLICT(grant_id) DO UPDATE SET synced_at = excluded.synced_at")
      .run(grantId, syncedAt);
  }

  listPendingRevocations(): PendingRevocation[] {
    const rows = this.#database
      .prepare("SELECT id, label, address, provider, removed_at, text FROM pending_revocations ORDER BY removed_at DESC, id ASC")
      .all();
    return rows.map((row) => ({
      id: String(row.id),
      label: String(row.label),
      address: String(row.address),
      provider: (row.provider === "google" || row.provider === "microsoft" ? row.provider : "password"),
      removed_at: String(row.removed_at),
      text: String(row.text),
    }));
  }

  savePendingRevocation(entry: PendingRevocation): void {
    this.#database
      .prepare(
        "INSERT INTO pending_revocations VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET label = excluded.label, address = excluded.address, provider = excluded.provider, removed_at = excluded.removed_at, text = excluded.text",
      )
      .run(entry.id, entry.label, entry.address, entry.provider, entry.removed_at, entry.text);
  }

  dismissPendingRevocation(id: string): boolean {
    const result = this.#database.prepare("DELETE FROM pending_revocations WHERE id = ?").run(id);
    return Number(result.changes) > 0;
  }

  /** Forgets accounts that no longer exist, so that a new one with the same ID starts fresh. */
  keepOnly(grantIds: string[]): void {
    for (const table of ["account_checks", "account_syncs"] as const) {
      for (const row of this.#database.prepare(`SELECT grant_id FROM ${table}`).all()) {
        if (!grantIds.includes(String(row.grant_id))) {
          this.#database.prepare(`DELETE FROM ${table} WHERE grant_id = ?`).run(String(row.grant_id));
        }
      }
    }
  }

  close(): void {
    this.#database.close();
  }
}

/** It holds only results of tests, so a damaged one is replaced. */
export function openAccountStore(path: string): AccountStore {
  try {
    return new AccountStore(path);
  } catch {
    rmSync(path, { force: true });
    return new AccountStore(path);
  }
}
