import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { countLogins, writeWithNextKey } from "./key-worker.js";
import { newKey, removeOldKey, type KeyTools } from "./new-key.js";
import { lockState, StateInUseError } from "./state-lock.js";
import { CredentialVault } from "./vault.js";

const OLD = Buffer.alloc(32, 5);
const secret = (name: string) => ({ mailboxAddress: `${name}@example.com`, auth: { type: "password", password: `PLANTED-${name}` } });

/** A made-up host: a directory, a service, and stand-ins for systemd. */
class Host {
  running = true;
  printed = "";
  healthy = true;
  protection = "T";
  /** What the service does as soon as it runs. */
  onStart: () => void = () => undefined;

  constructor(readonly root: string) {}

  get state() { return join(this.root, "state"); }
  get credential() { return join(this.root, "etc", "key"); }

  tools(change: Partial<KeyTools> = {}): KeyTools {
    const wrap = (key: Buffer, protection: string) => Buffer.from(Buffer.concat([Buffer.alloc(16, protection), Buffer.from(key.map((byte) => byte ^ 0xa5))]).toString("base64"));
    return {
      state: this.state, credential: this.credential, notes: join(this.root, "notes"), savedCopies: [join(this.root, "state.tar")],
      encrypt: (key, path) => writeFileSync(path, wrap(key, this.protection), { mode: 0o600 }),
      decrypt: (path) => this.key(path),
      hostOnly: () => wrap(Buffer.from("probe"), "H"),
      countLogins: (options) => {
        if (options?.alone) lockState(this.state, 0, { duringKeyChange: true })();
        return countLogins(this.state, this.key(), options);
      },
      writeWithNextKey: (next) => writeWithNextKey(this.state, this.key(), this.key(next)),
      isRunning: () => this.running,
      stop: () => { this.running = false; },
      start: () => this.start(),
      check: async () => this.healthy && this.running,
      print: (text) => { this.printed += text; },
      pause: async () => undefined,
      ...change,
    };
  }

  key(path = this.credential): Buffer {
    return Buffer.from(Buffer.from(readFileSync(path, "utf8"), "base64").subarray(16).map((byte) => byte ^ 0xa5));
  }

  /** As the real service: it refuses to start during a change, and with logins that it cannot read. */
  start(): void {
    lockState(this.state, 0)();
    if (!countLogins(this.state, this.key()).readable) throw new Error("the service did not start");
    this.running = true;
    this.onStart();
  }

  add(id: string, file = "vault.sqlite"): void {
    const vault = new CredentialVault({ databasePath: join(this.state, file), masterKey: this.key() });
    vault.put({ grantId: id, label: id, provider: "imap-smtp", secret: secret(id) });
    vault.close();
  }

  /** Every login that a key reads, in all files that may hold some. */
  logins(key = this.key(), all = false): Record<string, unknown> {
    const found: Record<string, unknown> = {};
    for (const name of readdirSync(this.state).filter((item) => (all ? item.includes("vault") || item.includes("accounts") : ["vault.sqlite", "closed-accounts.sqlite"].includes(item)))) {
      if (name.endsWith("-journal")) continue;
      const vault = new CredentialVault({ databasePath: join(this.state, name), masterKey: key });
      for (const [id, label] of Object.entries(vault.checkLogins().labels)) if (label !== "unreadable") found[`${all ? "" : `${name}/`}${id}`] = vault.get(id);
      vault.close();
    }
    return found;
  }
}

describe("a new master key", () => {
  let host: Host;

  beforeEach(() => {
    host = new Host(mkdtempSync(join(tmpdir(), "new-key-")));
    mkdirSync(host.state, { mode: 0o700 });
    mkdirSync(join(host.root, "etc"));
    host.tools().encrypt(OLD, host.credential, "mail-vault-master");
    host.add("one");
    const vault = new CredentialVault({ databasePath: join(host.state, "vault.sqlite"), masterKey: OLD });
    vault.adoptJuly();
    vault.close();
    host.add("two");
    host.add("three", "closed-accounts.sqlite");
    writeFileSync(join(host.root, "state.tar"), "readable with the old key");
  });
  afterEach(() => rmSync(host.root, { recursive: true, force: true }));

  it("writes every login again, keeps the format, and deletes the old key only on request", async () => {
    const before = host.logins();
    expect(Object.keys(before)).toHaveLength(3);
    await newKey(host.tools());
    expect([host.logins(), host.running, host.key().equals(OLD)]).toEqual([before, true, false]);
    const vault = new CredentialVault({ databasePath: join(host.state, "vault.sqlite"), masterKey: host.key() });
    // An older version reads only this format.
    expect([vault.recordedFormat(), vault.checkLogins().labels]).toEqual(["july", { one: "july", two: "july" }]);
    vault.close();
    expect(Object.keys(host.logins(OLD, true))).toHaveLength(3);
    await expect(newKey(host.tools())).rejects.toThrow("remove-old-key");

    await removeOldKey(host.tools());
    expect([host.logins(), host.logins(OLD, true), existsSync(join(host.root, "state.tar"))]).toEqual([before, {}, false]);
    expect(readdirSync(join(host.root, "etc"))).toEqual(["key"]);
    expect(readdirSync(host.state).filter((name) => /key|next/.test(name))).toEqual([]);
    await expect(removeOldKey(host.tools())).rejects.toThrow("No old key");
    expect(host.printed).not.toContain("PLANTED");
  });

  type Cut = { root: string; running: boolean };
  /** Runs something and keeps a copy of the whole disk after each change, as a power cut would leave it. */
  async function cutsOf(at: Host, work: (tools: KeyTools) => Promise<void>, change: Partial<KeyTools> = {}): Promise<Cut[]> {
    const cuts: Cut[] = [];
    const cut = () => {
      const root = `${at.root}-${cuts.length}`;
      cpSync(at.root, root, { recursive: true, preserveTimestamps: true });
      cuts.push({ root, running: at.running });
    };
    const plain = at.tools(change);
    await work(at.tools({
      ...change,
      changed: cut,
      encrypt: (...values) => { plain.encrypt(...values); cut(); },
      stop: () => { cut(); plain.stop(); cut(); },
      start: () => { plain.start(); cut(); },
      writeWithNextKey: (next) => { const count = plain.writeWithNextKey(next); cut(); return count; },
    })).catch(() => undefined);
    return cuts;
  }
  const unreadable = (at: Host): Partial<KeyTools> => {
    let calls = 0;
    const plain = at.tools();
    return { countLogins: (options) => { calls += 1; const found = plain.countLogins(options); return calls === 4 ? { ...found, readable: false } : found; } };
  };
  /** Goes on after a cut, with or without a restart of the machine. Whatever changes after the restart has to stay. */
  async function goOn(cut: Cut, restart: boolean, before: Record<string, unknown>, name: string): Promise<boolean> {
    const at = new Host(`${cut.root}-on`);
    cpSync(cut.root, at.root, { recursive: true, preserveTimestamps: true });
    let blocked = false;
    try {
      at.running = cut.running;
      if (restart) {
        at.running = false;
        try { at.start(); } catch (error) { expect(error, name).toBeInstanceOf(StateInUseError); blocked = true; }
      }
      const expected = { ...before };
      if (at.running) {
        at.add("later");
        expected["vault.sqlite/later"] = secret("later");
      }
      // The first run may only finish or undo the earlier one.
      for (let run = 0; run < 2; run += 1) await newKey(at.tools()).catch((error: Error) => expect(error.message, name).toMatch(/still kept|undone|in use again/));
      expect([at.logins(), at.running, at.key().equals(OLD)], name).toEqual([expected, true, false]);
      await removeOldKey(at.tools());
      expect([at.logins(), at.logins(OLD, true), existsSync(join(at.root, "state.tar"))], name).toEqual([expected, {}, false]);
      expect(readdirSync(at.state).filter((item) => /key|next/.test(item)), name).toEqual([]);
    } finally {
      rmSync(at.root, { recursive: true, force: true });
    }
    return blocked;
  }

  it("can lose power after any change on the disk. Logins that change after the restart stay", async () => {
    const before = host.logins();
    let blocked = 0;
    for (const [flow, change] of [["change", {}], ["undo", unreadable(host)]] as const) {
      const at = new Host(`${host.root}-${flow}`);
      cpSync(host.root, at.root, { recursive: true });
      const cuts = await cutsOf(at, newKey, flow === "undo" ? unreadable(at) : change);
      try {
        expect(cuts.length).toBeGreaterThan(14);
        for (const [index, cut] of cuts.entries()) for (const restart of [false, true]) {
          if (await goOn(cut, restart, before, `${flow} ${index}, restart ${String(restart)}`)) blocked += 1;
        }
      } finally {
        for (const { root } of [...cuts, at]) rmSync(root, { recursive: true, force: true });
      }
    }
    // Between the first rename and the last check, the service must not start.
    expect(blocked).toBeGreaterThan(8);
  }, 120_000);

  it("can lose power again while it recovers, and while it deletes the old key", async () => {
    const before = host.logins();
    const first = await cutsOf(host, newKey);
    const finished = first.at(-1)!;
    try {
      for (const [index, cut] of first.entries()) {
        const at = new Host(cut.root);
        at.running = cut.running;
        const second = await cutsOf(at, newKey);
        // Every third is enough here, and another one each time.
        for (const [inner, again] of second.entries()) if ((inner + index) % 3 === 0) await goOn(again, false, before, `cut ${index}, then ${inner}`);
        for (const { root } of second) rmSync(root, { recursive: true, force: true });
      }
      const at = new Host(finished.root);
      for (const [index, cut] of (await cutsOf(at, removeOldKey)).entries()) {
        const on = new Host(cut.root);
        // Either there is still something to delete, or everything is gone.
        await removeOldKey(on.tools()).catch((error: Error) => expect(error.message).toContain("No old key"));
        expect([on.logins(), on.logins(OLD, true), existsSync(join(on.root, "state.tar"))], `delete ${index}`).toEqual([before, {}, false]);
        rmSync(on.root, { recursive: true, force: true });
      }
    } finally {
      for (const { root } of first) rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  const beside = (at: Host) => readdirSync(at.state).filter((name) => /-(journal|wal|shm)$/.test(name) && !name.startsWith("state-lock"));
  /** Leaves a stored file as a killed process does: in the middle of a write that SQLite takes back, or keeps for WAL. */
  function interruptWrite(at: Host, name: string, kind: "begun" | "half written" | "write-ahead"): void {
    const path = join(at.state, name);
    const database = new DatabaseSync(path);
    if (kind === "write-ahead") database.exec("PRAGMA journal_mode = WAL; UPDATE mailbox_grants SET label = 'only in the log'");
    else {
      // With a tiny cache, SQLite has to write to the file before the end.
      if (kind === "half written") database.exec("PRAGMA cache_size = 1");
      database.exec("BEGIN IMMEDIATE; UPDATE mailbox_grants SET ciphertext = zeroblob(200000)");
    }
    const names = ["", "-journal", "-wal", "-shm"].filter((end) => existsSync(`${path}${end}`));
    for (const end of names) cpSync(`${path}${end}`, join(at.root, `kept${end}`));
    database.close();
    for (const end of names) cpSync(join(at.root, `kept${end}`), `${path}${end}`);
    expect(names).toEqual(kind === "write-ahead" ? ["", "-wal", "-shm"] : ["", "-journal"]);
    // SQLite takes a write back only if the journal has a valid start.
    if (kind !== "write-ahead") expect(readFileSync(`${path}-journal`)[0] === 0).toBe(kind === "begun");
  }

  it.each(["begun", "half written", "write-ahead"] as const)("clears away what a killed write left beside the old files: %s", async (kind) => {
    const before = host.logins();
    for (const when of ["earlier", "at the stop"]) {
      const at = new Host(`${host.root}-${when.replaceAll(" ", "-")}`);
      cpSync(host.root, at.root, { recursive: true });
      const leave = () => { for (const name of ["vault.sqlite", "closed-accounts.sqlite"]) interruptWrite(at, name, kind); };
      if (when === "earlier") leave();
      const cuts = await cutsOf(at, async (tools) => {
        const stop = tools.stop;
        await newKey({ ...tools, stop: () => { stop(); if (when !== "earlier") leave(); } });
      });
      try {
        expect([at.logins(), at.running, at.key().equals(OLD), beside(at)], when).toEqual([before, true, false, []]);
        const begun = cuts.map(({ root }) => new Host(root)).filter((cut) => readdirSync(cut.state).some((name) => name.startsWith(".old-key.")));
        expect(begun.length).toBeGreaterThan(4);
        // Beside a new file, it could bring back a part of the old one.
        for (const cut of begun) expect(beside(cut), when).toEqual([]);
        for (const [index, cut] of cuts.entries()) await goOn(cut, true, before, `${when}, cut ${index}`);
      } finally {
        for (const { root } of [...cuts, at]) rmSync(root, { recursive: true, force: true });
      }
    }
  }, 60_000);

  it("changes nothing while something is left beside the old files", async () => {
    const before = host.logins();
    const plain = host.tools();
    const cuts = await cutsOf(host, async (tools) => {
      await expect(newKey(tools)).rejects.toThrow("cut off earlier");
    }, { countLogins: (options) => {
      const found = plain.countLogins(options);
      if (options?.alone) writeFileSync(join(host.state, "closed-accounts.sqlite-journal"), Buffer.alloc(512));
      return found;
    } });
    for (const { root } of cuts) {
      expect(readdirSync(join(root, "state")).filter((name) => name.startsWith(".old-key."))).toEqual([]);
      rmSync(root, { recursive: true, force: true });
    }
    expect([host.logins(), host.running, host.key().equals(OLD)]).toEqual([before, true, true]);
  });

  it("does not start a service that was stopped on purpose, whenever the change is cut off", async () => {
    host.running = false;
    const before = host.logins();
    const cuts = await cutsOf(host, newKey);
    for (const [index, { root }] of cuts.entries()) {
      const at = new Host(root);
      at.running = false;
      for (let run = 0; run < 2; run += 1) await newKey(at.tools()).catch(() => undefined);
      expect([at.logins(), at.running, at.key().equals(OLD)], `cut ${index}`).toEqual([before, false, false]);
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  it("deletes the saved copy too when remove-old-key was cut off and new-key comes next", async () => {
    await newKey(host.tools());
    const cuts = await cutsOf(host, removeOldKey);
    for (const { root } of cuts) {
      const at = new Host(root);
      if (existsSync(`${at.credential}.old`)) continue;
      await newKey(at.tools({ countLogins: () => ({ counts: {}, readable: false }) })).catch(() => undefined);
      expect([existsSync(join(root, "state.tar")), at.logins(OLD, true)]).toEqual([false, {}]);
    }
    for (const { root } of cuts) rmSync(root, { recursive: true, force: true });
  });

  it("undoes a change that was cut off just after its mark, because a login may have changed before", async () => {
    const cuts = await cutsOf(host, newKey, { countLogins: (options) => {
      if (options?.alone && existsSync(join(host.state, ".key-change"))) throw new Error("cut");
      return countLogins(host.state, host.key());
    } });
    const cut = cuts.find(({ root }) => existsSync(join(root, "state", ".key-change")))!;
    const at = new Host(cut.root);
    at.running = false;
    const vault = new CredentialVault({ databasePath: join(at.state, "vault.sqlite"), masterKey: at.key() });
    vault.put({ grantId: "one", label: "one", provider: "imap-smtp", secret: secret("newer") });
    vault.close();
    await newKey(at.tools());
    expect(at.logins()["vault.sqlite/one"]).toEqual(secret("newer"));
    for (const { root } of cuts) rmSync(root, { recursive: true, force: true });
  });

  it("is not led astray by a mark that root did not set", async () => {
    await newKey(host.tools());
    const mark = join(host.state, ".key-change");
    for (const plant of [
      () => writeFileSync(mark, "[9,9]"), () => mkdirSync(join(mark, "deep"), { recursive: true }), () => symlinkSync("/nowhere", mark),
      () => execFileSync("mkfifo", [mark]), () => mkdirSync(`${mark}.new`),
    ]) {
      host.add("newer");
      plant();
      host.running = false;
      await expect(newKey(host.tools())).rejects.toThrow("still kept");
      expect([host.logins()["vault.sqlite/newer"], host.key().equals(OLD)]).toEqual([secret("newer"), false]);
      rmSync(`${mark}.new`, { recursive: true, force: true });
      expect(existsSync(mark)).toBe(false);
      host.running = true;
    }
  });

  it("does not let anybody start who waited for the lock while the change began", () => {
    const release = lockState(host.state, 0);
    const mark = join(host.state, ".key-change");
    // SQLite calls this while it waits for the lock.
    const exec = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql: string) {
      if (sql === "BEGIN EXCLUSIVE") { release(); writeFileSync(mark, ""); }
    });
    expect(() => lockState(host.state, 0)).toThrow("new-key again");
    exec.mockRestore();
    rmSync(mark);
    lockState(host.state, 0)();
  });

  it("never goes back after the service has run, even when its check fails", async () => {
    host.healthy = false;
    host.onStart = () => host.add("renewed");
    await newKey(host.tools());
    expect(host.logins()).toHaveProperty("vault.sqlite/renewed");
    expect(host.key().equals(OLD)).toBe(false);
    expect(host.printed).toContain("did not pass its check");
  });

  it("keeps everything when the check itself fails, and finishes with the next run", async () => {
    const before = host.logins();
    let calls = 0;
    const plain = host.tools();
    const busy = host.tools({ countLogins: (options) => { calls += 1; if (calls >= 4) throw new Error("the TPM is busy"); return plain.countLogins(options); } });
    await expect(newKey(busy)).rejects.toThrow("Run new-key again");
    expect(host.running).toBe(false);
    expect(() => host.start()).toThrow(StateInUseError);
    await expect(newKey(host.tools())).rejects.toThrow("still kept");
    expect([host.logins(), host.running]).toEqual([before, true]);
  });

  it("puts the old files back when the new key does not read every login", async () => {
    const before = host.logins();
    let calls = 0;
    const plain = host.tools();
    await expect(newKey(host.tools({ countLogins: (options) => { calls += 1; const found = plain.countLogins(options); return calls === 4 ? { ...found, readable: false } : found; } })))
      .rejects.toThrow("The old key is in use again");
    expect([host.logins(), host.running, host.key().equals(OLD)]).toEqual([before, true, true]);
    expect(readdirSync(host.state).filter((name) => /key|next/.test(name))).toEqual([]);
  });

  it("changes nothing when it cannot begin safely", async () => {
    const before = host.logins();
    const plain = host.tools();
    const full = Object.assign(new Error("no space"), { code: "ENOSPC" });
    const cases: Array<[string, Partial<KeyTools>]> = [
      ["disk is full", { encrypt: () => { throw full; } }],
      ["disk is full", { writeWithNextKey: () => { throw full; } }],
      ["The TPM of this machine did not answer", { encrypt: (...values) => { host.protection = "H"; plain.encrypt(...values); host.protection = "T"; } }],
      ["could not be stored safely", { decrypt: () => Buffer.alloc(32) }],
      ["A login was changed at the same time", { writeWithNextKey: (next) => { const count = plain.writeWithNextKey(next); host.add("meanwhile"); return count; } }],
    ];
    for (const [message, change] of cases) {
      await expect(newKey(host.tools(change)), message).rejects.toThrow(message);
      expect(host.logins(), message).toMatchObject(before);
      expect([host.running, host.key().equals(OLD)], message).toEqual([true, true]);
      expect([...readdirSync(host.state), ...readdirSync(join(host.root, "etc"))].filter((name) => /-key|next|\.old/.test(name)), message).toEqual([]);
    }
    expect(host.logins()).toHaveProperty("vault.sqlite/meanwhile");
    // An admin command that waits for an answer.
    const release = lockState(host.state, 0);
    await expect(newKey(host.tools())).rejects.toThrow("Nothing was changed");
    release();
    // systemd tries again by itself, and nothing is in the way any more.
    host.start();
    expect(host.running).toBe(true);
  });

  it("refuses damaged logins before the service stops, and a lost file before anything is deleted", async () => {
    const other = new CredentialVault({ databasePath: join(host.state, "vault.sqlite"), masterKey: Buffer.alloc(32, 9) });
    other.put({ grantId: "bad", label: "Bad", provider: "imap-smtp", secret: secret("bad") });
    other.close();
    let stops = 0;
    await expect(newKey(host.tools({ stop: () => { stops += 1; } }))).rejects.toThrow("damaged");
    expect(stops).toBe(0);
    const repaired = new CredentialVault({ databasePath: join(host.state, "vault.sqlite"), masterKey: OLD });
    repaired.revoke("bad");
    repaired.close();

    await newKey(host.tools());
    rmSync(join(host.state, "vault.sqlite"));
    await expect(removeOldKey(host.tools())).rejects.toThrow("the old key stays");
    expect(Object.keys(host.logins(OLD, true))).toHaveLength(3);
  });

  it("keeps the new files private", async () => {
    await newKey(host.tools());
    for (const path of [join(host.state, "vault.sqlite"), join(host.state, "closed-accounts.sqlite"), host.credential, `${host.credential}.old`]) {
      expect(statSync(path).mode & 0o777, path).toBe(0o600);
    }
  });
});
