import { chmodSync, mkdirSync, readFileSync } from "node:fs";
import { uptime } from "node:os";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { FolderCreateRefusal, ReadableRefusal } from "./provider.js";

const sendRefusals = {
  frozen: "The mail circuit breaker is open for this mailbox grant, because too many messages were sent. Only the operator can close it. Nothing was sent.",
  automatic: "The gateway refused an automatic response target: this message came from a mailing list or a program. Nothing was sent. Do not answer its sender in another way. Only send a new message to a person whose address you know.",
  already_replied: "The gateway already replied to this inbound message, or may have. Nothing was sent now. A Sent folder without the reply proves nothing, because not every provider stores one. Ask the recipient or the operator before you send it in another way.",
  too_many_recipients: "The message has more recipients than the recipient limit of this mailbox allows. Nothing was sent.",
  rate_limited: "The outbound rate limit was reached, so the mail circuit breaker opened. Only the operator can close it. Nothing was sent.",
};

export class SendRefusal extends ReadableRefusal {
  constructor(readonly reason: keyof typeof sendRefusals) {
    super(sendRefusals[reason]);
  }
}

const IDEMPOTENCY_KEY_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{7,127}$/;
export const IDEMPOTENCY_KEY_FORMAT = "use 8 to 128 ASCII letters, digits, or . _ : -, starting with a letter or digit.";
const FOLDER_CREATES_PER_MINUTE = 10;
const MINUTE_MS = 60_000;

export interface MailCircuitLimits {
  perMinute: number;
  perHour: number;
  perDay: number;
  maxRecipients: number;
}

export interface MailCircuitBreakerOptions {
  limits?: MailCircuitLimits;
  now?: () => Date;
  stateStore?: MailCircuitStateStore;
}

interface SendEvent {
  idempotencyKey: string;
  occurredAt: number;
}

interface IdempotencyEntry {
  status: "pending" | "complete";
  result?: Record<string, unknown>;
  replyToRef?: string;
  /** Digest of what was sent. Builds that did not store it left it out. */
  request?: string;
}

export interface MailCircuitState {
  events: Array<{ grantId: string; idempotencyKey: string; occurredAt: number }>;
  frozenGrantIds: string[];
  idempotency: Array<{ key: string; entry: IdempotencyEntry }>;
  repliedMessages: Array<{ grantId: string; messageRefs: string[] }>;
}

export interface MailCircuitStateStore {
  load(): MailCircuitState | undefined;
  save(state: MailCircuitState): void;
  reserveFolderCreation(grantId: string): boolean;
}

type BootClock = () => { bootId: string; elapsedMs: number };

let linuxBootId: string | undefined;

// Linux uptime is shared by service processes and independent of wall-clock changes.
function readLinuxBootClock(): ReturnType<BootClock> {
  linuxBootId ??= readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  if (!linuxBootId) throw new Error("host boot identity is unavailable");
  return { bootId: linuxBootId, elapsedMs: Math.floor(uptime() * 1000) };
}

function emptyState(): MailCircuitState {
  return { events: [], frozenGrantIds: [], idempotency: [], repliedMessages: [] };
}

function parseState(value: string): MailCircuitState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("mail circuit state is corrupt");
  }
  if (!parsed || typeof parsed !== "object") {
    throw new Error("mail circuit state is corrupt");
  }
  const state = parsed as Partial<MailCircuitState>;
  if (
    !Array.isArray(state.events) ||
    !Array.isArray(state.frozenGrantIds) ||
    !Array.isArray(state.idempotency) ||
    !Array.isArray(state.repliedMessages)
  ) {
    throw new Error("mail circuit state is corrupt");
  }
  return state as MailCircuitState;
}

export class SqliteMailCircuitStateStore implements MailCircuitStateStore {
  readonly #database: DatabaseSync;
  readonly #bootClock: BootClock;

  constructor(path: string, bootClock: BootClock = readLinuxBootClock) {
    this.#bootClock = bootClock;
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.#database = new DatabaseSync(path);
    chmodSync(path, 0o600);
    this.#database.exec(
      "PRAGMA busy_timeout=1000; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF;",
    );
    this.#database.exec(
      "CREATE TABLE IF NOT EXISTS circuit_state (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), state_json TEXT NOT NULL)",
    );
    this.#database.exec(
      "CREATE TABLE IF NOT EXISTS folder_create_slots (boot_id TEXT NOT NULL, grant_id TEXT NOT NULL, elapsed_at INTEGER NOT NULL)",
    );
  }

  load(): MailCircuitState | undefined {
    const row = this.#database.prepare("SELECT state_json FROM circuit_state WHERE singleton = 1").get() as
      | { state_json: string }
      | undefined;
    return row ? parseState(row.state_json) : undefined;
  }

  save(state: MailCircuitState): void {
    this.#database
      .prepare(
        "INSERT INTO circuit_state(singleton, state_json) VALUES (1, ?) ON CONFLICT(singleton) DO UPDATE SET state_json = excluded.state_json",
      )
      .run(JSON.stringify(state));
  }

  // Reserve a slot in a short transaction independent of outbound state updates.
  reserveFolderCreation(grantId: string): boolean {
    this.#database.exec("BEGIN IMMEDIATE");
    try {
      const { bootId, elapsedMs } = this.#bootClock();
      this.#database.prepare("DELETE FROM folder_create_slots WHERE boot_id <> ? OR elapsed_at <= ?")
        .run(bootId, elapsedMs - MINUTE_MS);
      const result = this.#database.prepare(`
        INSERT INTO folder_create_slots (boot_id, grant_id, elapsed_at)
        SELECT ?, ?, ? WHERE (SELECT COUNT(*) FROM folder_create_slots WHERE grant_id = ?) < ?
      `).run(bootId, grantId, elapsedMs, grantId, FOLDER_CREATES_PER_MINUTE);
      this.#database.exec("COMMIT");
      return result.changes > 0;
    } catch (error) {
      this.#database.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void {
    this.#database.close();
  }
}

interface ReserveInput {
  grantId: string;
  idempotencyKey: string;
  recipientCount: number;
  replyToRef?: string;
  /** Digest of the recipients and the text. */
  request?: string;
  providerLimits?: Partial<MailCircuitLimits>;
}

export type Reservation = { status: "reserved" } | { status: "duplicate"; result: Record<string, unknown> };

const UNCERTAIN_SEND_DETAIL = "The mail server may have accepted this message. A Sent folder without it proves nothing, because not every provider stores one. Ask the recipient or the operator before sending it again.";

/** Answer for a send that may or may not have happened. Repeating its key returns this and never sends. */
export function uncertainSend(grantId: string, action: "new" | "reply"): Record<string, unknown> {
  return {
    action,
    grant_id: grantId,
    success: false,
    outcome: "uncertain",
    detail: UNCERTAIN_SEND_DETAIL,
    deduplicated: false,
  };
}

/** The original may only have moved, which gives it another reference. The gateway cannot tell. */
const MAY_HAVE_MOVED_CORE = "This key was used for the reply to `reply_to_ref`. A moved message gets another reference, so that may be the message you are answering now. Nothing was sent now. If a read of `reply_to_ref` in the folder it came from says that the message was not found, it is probably the same message.";
const MAY_HAVE_MOVED_RETRY = "Use a new key only if you are really answering another message.";
const MAY_HAVE_MOVED = `${MAY_HAVE_MOVED_CORE} A Sent folder without the reply proves nothing, because not every provider stores one. If you cannot tell, ask the recipient or the operator. ${MAY_HAVE_MOVED_RETRY}`;

/** Answer for a key that was used for something else. It must not look as if this message had been sent. */
function reusedKey(first: Record<string, unknown>, answeredRef?: string): Record<string, unknown> {
  return {
    action: first.action,
    grant_id: first.grant_id,
    success: false,
    outcome: "key_reused",
    detail: `This idempotency key belongs to a message with other recipients, subject, or text. \`first_result\` is the answer for that message. ${answeredRef ? MAY_HAVE_MOVED : "Nothing was sent now. Use a new key only if this is really another message."}`,
    first_result: first,
    ...(answeredRef ? { reply_to_ref: answeredRef } : {}),
  };
}

const DEFAULT_LIMITS: MailCircuitLimits = {
  perMinute: 10,
  perHour: 50,
  perDay: 200,
  maxRecipients: 25,
};

function assertPositiveInteger(label: string, value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive integer`);
  }
}

export class MailCircuitBreaker {
  readonly #events = new Map<string, SendEvent[]>();
  readonly #folderCreateTimes = new Map<string, number[]>();
  readonly #frozenGrants = new Set<string>();
  readonly #idempotency = new Map<string, IdempotencyEntry>();
  readonly #limits: MailCircuitLimits;
  readonly #now: () => Date;
  readonly #repliedMessages = new Map<string, Set<string>>();
  readonly #stateStore: MailCircuitStateStore | undefined;

  constructor(options: MailCircuitBreakerOptions = {}) {
    this.#limits = options.limits ?? DEFAULT_LIMITS;
    this.#now = options.now ?? (() => new Date());
    this.#stateStore = options.stateStore;
    assertPositiveInteger("perMinute", this.#limits.perMinute);
    assertPositiveInteger("perHour", this.#limits.perHour);
    assertPositiveInteger("perDay", this.#limits.perDay);
    assertPositiveInteger("maxRecipients", this.#limits.maxRecipients);
    this.#restore(this.#stateStore?.load() ?? emptyState());
  }

  reserveFolderCreation(grantId: string): void {
    if (this.#stateStore) {
      if (!this.#stateStore.reserveFolderCreation(grantId)) {
        throw new FolderCreateRefusal("rateLimited");
      }
      return;
    }
    const now = Math.floor(uptime() * 1000);
    const recent = (this.#folderCreateTimes.get(grantId) ?? []).filter((time) => time > now - MINUTE_MS);
    if (recent.length >= FOLDER_CREATES_PER_MINUTE) throw new FolderCreateRefusal("rateLimited");
    this.#folderCreateTimes.set(grantId, [...recent, now]);
  }

  /** Returns the answer for a key that was already used. A send that is still running is uncertain. */
  previousResult(grantId: string, idempotencyKey: string, request?: string, replyToRef?: string): Record<string, unknown> | undefined {
    const existing = this.#idempotency.get(`${grantId}:${idempotencyKey}`);
    if (!existing) return undefined;
    const raw = existing.result ?? uncertainSend(grantId, existing.replyToRef ? "reply" : "new");
    // Refresh legacy persisted uncertain-send text so old entries never keep stale Sent-folder advice.
    const result = raw.outcome === "uncertain" ? { ...raw, detail: UNCERTAIN_SEND_DETAIL } : raw;
    const answeredRef = replyToRef && existing.replyToRef !== replyToRef ? existing.replyToRef : undefined;
    if (request && existing.request && existing.request !== request) return reusedKey(result, answeredRef);
    if (!answeredRef) return { ...result, deduplicated: true };
    const movedDetail =
      result.outcome === "uncertain"
        ? `${UNCERTAIN_SEND_DETAIL} ${MAY_HAVE_MOVED_CORE} ${MAY_HAVE_MOVED_RETRY}`
        : [result.detail, MAY_HAVE_MOVED].filter(Boolean).join(" ");
    return { ...result, deduplicated: true, reply_to_ref: answeredRef, detail: movedDetail };
  }

  reserve(input: ReserveInput): Reservation {
    if (!IDEMPOTENCY_KEY_PATTERN.test(input.idempotencyKey)) {
      throw new ReadableRefusal(`idempotency key is invalid: ${IDEMPOTENCY_KEY_FORMAT}`);
    }
    const entryKey = `${input.grantId}:${input.idempotencyKey}`;
    const previous = this.previousResult(input.grantId, input.idempotencyKey, input.request, input.replyToRef);
    if (previous) return { status: "duplicate", result: previous };
    if (this.#frozenGrants.has(input.grantId)) {
      throw new SendRefusal("frozen");
    }
    const repliedMessages = this.#repliedMessages.get(input.grantId) ?? new Set<string>();
    if (input.replyToRef && repliedMessages.has(input.replyToRef)) {
      throw new SendRefusal("already_replied");
    }
    if (!Number.isSafeInteger(input.recipientCount) || input.recipientCount <= 0) {
      throw new Error("at least one recipient is required");
    }
    const limits = this.#effectiveLimits(input.providerLimits);
    if (input.recipientCount > limits.maxRecipients) {
      throw new SendRefusal("too_many_recipients");
    }

    const now = this.#now().getTime();
    const dayAgo = now - 24 * 60 * 60 * 1_000;
    const events = (this.#events.get(input.grantId) ?? []).filter((event) => event.occurredAt > dayAgo);
    const minuteCount = events.filter((event) => event.occurredAt > now - 60_000).length;
    const hourCount = events.filter((event) => event.occurredAt > now - 60 * 60 * 1_000).length;
    if (
      minuteCount >= limits.perMinute ||
      hourCount >= limits.perHour ||
      events.length >= limits.perDay
    ) {
      this.#frozenGrants.add(input.grantId);
      this.#persist();
      throw new SendRefusal("rate_limited");
    }

    events.push({ idempotencyKey: input.idempotencyKey, occurredAt: now });
    this.#events.set(input.grantId, events);
    this.#idempotency.set(entryKey, {
      status: "pending",
      ...(input.replyToRef ? { replyToRef: input.replyToRef } : {}),
      ...(input.request ? { request: input.request } : {}),
    });
    if (input.replyToRef) {
      repliedMessages.add(input.replyToRef);
      this.#repliedMessages.set(input.grantId, repliedMessages);
    }
    try {
      this.#persist();
    } catch (error) {
      // Nothing was sent, so the same key must stay usable.
      this.#release(input.grantId, input.idempotencyKey);
      throw error;
    }
    return { status: "reserved" };
  }

  commit(grantId: string, idempotencyKey: string, result: Record<string, unknown>): void {
    const entryKey = `${grantId}:${idempotencyKey}`;
    const pendingEntry = this.#idempotency.get(entryKey);
    if (pendingEntry?.status !== "pending") {
      throw new Error("outbound reservation was not found");
    }
    this.#idempotency.set(entryKey, {
      status: "complete",
      result: structuredClone(result),
      ...(pendingEntry.replyToRef ? { replyToRef: pendingEntry.replyToRef } : {}),
      ...(pendingEntry.request ? { request: pendingEntry.request } : {}),
    });
    this.#persist();
  }

  abort(grantId: string, idempotencyKey: string): void {
    if (this.#release(grantId, idempotencyKey)) this.#persist();
  }

  /** Forgets a reservation that led to no send. */
  #release(grantId: string, idempotencyKey: string): boolean {
    const entryKey = `${grantId}:${idempotencyKey}`;
    const entry = this.#idempotency.get(entryKey);
    if (entry?.status !== "pending") return false;
    this.#idempotency.delete(entryKey);
    if (entry.replyToRef) {
      this.#repliedMessages.get(grantId)?.delete(entry.replyToRef);
    }
    const events = this.#events.get(grantId) ?? [];
    this.#events.set(
      grantId,
      events.filter((event) => event.idempotencyKey !== idempotencyKey),
    );
    return true;
  }

  reset(grantId: string): void {
    this.#frozenGrants.delete(grantId);
    this.#persist();
  }

  #persist(): void {
    if (!this.#stateStore) return;
    this.#stateStore.save({
      events: [...this.#events.entries()].flatMap(([grantId, events]) =>
        events.map((event) => ({ grantId, idempotencyKey: event.idempotencyKey, occurredAt: event.occurredAt })),
      ),
      frozenGrantIds: [...this.#frozenGrants],
      idempotency: [...this.#idempotency.entries()].map(([key, entry]) => ({ key, entry: structuredClone(entry) })),
      repliedMessages: [...this.#repliedMessages.entries()].map(([grantId, refs]) => ({
        grantId,
        messageRefs: [...refs],
      })),
    });
  }

  #effectiveLimits(providerLimits: Partial<MailCircuitLimits> | undefined): MailCircuitLimits {
    if (!providerLimits) return this.#limits;
    for (const [name, value] of Object.entries(providerLimits)) {
      if (value !== undefined) assertPositiveInteger(`provider ${name}`, value);
    }
    return {
      perMinute: Math.min(this.#limits.perMinute, providerLimits.perMinute ?? this.#limits.perMinute),
      perHour: Math.min(this.#limits.perHour, providerLimits.perHour ?? this.#limits.perHour),
      perDay: Math.min(this.#limits.perDay, providerLimits.perDay ?? this.#limits.perDay),
      maxRecipients: Math.min(this.#limits.maxRecipients, providerLimits.maxRecipients ?? this.#limits.maxRecipients),
    };
  }

  #restore(state: MailCircuitState): void {
    for (const event of state.events) {
      const events = this.#events.get(event.grantId) ?? [];
      events.push({ idempotencyKey: event.idempotencyKey, occurredAt: event.occurredAt });
      this.#events.set(event.grantId, events);
    }
    for (const grantId of state.frozenGrantIds) this.#frozenGrants.add(grantId);
    for (const item of state.idempotency) this.#idempotency.set(item.key, structuredClone(item.entry));
    for (const item of state.repliedMessages) {
      this.#repliedMessages.set(item.grantId, new Set(item.messageRefs));
    }
  }
}
