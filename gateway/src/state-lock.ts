import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export class StateInUseError extends Error {
  constructor(message = "The mail service or another admin command is using the stored data. Stop it and try again.") {
    super(message);
  }
}

/** Root puts it here while the stored logins and the master key may not belong together. */
export const KEY_CHANGE_MARK = ".key-change";

/**
 * Makes this process the only one that uses the stored data, until it calls the returned function or ends. The send
 * state is loaded once and saved whole, so a second process could bring back an older copy and allow a repeated send.
 */
export function lockState(directory: string, waitMs = 2_000, options: { duringKeyChange?: boolean } = {}): () => void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  // Whoever started now could change logins that the unfinished change then replaces.
  const refuseDuringKeyChange = () => {
    if (options.duringKeyChange || !existsSync(join(directory, KEY_CHANGE_MARK))) return;
    throw new StateInUseError("A change of the master key was cut off. Run the admin command new-key again.");
  };
  refuseDuringKeyChange();
  const path = join(directory, "state-lock.sqlite");
  const database = new DatabaseSync(path);
  try {
    chmodSync(path, 0o600);
    database.exec(`PRAGMA busy_timeout = ${waitMs}`);
    // SQLite holds this as a file lock, which the system releases however the process ends.
    database.exec("BEGIN EXCLUSIVE");
    // The change may have begun while this process waited.
    refuseDuringKeyChange();
  } catch (error) {
    database.close();
    if ((error as { errcode?: unknown }).errcode === SQLITE_BUSY) throw new StateInUseError();
    throw error;
  }
  return () => database.close();
}

const SQLITE_BUSY = 5;
