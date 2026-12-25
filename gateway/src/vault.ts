import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";

const CIPHER = "aes-256-gcm";
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const MASTER_KEY_BYTES = 32;
const VAULT_VERSION = 1;
/** How long to wait for another process, so that a renewed login is not lost to a short read. */
const BUSY_TIMEOUT_MS = 5_000;

/**
 * Which build made an installation. The first builds stored logins under another label. An installation keeps its
 * format, so that the build that made it can always read everything again. The label has no effect on security.
 */
export type StateFormat = "july" | "public";
const STATE_FORMATS: StateFormat[] = ["july", "public"];
const VAULT_LABELS: Record<StateFormat, string> = {
  july: "host-mail-vault",
  public: "giggabit-agent-mail-service-vault",
};

const GRANT_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type MailboxSecret = Record<string, JsonValue>;

export interface CredentialVaultOptions {
  databasePath: string;
  masterKey: Buffer;
  now?: () => Date;
}

export interface MailboxGrantInput {
  grantId: string;
  label: string;
  provider: string;
  secret: MailboxSecret;
  /** The new entry gets a later time than this one, also where the clock went back. */
  laterThan?: string;
}

export interface MailboxGrantSummary {
  grantId: string;
  label: string;
  provider: string;
  createdAt: string;
  updatedAt: string;
}

interface VaultRow {
  grant_id: string;
  label: string;
  provider: string;
  ciphertext: Uint8Array;
  iv: Uint8Array;
  auth_tag: Uint8Array;
  created_at: string;
  updated_at: string;
}

function assertNonEmpty(label: string, value: string): void {
  if (!value.trim()) {
    throw new Error(`${label} is required`);
  }
}

function aadFor(format: StateFormat, grantId: string, provider: string): Buffer {
  return Buffer.from(`${VAULT_LABELS[format]}:${VAULT_VERSION}:${grantId}:${provider}`, "utf8");
}

/** The stored login cannot be read with this master key under either label. */
export class UnreadableLoginError extends Error {
  constructor() {
    super("credential vault record could not be decrypted");
  }
}

function rowToSummary(row: Omit<VaultRow, "ciphertext" | "iv" | "auth_tag">): MailboxGrantSummary {
  return {
    grantId: row.grant_id,
    label: row.label,
    provider: row.provider,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class CredentialVault {
  readonly #database: DatabaseSync;
  readonly #masterKey: Buffer;
  readonly #now: () => Date;

  constructor(options: CredentialVaultOptions) {
    if (options.masterKey.length !== MASTER_KEY_BYTES) {
      throw new Error("credential vault master key must contain exactly 32 bytes");
    }
    mkdirSync(dirname(options.databasePath), { recursive: true, mode: 0o700 });
    this.#database = new DatabaseSync(options.databasePath);
    chmodSync(options.databasePath, 0o600);
    this.#masterKey = Buffer.from(options.masterKey);
    this.#now = options.now ?? (() => new Date());
    this.#database.exec(`
      PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};
      PRAGMA journal_mode = DELETE;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS mailbox_grants (
        grant_id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        provider TEXT NOT NULL,
        ciphertext BLOB NOT NULL,
        iv BLOB NOT NULL,
        auth_tag BLOB NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS vault_format (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        format TEXT NOT NULL
      ) STRICT;
    `);
  }

  /** Tells which format this vault writes. The first call decides it from the stored logins and records it. */
  stateFormat(): StateFormat {
    return this.recordedFormat() ?? this.#transaction(() => {
      const recorded = this.recordedFormat();
      if (recorded) return recorded;
      const rows = this.#rows();
      const formats = rows.map((row) => this.#decrypt(row)?.format);
      if (rows.length > 0 && formats.every((format) => format === undefined)) throw new UnreadableLoginError();
      const format = formats.includes("july") ? "july" : "public";
      this.#record(format, rows);
      return format;
    });
  }

  /** Makes this a July vault, whatever it was, or changes nothing if a login cannot be read. */
  adoptJuly(): void {
    this.#transaction(() => {
      const rows = this.#rows();
      if (rows.some((row) => !this.#decrypt(row))) throw new UnreadableLoginError();
      this.#record("july", rows);
    });
  }

  recordedFormat(): StateFormat | undefined {
    const row = this.#database.prepare("SELECT format FROM vault_format WHERE singleton = 1").get();
    if (!row) return undefined;
    const format = STATE_FORMATS.find((item) => item === row.format);
    if (!format) throw new Error("credential vault state format is unknown");
    return format;
  }

  /** Finds the format of each stored login, without changing anything. */
  checkLogins(): { ok: boolean; labels: Record<string, StateFormat | "unreadable"> } {
    const recorded = this.recordedFormat();
    const labels: Record<string, StateFormat | "unreadable"> = {};
    for (const row of this.#rows()) labels[row.grant_id] = this.#decrypt(row)?.format ?? "unreadable";
    // The July build reads only July logins, so a July vault with any other could not go back.
    const ok = Object.values(labels).every((label) => label !== "unreadable" && (recorded !== "july" || label === "july"));
    return { ok, labels };
  }

  /**
   * Makes SQLite remove the journal of a write that was cut off before it changed anything. SQLite leaves such a journal
   * where it is until the next write, so this is one that changes nothing.
   */
  clearJournal(): void {
    this.#transaction(() => {
      const version = Number(this.#database.prepare("PRAGMA user_version").get()?.user_version);
      this.#database.exec(`PRAGMA user_version = ${version}`);
    });
  }

  #rows(): VaultRow[] {
    return this.#database.prepare("SELECT * FROM mailbox_grants").all() as unknown as VaultRow[];
  }

  #record(format: StateFormat, rows: VaultRow[]): void {
    this.#database
      .prepare("INSERT INTO vault_format VALUES (1, ?) ON CONFLICT(singleton) DO UPDATE SET format = excluded.format")
      .run(format);
    if (format !== "july") return;
    const update = this.#database.prepare("UPDATE mailbox_grants SET ciphertext = ?, iv = ?, auth_tag = ? WHERE grant_id = ?");
    for (const row of rows) {
      const login = this.#decrypt(row);
      if (login?.format !== "public") continue;
      const { ciphertext, iv, authTag } = this.#encrypt(login.secret, format, row.grant_id, row.provider);
      update.run(ciphertext, iv, authTag, row.grant_id);
    }
  }

  #transaction<Result>(work: () => Result): Result {
    this.#database.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.#database.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.#database.isTransaction) this.#database.exec("ROLLBACK");
      throw error;
    }
  }

  #encrypt(secret: MailboxSecret, format: StateFormat, grantId: string, provider: string) {
    const plaintext = Buffer.from(JSON.stringify(secret), "utf8");
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv(CIPHER, this.#masterKey, iv);
    cipher.setAAD(aadFor(format, grantId, provider));
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    plaintext.fill(0);
    return { ciphertext, iv, authTag: cipher.getAuthTag() };
  }

  #decrypt(row: VaultRow): { format: StateFormat; secret: MailboxSecret } | undefined {
    for (const format of STATE_FORMATS) {
      let plaintext: Buffer | undefined;
      try {
        const decipher = createDecipheriv(CIPHER, this.#masterKey, Buffer.from(row.iv), { authTagLength: AUTH_TAG_BYTES });
        decipher.setAAD(aadFor(format, row.grant_id, row.provider));
        decipher.setAuthTag(Buffer.from(row.auth_tag));
        plaintext = Buffer.concat([decipher.update(Buffer.from(row.ciphertext)), decipher.final()]);
        const value: unknown = JSON.parse(plaintext.toString("utf8"));
        if (value && typeof value === "object" && !Array.isArray(value)) return { format, secret: value as MailboxSecret };
      } catch {
        // Not this label, or damaged.
      } finally {
        plaintext?.fill(0);
      }
    }
    return undefined;
  }

  put(input: MailboxGrantInput): void {
    if (!GRANT_ID_PATTERN.test(input.grantId)) {
      throw new Error("grantId is invalid");
    }
    assertNonEmpty("label", input.label);
    assertNonEmpty("provider", input.provider);
    const { ciphertext, iv, authTag } = this.#encrypt(input.secret, this.stateFormat(), input.grantId, input.provider);
    const now = new Date(Math.max(this.#now().getTime(), input.laterThan ? Date.parse(input.laterThan) + 1 : 0)).toISOString();

    this.#database
      .prepare(`
        INSERT INTO mailbox_grants (
          grant_id, label, provider, ciphertext, iv, auth_tag, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(grant_id) DO UPDATE SET
          label = excluded.label,
          provider = excluded.provider,
          ciphertext = excluded.ciphertext,
          iv = excluded.iv,
          auth_tag = excluded.auth_tag,
          updated_at = excluded.updated_at
      `)
      .run(input.grantId, input.label, input.provider, ciphertext, iv, authTag, now, now);
  }

  /**
   * Writes every login into a new file under another key, and reads each one back. Labels, dates, and the format stay,
   * so every version that can read this vault can read the new one. It refuses a vault with a damaged login.
   */
  copyWithKey(path: string, masterKey: Buffer): number {
    const rows = this.#rows();
    const copy = new CredentialVault({ databasePath: path, masterKey });
    try {
      copy.#transaction(() => {
        const recorded = this.recordedFormat();
        if (recorded) copy.#database.prepare("INSERT INTO vault_format VALUES (1, ?)").run(recorded);
        for (const row of rows) {
          const login = this.#decrypt(row);
          if (!login) throw new UnreadableLoginError();
          const { ciphertext, iv, authTag } = copy.#encrypt(login.secret, login.format, row.grant_id, row.provider);
          copy.#database.prepare("INSERT INTO mailbox_grants VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
            .run(row.grant_id, row.label, row.provider, ciphertext, iv, authTag, row.created_at, row.updated_at);
        }
      });
      const written = copy.#rows();
      const same = written.length === rows.length && rows.every((row) => {
        const other = written.find((item) => item.grant_id === row.grant_id);
        return other && other.label === row.label && other.provider === row.provider && other.created_at === row.created_at &&
          other.updated_at === row.updated_at && isDeepStrictEqual(copy.#decrypt(other), this.#decrypt(row));
      });
      if (!same || copy.recordedFormat() !== this.recordedFormat()) throw new Error("the copied vault differs");
      return rows.length;
    } finally {
      copy.close();
    }
  }

  get(grantId: string): MailboxSecret | null {
    const row = this.#database
      .prepare("SELECT * FROM mailbox_grants WHERE grant_id = ?")
      .get(grantId) as VaultRow | undefined;
    if (!row) {
      return null;
    }
    const login = this.#decrypt(row);
    if (!login) throw new UnreadableLoginError();
    return login.secret;
  }

  list(): MailboxGrantSummary[] {
    const rows = this.#database
      .prepare(`
        SELECT grant_id, label, provider, created_at, updated_at
        FROM mailbox_grants
        ORDER BY grant_id
      `)
      .all() as Array<Omit<VaultRow, "ciphertext" | "iv" | "auth_tag">>;
    return rows.map(rowToSummary);
  }

  revoke(grantId: string): boolean {
    const result = this.#database.prepare("DELETE FROM mailbox_grants WHERE grant_id = ?").run(grantId);
    return result.changes > 0;
  }

  close(): void {
    this.#database.close();
    this.#masterKey.fill(0);
  }
}
