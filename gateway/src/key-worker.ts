#!/usr/bin/env node
// Opens the stored logins for a change of the master key. It runs as the account of the service and never as root, because
// that account owns the files and could have put links there. It prints counts, never names.

import { closeSync, existsSync, fsyncSync, openSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { commandOption } from "./cli-options.js";
import { readSystemdCredential } from "./credential-file.js";
import { lockState } from "./state-lock.js";
import { CredentialVault } from "./vault.js";

/** The first one always exists. */
export const VAULTS = ["vault.sqlite", "closed-accounts.sqlite"] as const;
export const nextName = (name: string) => `.next.${name}`;

export interface LoginCount {
  /** How many logins each file has, for the files that are there. */
  counts: Record<string, number>;
  readable: boolean;
}

/** Reads every login with this key. With `alone`, nobody else is at work, and it clears away what a cut-off write left. */
export function countLogins(state: string, key: Buffer, options?: { alone: boolean }): LoginCount {
  const counts: Record<string, number> = {};
  let readable = existsSync(join(state, VAULTS[0]));
  for (const name of VAULTS) {
    if (!existsSync(join(state, name))) continue;
    const vault = new CredentialVault({ databasePath: join(state, name), masterKey: key });
    try {
      const { ok, labels } = vault.checkLogins();
      counts[name] = Object.keys(labels).length;
      if (!ok) readable = false;
      // Opening the file already took back a write that was half done.
      if (options?.alone && existsSync(join(state, `${name}-journal`))) vault.clearJournal();
    } finally {
      vault.close();
    }
  }
  return { counts, readable };
}

/** Writes every login again beside the old files, and reads each one back. */
export function writeWithNextKey(state: string, key: Buffer, next: Buffer): LoginCount {
  const counts: Record<string, number> = {};
  for (const name of VAULTS) {
    rmSync(join(state, nextName(name)), { force: true });
    if (!existsSync(join(state, name))) continue;
    const vault = new CredentialVault({ databasePath: join(state, name), masterKey: key });
    try {
      counts[name] = vault.copyWithKey(join(state, nextName(name)), next);
      for (const path of [join(state, nextName(name)), state]) {
        const file = openSync(path, "r");
        fsyncSync(file);
        closeSync(file);
      }
    } finally {
      vault.close();
    }
  }
  return { counts, readable: true };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const state = commandOption(process.argv, "--state-dir");
    if (!state) throw new Error("--state-dir is required");
    const key = readSystemdCredential("mail-vault-master");
    const write = process.argv[2] === "write";
    const alone = process.argv[2] === "check-alone";
    // The service may run during a plain check. "check-alone" also proves that nobody else is at work.
    const release = write || alone ? lockState(state, 2_000, { duringKeyChange: true }) : undefined;
    const result = write ? writeWithNextKey(state, key, readSystemdCredential("mail-vault-master-next")) : countLogins(state, key, { alone });
    release?.();
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch {
    process.stderr.write("The stored logins could not be opened.\n");
    process.exitCode = 1;
  }
}
