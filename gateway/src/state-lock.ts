import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export class StateInUseError extends Error {
  constructor() {
    super("The mail service or another admin command is using the stored data. Stop it and try again.");
  }
}

/**
 * Makes this process the only one that uses the stored data, until it calls the returned function or ends. The send
 * state is loaded once and saved whole, so a second process could bring back an older copy and allow a repeated send.
 */
export function lockState(directory: string, waitMs = 2_000): () => void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, "state-lock.sqlite");
  const database = new DatabaseSync(path);
  try {
    chmodSync(path, 0o600);
    database.exec(`PRAGMA busy_timeout = ${waitMs}`);
    // SQLite holds this as a file lock, which the system releases however the process ends.
    database.exec("BEGIN EXCLUSIVE");
  } catch (error) {
    database.close();
    if ((error as { errcode?: unknown }).errcode === SQLITE_BUSY) throw new StateInUseError();
    throw error;
  }
  return () => database.close();
}

const SQLITE_BUSY = 5;
