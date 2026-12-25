import { chmodSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { checkReasons, type CheckReason } from "./connection-check.js";

export interface StoredCheck {
  reason: CheckReason;
  testedAt: string;
}

/** Results of tests, in a file of its own that older versions do not open. It holds no address and no login. */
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
  }

  /** Forgets accounts that no longer exist, so that a new one with the same ID starts fresh. */
  keepOnly(grantIds: string[]): void {
    for (const row of this.#database.prepare("SELECT grant_id FROM account_checks").all()) {
      if (!grantIds.includes(String(row.grant_id))) this.#database.prepare("DELETE FROM account_checks WHERE grant_id = ?").run(String(row.grant_id));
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
