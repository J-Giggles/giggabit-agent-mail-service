import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createCipheriv, hkdfSync, randomBytes } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { deriveAuditKey } from "./audit-key.js";
import { revokeMailboxGrant } from "./grant-revocation.js";
import { checkState } from "./state-check.js";
import { lockState, StateInUseError } from "./state-lock.js";
import { CredentialVault } from "./vault.js";

// Written out by hand, so that a change to the stored labels fails these tests.
const LABELS = { july: "host-mail-vault", public: "giggabit-agent-mail-service-vault" };
const AUDIT_LABELS = { july: "host-mail-audit-v1", public: "giggabit-agent-mail-service-audit-v1" };
type Format = keyof typeof LABELS;

const KEY = Buffer.alloc(32, 9);
const SECRET = { kind: "synthetic" };
const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function setup() {
  const directory = await mkdtemp(join(tmpdir(), "state-format-"));
  directories.push(directory);
  const databasePath = join(directory, "vault.sqlite");
  const open = (masterKey = KEY) => new CredentialVault({ databasePath, masterKey: Buffer.from(masterKey) });
  open().close();
  const query = (sql: string, ...values: Array<string | Uint8Array>) => {
    const database = new DatabaseSync(databasePath);
    try {
      return database.prepare(sql).all(...values) as Array<Record<string, unknown>>;
    } finally {
      database.close();
    }
  };
  /** Stores a login exactly as one of the builds does. */
  const store = (grantId: string, format: Format, { provider = "imap-smtp", secret = SECRET as object } = {}) => {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", KEY, iv);
    cipher.setAAD(Buffer.from(`${LABELS[format]}:1:${grantId}:${provider}`));
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(secret)), cipher.final()]);
    query("INSERT INTO mailbox_grants VALUES (?, ?, ?, ?, ?, ?, ?, ?)", grantId, "Synthetic", provider, ciphertext, iv, cipher.getAuthTag(), "2026-07-12", "2026-07-12");
  };
  const damage = (grantId: string) => query("UPDATE mailbox_grants SET auth_tag = ? WHERE grant_id = ?", randomBytes(16), grantId);
  /** Which build can read a login. A separate check with the real older build showed that these labels are right. */
  const labelOf = (grantId: string) => {
    const vault = open();
    try {
      return vault.checkLogins().labels[grantId];
    } finally {
      vault.close();
    }
  };
  const record = () => query("SELECT format FROM vault_format").map((row) => row.format);
  return { damage, databasePath, directory, labelOf, open, query, record, store };
}

const put = (vault: CredentialVault, grantId: string) =>
  vault.put({ grantId, label: "Synthetic", provider: "imap-smtp", secret: SECRET });

describe("Stored logins of either build", () => {
  it.each<Format>(["july", "public"])("reads %s logins and keeps writing that format", async (format) => {
    const { labelOf, open, record, store } = await setup();
    store("old", format);
    const vault = open();
    expect(vault.get("old")).toEqual(SECRET);
    put(vault, "old");
    put(vault, "new");
    vault.close();
    expect(record()).toEqual([format]);
    expect([labelOf("old"), labelOf("new")]).toEqual([format, format]);
  });

  it("uses the public format for a new vault, and July when any login has it", async () => {
    const fresh = await setup();
    const vault = fresh.open();
    expect(vault.stateFormat()).toBe("public");
    vault.close();
    const mixed = await setup();
    mixed.store("a", "public");
    mixed.store("b", "july");
    const second = mixed.open();
    expect(second.stateFormat()).toBe("july");
    expect([second.get("a"), second.get("b")]).toEqual([SECRET, SECRET]);
    second.close();
    // The July build must be able to read every login after a rollback.
    expect([mixed.labelOf("a"), mixed.labelOf("b")]).toEqual(["july", "july"]);
  });

  it.each<Format>(["july", "public"])("refuses changed, moved, and foreign %s logins", async (format) => {
    const { damage, open, query, store } = await setup();
    for (const grantId of ["changed", "moved", "renamed", "intact"]) store(grantId, format);
    damage("changed");
    query("UPDATE mailbox_grants SET provider = 'google-oauth' WHERE grant_id = 'moved'");
    query("UPDATE mailbox_grants SET grant_id = 'other' WHERE grant_id = 'renamed'");
    const vault = open();
    for (const grantId of ["changed", "moved", "other"]) expect(() => vault.get(grantId)).toThrow("could not be decrypted");
    expect(vault.get("intact")).toEqual(SECRET);
    vault.close();
    const wrongKey = open(Buffer.alloc(32, 8));
    expect(() => wrongKey.get("intact")).toThrow("could not be decrypted");
    wrongKey.close();
  });

  it("records nothing when no login can be read, but still lists and removes them", async () => {
    const { damage, open, record, store } = await setup();
    store("only", "july");
    damage("only");
    const vault = open();
    expect(() => vault.stateFormat()).toThrow("could not be decrypted");
    expect(() => put(vault, "new")).toThrow("could not be decrypted");
    expect(record()).toEqual([]);
    expect(vault.list()).toHaveLength(1);
    expect(vault.revoke("only")).toBe(true);
    vault.close();
  });

  it("refuses a format that it does not know", async () => {
    const { open, query } = await setup();
    query("INSERT INTO vault_format VALUES (1, 'later')");
    const vault = open();
    expect(() => vault.stateFormat()).toThrow("state format is unknown");
    vault.close();
  });

  it("adopts the July format for an empty vault and over a public record", async () => {
    const { labelOf, open, record, store } = await setup();
    const empty = open();
    expect(empty.stateFormat()).toBe("public");
    put(empty, "a");
    empty.close();
    store("b", "july");
    expect(labelOf("a")).toBe("public");
    const vault = open();
    vault.adoptJuly();
    put(vault, "c");
    vault.close();
    expect(record()).toEqual(["july"]);
    expect(["a", "b", "c"].map(labelOf)).toEqual(["july", "july", "july"]);
  });

  it("changes nothing when it cannot adopt the July format for every login", async () => {
    const { damage, open, query, record, store } = await setup();
    store("a", "public");
    store("b", "july");
    damage("b");
    const before = query("SELECT * FROM mailbox_grants ORDER BY grant_id");
    const vault = open();
    expect(() => vault.adoptJuly()).toThrow("could not be decrypted");
    vault.close();
    expect(record()).toEqual([]);
    expect(query("SELECT * FROM mailbox_grants ORDER BY grant_id")).toEqual(before);
  });

  it.each(["google-oauth", "microsoft-oauth", "imap-smtp"])("deletes a %s login that cannot be read, and says so", async (provider) => {
    const { damage, open, store } = await setup();
    store("damaged", "july", { provider });
    damage("damaged");
    const vault = open();
    await expect(revokeMailboxGrant(vault, "damaged", async () => new Response(null, { status: 500 }))).resolves.toBe("unreadable");
    expect(vault.list()).toEqual([]);
    vault.close();
  });

  it("keeps the audit key of the build that made the installation", () => {
    for (const format of ["july", "public"] as const) {
      expect(deriveAuditKey(KEY, format)).toEqual(Buffer.from(hkdfSync("sha256", KEY, Buffer.alloc(0), AUDIT_LABELS[format], 32)));
    }
  });
});

describe("Built admin command", () => {
  const gateway = fileURLToPath(new URL("../", import.meta.url));
  let installation: string;
  let build: string;
  beforeAll(async () => {
    installation = await mkdtemp(join(gateway, "node_modules", ".state-format-"));
    build = join(installation, "dist");
    await writeFile(join(installation, "package.json"), '{"type":"module","version":"0.0.0"}');
    execFileSync(join(gateway, "node_modules", ".bin", "tsc"), ["-p", "tsconfig.build.json", "--outDir", build], { cwd: gateway });
  }, 30_000);
  afterAll(async () => {
    if (installation) await rm(installation, { recursive: true, force: true });
  });

  const admin = async (directory: string, ...options: string[]) => {
    await writeFile(join(directory, "mail-vault-master"), KEY, { mode: 0o600 });
    const { status, stderr, stdout } = spawnSync(process.execPath, [join(build, "admin-main.js"), ...options, "--state-dir", directory], {
      encoding: "utf8",
      env: { ...process.env, CREDENTIALS_DIRECTORY: directory },
      input: "",
    });
    return { status, stderr, stdout };
  };

  it("contains the labels that tell the builds apart", async () => {
    const built = await readFile(join(build, "vault.js"), "utf8");
    expect(built).toContain(`"${LABELS.july}"`);
    expect(built).toContain(`"${LABELS.public}"`);
  });

  it("checks an attachment through the compiled .js check process", async () => {
    const { ProcessAttachmentChecker } = await import(pathToFileURL(join(build, "attachment-checker.js")).href) as typeof import("./attachment-checker.js");
    const checker = new ProcessAttachmentChecker();
    await expect(checker.check({
      filename: "table.csv",
      contentType: "text/csv",
      content: Buffer.from("a,b\n1,2\n"),
    })).resolves.toMatchObject({ contentType: "text/csv", spreadsheetFormulaRisk: false });
    await expect(checker.check({
      filename: "table.csv",
      contentType: "text/csv",
      content: Buffer.from([0x00, 0x01, 0x02]),
    })).rejects.toMatchObject({ reason: "invalid_content" });
  }, 20_000);

  it("runs when started through a symlink", async () => {
    const { directory } = await setup();
    const link = join(directory, "admin-link.js");
    await symlink(join(build, "admin-main.js"), link);
    await writeFile(join(directory, "mail-vault-master"), KEY, { mode: 0o600 });
    const { status, stdout } = spawnSync(process.execPath, [link, "check-state", "--state-dir", directory], {
      encoding: "utf8",
      env: { ...process.env, CREDENTIALS_DIRECTORY: directory },
      input: "",
    });
    expect(status).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({ ok: true, problems: [] });

    const isolatedEnv = { PATH: process.env.PATH ?? "" };
    const operatorLink = join(directory, "operator-link.js");
    await symlink(join(build, "operator-cli.js"), operatorLink);
    const operatorRes = spawnSync(process.execPath, [operatorLink, "unknown-command"], {
      encoding: "utf8",
      env: isolatedEnv,
      input: "",
    });
    expect(operatorRes.status).toBe(1);
    expect(operatorRes.stderr).toContain("This command is unknown.");

    const workerLink = join(directory, "key-worker-link.js");
    await symlink(join(build, "key-worker.js"), workerLink);
    const workerRes = spawnSync(process.execPath, [workerLink, "check"], {
      encoding: "utf8",
      env: isolatedEnv,
      input: "",
    });
    expect(workerRes.status).toBe(1);
    expect(workerRes.stderr).toContain("The stored logins could not be opened.");
  });

  it("checks the state without changing it, and adopts July only on request", async () => {
    const { directory, record, store } = await setup();
    store("synthetic-a", "july");
    store("synthetic-b", "public");
    const check = await admin(directory, "check-state");
    expect(JSON.parse(check.stdout)).toEqual({ ok: true, state_format: null, logins: { july: 1, public: 1, unreadable: 0 }, problems: [] });
    expect(check.status).toBe(0);
    expect(record()).toEqual([]);
    const adopted = await admin(directory, "check-state", "--adopt-july");
    expect(JSON.parse(adopted.stdout)).toEqual({ ok: true, state_format: "july", logins: { july: 2, public: 0, unreadable: 0 }, problems: [] });
    expect(adopted.status).toBe(0);
    expect(adopted.stdout + adopted.stderr).not.toContain("synthetic-");
  });

  it.each<[string, string, (state: Awaited<ReturnType<typeof setup>>) => Promise<string[] | void>]>([
    ["a login with send limits that the service refuses", "send_limits", async ({ store }) => {
      store("a", "july", { secret: { outboundLimits: { perDay: 0 } } });
    }],
    ["a damaged login when adopting July", "adopt_july", async ({ damage, store }) => {
      store("a", "july");
      damage("a");
      return ["--adopt-july"];
    }],
    ["a damaged login", "logins", async ({ damage, store }) => {
      store("a", "july");
      damage("a");
    }],
    ["a public login in a July vault", "logins", async ({ query, store }) => {
      query("INSERT INTO vault_format VALUES (1, 'july')");
      store("a", "public");
    }],
    ["damaged send state", "send_state", async ({ directory }) => {
      const database = new DatabaseSync(join(directory, "outbound-state.sqlite"));
      database.exec("CREATE TABLE circuit_state (singleton INTEGER PRIMARY KEY, state_json TEXT NOT NULL); INSERT INTO circuit_state VALUES (1, '{}')");
      database.close();
    }],
    ["send state that only the service would trip over", "send_state", async ({ directory }) => {
      const database = new DatabaseSync(join(directory, "outbound-state.sqlite"));
      database.exec("CREATE TABLE circuit_state (singleton INTEGER PRIMARY KEY, state_json TEXT NOT NULL)");
      const state = { events: [null], frozenGrantIds: [], idempotency: [], repliedMessages: [] };
      database.prepare("INSERT INTO circuit_state VALUES (1, ?)").run(JSON.stringify(state));
      database.close();
    }],
    ["a damaged audit log", "audit", async ({ directory }) => {
      await writeFile(join(directory, "audit.sqlite"), "not a database ".repeat(100));
    }],
    ["a broken export policy", "operator_policy", async ({ directory }) => {
      await writeFile(join(directory, "operator.json"), "{}");
      await writeFile(join(directory, "attachment-export.json"), "{");
      return ["--operator-config", join(directory, "operator.json")];
    }],
    ["a broken operator policy", "operator_policy", async ({ directory }) => {
      await writeFile(join(directory, "operator.json"), "{");
      return ["--operator-config", join(directory, "operator.json")];
    }],
    ...(process.getuid?.() !== 0
      ? [["a valid operator policy not owned by root", "operator_policy", async ({ directory }) => {
          await writeFile(join(directory, "operator.json"), "{}", { mode: 0o640 });
          return ["--operator-config", join(directory, "operator.json")];
        }] as [string, string, (state: Awaited<ReturnType<typeof setup>>) => Promise<string[] | void>]]
      : []),
  ])("fails the check for %s", async (_name, problem, prepare) => {
    const state = await setup();
    const options = (await prepare(state)) ?? [];
    const { status, stdout } = await admin(state.directory, "check-state", ...options);
    expect(status).toBe(1);
    expect(JSON.parse(stdout)).toMatchObject({ ok: false, problems: expect.arrayContaining([problem]) });
  });

  it("checks operator policy content as well as file permissions in checkState", async () => {
    const { directory, open } = await setup();
    const operatorConfig = join(directory, "operator.json");
    const exportConfig = join(directory, "attachment-export.json");
    const policyOwnerUid = process.getuid?.() ?? 0;
    const vault = open();
    try {
      await writeFile(operatorConfig, "{}", { mode: 0o640 });
      await chmod(operatorConfig, 0o640);
      await writeFile(exportConfig, JSON.stringify({ enabled: true, grant_ids: ["a"] }), { mode: 0o640 });
      await chmod(exportConfig, 0o640);
      // Positive control: valid policies with trusted owner and mode pass cleanly.
      await expect(checkState(vault, directory, { operatorConfig, policyOwnerUid })).resolves.toMatchObject({
        ok: true,
        problems: [],
      });

      // Broken export policy content fails operator_policy even when permissions are trusted.
      await writeFile(exportConfig, "{", { mode: 0o640 });
      await chmod(exportConfig, 0o640);
      await expect(checkState(vault, directory, { operatorConfig, policyOwnerUid })).resolves.toMatchObject({
        ok: false,
        problems: ["operator_policy"],
      });

      // Broken operator policy content fails operator_policy even when permissions are trusted.
      await rm(exportConfig);
      await writeFile(operatorConfig, "{", { mode: 0o640 });
      await chmod(operatorConfig, 0o640);
      await expect(checkState(vault, directory, { operatorConfig, policyOwnerUid })).resolves.toMatchObject({
        ok: false,
        problems: ["operator_policy"],
      });

      // Valid JSON with group-writable mode fails operator_policy.
      await writeFile(operatorConfig, "{}", { mode: 0o660 });
      await chmod(operatorConfig, 0o660);
      await expect(checkState(vault, directory, { operatorConfig, policyOwnerUid })).resolves.toMatchObject({
        ok: false,
        problems: ["operator_policy"],
      });
    } finally {
      vault.close();
    }
  });

  it("does not adopt July when anything else is wrong", async () => {
    const { directory, record, store } = await setup();
    store("a", "public", { secret: { outboundLimits: { perDay: 0 } } });
    const { status, stdout } = await admin(directory, "check-state", "--adopt-july");
    expect(status).toBe(1);
    expect(JSON.parse(stdout)).toEqual({ ok: false, state_format: null, logins: { july: 0, public: 1, unreadable: 0 }, problems: ["send_limits"] });
    expect(record()).toEqual([]);
  });

  it("refuses a check option that it does not know", async () => {
    const { directory } = await setup();
    const { status, stderr, stdout } = await admin(directory, "check-state", "--adopt-jul");
    expect([status, stdout]).toEqual([1, ""]);
    expect(stderr).toContain("check-state does not know the option --adopt-jul.");
  });

  // Spawns three sequential built admin-main.js subprocesses, so give it the same 30s timeout as the multi-spawn tests below.
  it.each([false, true])("asks to revoke unreadable logins before it asks for a new one (format recorded: %s)", async (recorded) => {
    const { damage, directory, open, record, store } = await setup();
    store("a", "july");
    if (recorded) {
      const vault = open();
      vault.stateFormat();
      vault.close();
    }
    damage("a");
    expect(record()).toEqual(recorded ? ["july"] : []);
    for (const command of ["add-password", "add-microsoft", "add-google"]) {
      const { status, stderr, stdout } = await admin(directory, command);
      expect([status, stdout]).toEqual([1, ""]);
      expect(stderr).toContain("No stored login can be read with the current master key.");
    }
  }, 30_000);

  it("does not run beside another process that uses the stored data", async () => {
    const { directory } = await setup();
    const release = lockState(directory);
    expect(() => lockState(directory, 0)).toThrow(StateInUseError);
    for (const command of ["list", "reset-circuit"]) {
      const { status, stderr } = await admin(directory, command);
      expect(stderr).toContain("The mail service or another admin command is using the stored data.");
      expect(status).toBe(3);
    }
    release();
    expect((await admin(directory, "list")).status).toBe(0);
  }, 30_000);

  it("keeps the service from starting beside another process that uses the stored data", async () => {
    const { directory } = await setup();
    const release = lockState(directory);
    const { status, stderr } = spawnSync(process.execPath, [
      join(build, "service-main.js"), "--state-dir", directory, "--runtime-dir", directory, "--host", "127.0.0.1", "--port", "1",
    ], { encoding: "utf8", env: { ...process.env, CREDENTIALS_DIRECTORY: directory } });
    release();
    expect(stderr).toContain("The mail service or another admin command is using the stored data.");
    expect(status).toBe(1);
  }, 30_000);

  it("waits for a short read by another process instead of losing a renewed login", async () => {
    const { databasePath, open } = await setup();
    const vault = open();
    put(vault, "a");
    const reader = spawn(process.execPath, ["-e", `
      const { DatabaseSync } = require("node:sqlite");
      const database = new DatabaseSync(process.argv[1]);
      database.exec("BEGIN EXCLUSIVE");
      console.log("locked");
      setTimeout(() => database.close(), 300);
    `, databasePath], { stdio: ["ignore", "pipe", "inherit"] });
    await once(reader.stdout, "data");
    vault.put({ grantId: "a", label: "Synthetic", provider: "imap-smtp", secret: { kind: "renewed" } });
    expect(vault.get("a")).toEqual({ kind: "renewed" });
    vault.close();
  });

  it("frees the stored data when its owner is killed", async () => {
    const { directory } = await setup();
    const owner = spawn(process.execPath, ["--input-type=module", "-e", `
      const { lockState } = await import(${JSON.stringify(join(build, "state-lock.js"))});
      globalThis.release = lockState(process.argv[1]);
      console.log("locked");
      setInterval(() => {}, 1000);
    `, directory], { stdio: ["ignore", "pipe", "inherit"] });
    await once(owner.stdout, "data");
    expect(() => lockState(directory, 0)).toThrow(StateInUseError);
    owner.kill("SIGKILL");
    await once(owner, "exit");
    lockState(directory, 0)();
  });
});
