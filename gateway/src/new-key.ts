import { randomBytes } from "node:crypto";
import { closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { nextName, VAULTS, type LoginCount } from "./key-worker.js";
import { KEY_CHANGE_MARK } from "./state-lock.js";

/** Its message helps the operator and holds nothing private. */
export class NewKeyError extends Error {}

export interface KeyTools {
  /** The stored data. It belongs to the account of the service, so root only renames, links, and deletes names in it. */
  state: string;
  /** The installed master key, encrypted. */
  credential: string;
  /** Only root can open this directory. It holds the record of a change, and whether the service ran. */
  notes: string;
  /** Copies of the stored data that upgrades saved. */
  savedCopies: string[];
  encrypt(key: Buffer, path: string, name: "mail-vault-master" | "mail-vault-master-next"): void;
  decrypt(path: string): Buffer;
  /** A made-up value that only the key of this host protects, as systemd writes it. */
  hostOnly(): Buffer;
  /**
   * Runs key-worker.js as the account of the service. It throws if the worker could not say anything. With `alone`, also if
   * anybody else uses the stored data, and it clears away what a cut-off write left.
   */
  countLogins(options?: { alone: boolean }): LoginCount;
  writeWithNextKey(nextCredential: string): LoginCount;
  /** Also true for a service that waits for its next start. */
  isRunning(): boolean;
  stop(): void;
  start(): void;
  /** Whether agents and the operator can use the service again. */
  check(): Promise<boolean>;
  print(text: string): void;
  /** Waits before another try. */
  pause?(): Promise<void>;
  /** Runs after every change on the disk. Only tests set it. */
  changed?(): void;
}

/*
 * The order that makes a cut at any point safe:
 *
 * 1. The new key and all logins under it are written beside the old ones. A cut here leaves rubbish, and the service goes
 *    on with the old ones.
 * 2. The record and then the mark are set. The record is root's own and says what has to come out. The mark is for the
 *    service, which does not start from here on, so no login can change. A mark without a record means nothing.
 *    Nothing that SQLite keeps beside a file during a write is left, because it would then lie beside another file.
 * 3. Links keep the old files, and renames put the new ones in place. That needs no space. A cut here is finished
 *    forward, and one before the first link is undone.
 * 4. Every login is read with the installed key. Only here can everything still go back.
 * 5. The record and the mark are removed, and the service starts. From here on nothing goes back, because logins may have changed.
 */

const oldName = (name: string) => `.old-key.${name}`;
/** What SQLite keeps beside a file while it writes. */
const sideFiles = (path: string) => ["-journal", "-wal", "-shm"].map((end) => `${path}${end}`);
const nextCredential = (tools: KeyTools) => `${tools.credential}.next`;
const workerCredential = (tools: KeyTools) => `${tools.credential}.next-worker`;
const oldCredential = (tools: KeyTools) => `${tools.credential}.old`;
const markPath = (tools: KeyTools) => join(tools.state, KEY_CHANGE_MARK);
const ranPath = (tools: KeyTools) => join(tools.notes, "service-ran");
const recordPath = (tools: KeyTools) => join(tools.notes, "record");

function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function sync(path: string): void {
  const file = openSync(path, "r");
  try {
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
}

function step(tools: KeyTools, directory: string, work: () => void): void {
  work();
  sync(directory);
  tools.changed?.();
}

/** Also where something else than a file has the name. */
function remove(tools: KeyTools, path: string): void {
  if (exists(path)) step(tools, dirname(path), () => rmSync(path, { recursive: true, force: true }));
}

/** Writes a file that is whole or absent, because its name comes last. It follows no link. */
function create(tools: KeyTools, path: string, content: string): void {
  const draft = `${path}.new`;
  rmSync(draft, { recursive: true, force: true });
  writeFileSync(draft, content, { mode: 0o600, flag: "wx", flush: true });
  step(tools, dirname(path), () => renameSync(draft, path));
}

function rememberThatItRan(tools: KeyTools): void {
  mkdirSync(tools.notes, { recursive: true, mode: 0o700 });
  sync(dirname(tools.notes));
  create(tools, ranPath(tools), "");
}

/** Keeps the old file under another name and puts the new one in its place. It can run again at any point. */
function exchange(tools: KeyTools, next: string, path: string, old: string): void {
  if (!exists(next)) return;
  if (!exists(old) && exists(path)) step(tools, dirname(path), () => linkSync(path, old));
  step(tools, dirname(path), () => renameSync(next, path));
}

function describe({ counts }: LoginCount): string {
  return JSON.stringify(VAULTS.map((name) => counts[name] ?? null));
}

/** Steps 3 to 5. Everything it needs is on the disk, so it can go on after a cut. */
async function switchOver(tools: KeyTools): Promise<void> {
  const expected = readFileSync(recordPath(tools), "utf8").trim();
  let found: LoginCount;
  try {
    for (const name of VAULTS) exchange(tools, join(tools.state, nextName(name)), join(tools.state, name), join(tools.state, oldName(name)));
    exchange(tools, nextCredential(tools), tools.credential, oldCredential(tools));
    found = await countWithPatience(tools);
  } catch {
    // It says nothing about the logins, so nothing goes back because of it.
    throw new NewKeyError("The change could not be finished just now. The service stays stopped, and nothing is lost. Run new-key again.");
  }
  if (found.readable && !exists(oldCredential(tools))) {
    // A cut came while the old files went back, and they are all back.
    endChange(tools);
    throw new NewKeyError("The change of the key was undone. The old key is in use, and nothing was changed.");
  }
  if (!found.readable || describe(found) !== expected) {
    putBack(tools);
    throw new NewKeyError("The new key did not read every login. The old key is in use again, and nothing was changed.");
  }
  endChange(tools);
  tools.print("The new master key is in use, and every login was read with it.\n");
  await startAgain(tools);
}

/** The TPM can be busy for a moment. */
async function countWithPatience(tools: KeyTools): Promise<LoginCount> {
  const pause = tools.pause?.bind(tools) ?? (() => new Promise<void>((done) => setTimeout(done, 2_000)));
  for (let tries = 1; ; tries += 1) {
    try {
      return tools.countLogins();
    } catch (error) {
      if (tries === 3) throw error;
      await pause();
    }
  }
}

/** The record goes first. A mark without one is only in the way, and the next run removes it. */
function endChange(tools: KeyTools): void {
  removeDrafts(tools);
  remove(tools, recordPath(tools));
  remove(tools, markPath(tools));
}

/** Only while the record is there. The service has not run on the new files, so the old ones are the newest. */
function putBack(tools: KeyTools): void {
  for (const name of VAULTS) {
    const old = join(tools.state, oldName(name));
    if (exists(old)) step(tools, tools.state, () => renameSync(old, join(tools.state, name)));
  }
  if (exists(oldCredential(tools))) step(tools, dirname(tools.credential), () => renameSync(oldCredential(tools), tools.credential));
  endChange(tools);
}

function removeDrafts(tools: KeyTools): void {
  for (const name of VAULTS) {
    const next = join(tools.state, nextName(name));
    for (const path of [next, ...sideFiles(next)]) remove(tools, path);
  }
  remove(tools, nextCredential(tools));
  remove(tools, workerCredential(tools));
}

async function startAgain(tools: KeyTools): Promise<void> {
  if (!exists(ranPath(tools))) return;
  try {
    if (!tools.isRunning()) tools.start();
  } catch {
    // The check below says so.
  }
  remove(tools, ranPath(tools));
  if (!(await tools.check())) {
    tools.print("The service did not pass its check. That does not concern the logins, which were all read. Look at: systemctl status giggabit-agent-mail-service\n");
  }
}

/** Brings everything into order after a cut. Returns whether an old key is kept. */
async function recover(tools: KeyTools): Promise<boolean> {
  if (exists(recordPath(tools))) {
    tools.print("An earlier change of the key was cut off. It is brought to an end now.\n");
    if (tools.isRunning()) {
      rememberThatItRan(tools);
      tools.stop();
    }
    const begun = exists(oldCredential(tools)) || oldLoginsLeft(tools);
    if (begun) await finishOrStart(tools);
    else {
      // Nothing was switched yet. The logins may have changed since they were written with the new key.
      endChange(tools);
      await startAgain(tools);
    }
  } else {
    // A mark that no change of root's belongs to. Once it is gone, systemd can start the service again.
    remove(tools, markPath(tools));
    removeDrafts(tools);
    await startAgain(tools);
  }
  return exists(oldCredential(tools));
}

async function finishOrStart(tools: KeyTools): Promise<void> {
  try {
    await switchOver(tools);
  } catch (error) {
    if (!exists(recordPath(tools))) await startAgain(tools);
    throw error;
  }
}

/**
 * Deletes what only the old key could read. The old logins go last, because they tell a later run that this one was cut
 * off.
 */
function removeOldLogins(tools: KeyTools): void {
  for (const path of tools.savedCopies) remove(tools, path);
  for (const name of VAULTS) remove(tools, join(tools.state, oldName(name)));
}

function oldLoginsLeft(tools: KeyTools): boolean {
  return VAULTS.some((name) => exists(join(tools.state, oldName(name))));
}

/** Tells whether the files with the logins were changed. Reading them does not count. */
function fingerprint(tools: KeyTools): string {
  return JSON.stringify(VAULTS.map((name) => {
    const path = join(tools.state, name);
    if (!exists(path)) return null;
    const { ino, mtimeNs, size } = lstatSync(path, { bigint: true });
    return [ino, mtimeNs, size].map(String);
  }));
}

/** How a credential is protected, for example with the TPM. systemd writes it at the start. */
function protection(credential: Buffer): string {
  return Buffer.from(credential.toString("utf8").replace(/\s/g, "").slice(0, 24), "base64").subarray(0, 16).toString("hex");
}

export async function newKey(tools: KeyTools): Promise<void> {
  if (await recover(tools)) throw new NewKeyError("The new key is in use. The old one is still kept from the last change. Before you can make another new key, delete it with the command remove-old-key.");
  // An earlier run of remove-old-key was cut off.
  if (oldLoginsLeft(tools)) removeOldLogins(tools);
  // Before anything stops, because a service with a damaged login may not start again.
  if (!tools.countLogins().readable) throw new NewKeyError("Not every stored login can be read with the current key. Reconnect or revoke the damaged ones first. Nothing was changed.");

  const key = randomBytes(32);
  try {
    tools.encrypt(key, nextCredential(tools), "mail-vault-master");
    tools.encrypt(key, workerCredential(tools), "mail-vault-master-next");
    const readBack = tools.decrypt(nextCredential(tools));
    const same = readBack.equals(key);
    readBack.fill(0);
    if (!same) throw new NewKeyError("The new key could not be stored safely.");
    // systemd goes on without the TPM when that does not answer.
    const hostOnly = protection(tools.hostOnly());
    if (protection(readFileSync(nextCredential(tools))) === hostOnly && protection(readFileSync(tools.credential)) !== hostOnly) {
      throw new NewKeyError("The TPM of this machine did not answer, so the new key would be protected less than the old one.");
    }
    for (const path of [nextCredential(tools), workerCredential(tools), dirname(tools.credential)]) sync(path);

    if (tools.isRunning()) {
      rememberThatItRan(tools);
      tools.print("The service stops now for a few seconds.\n");
      tools.stop();
    }
    // Opening the files can change them, if a write was cut off. That has to come before the fingerprint.
    tools.countLogins({ alone: true });
    const before = fingerprint(tools);
    const written = tools.writeWithNextKey(workerCredential(tools));
    remove(tools, workerCredential(tools));
    tools.print(`Logins written with the new key and read back: ${Object.values(written.counts).reduce((sum, count) => sum + count, 0)}\n`);

    mkdirSync(tools.notes, { recursive: true, mode: 0o700 });
    sync(dirname(tools.notes));
    create(tools, recordPath(tools), `${describe(written)}\n`);
    create(tools, markPath(tools), "");
    // An admin command may have started just before the mark. It fails here while one runs, or finds what one changed.
    tools.countLogins({ alone: true });
    if (fingerprint(tools) !== before) throw new NewKeyError("A login was changed at the same time. Run new-key again.");
    if (VAULTS.some((name) => [name, nextName(name)].some((file) => sideFiles(join(tools.state, file)).some(exists)))) {
      throw new NewKeyError("A write to the stored logins was cut off earlier, and what it left could not be cleared away.");
    }
    // What was cleared away must not come back after a power cut.
    sync(tools.state);
  } catch (error) {
    // The old files are all still in place. Whatever cannot be tidied up now, the next run removes.
    try {
      endChange(tools);
    } catch {
      remove(tools, recordPath(tools));
      remove(tools, markPath(tools));
    }
    await startAgain(tools);
    if (error instanceof NewKeyError) throw new NewKeyError(`${error.message} Nothing was changed.`);
    throw new NewKeyError("The new key or the logins under it could not be written. Perhaps a disk is full, the TPM did not answer, or another admin command is running. Nothing was changed.");
  } finally {
    key.fill(0);
  }
  await finishOrStart(tools);
  tools.print("The old key is still kept. Remove it for good with the command remove-old-key.\n");
}

/** Deletes the old key and everything that only it can read. There is no way back from this. */
export async function removeOldKey(tools: KeyTools): Promise<void> {
  const left = oldLoginsLeft(tools);
  if (!(await recover(tools)) && !left) throw new NewKeyError("No old key is kept.");
  const { counts, readable } = tools.countLogins();
  const missing = VAULTS.some((name) => exists(join(tools.state, oldName(name))) && counts[name] === undefined);
  if (!readable || missing) throw new NewKeyError("The current key does not read every login, so the old key stays.");
  // The key goes first. Without it, the rest is unreadable.
  remove(tools, oldCredential(tools));
  removeOldLogins(tools);
  tools.print("The old key, the logins stored with it, and the copies of the stored data from upgrades were deleted.\n");
}
