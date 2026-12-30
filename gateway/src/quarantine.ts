import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, rm, rmdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

const ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const ATTACHMENT_REF_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,4095}$/;
const DEFAULT_LIFETIME_MS = 24 * 60 * 60 * 1_000;
const DEFAULT_MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
/** Quarantine is usually held in memory, so what it keeps is limited too. */
const DEFAULT_MAX_RUN_BYTES = 100 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 300 * 1024 * 1024;

/** Every scan loads the whole signature database, so one run cannot fill the queue for all others. */
const MAX_SCANS_PER_RUN = 4;

export type QuarantineFullScope = "run" | "shared" | "shared_empty";

/** An attachment that was not kept for a reason that the operator should be able to see. */
export class QuarantineRefusal extends Error {
  readonly scope: QuarantineFullScope | undefined;

  constructor(readonly reason: "busy" | "quarantine_full", scope?: QuarantineFullScope) {
    super(reason === "busy" ? "too many attachments are being scanned" : "attachment quarantine is full");
    this.scope = reason === "quarantine_full" ? (scope ?? "shared") : undefined;
  }
}

export class ScannerBusyError extends QuarantineRefusal {
  constructor() {
    super("busy");
  }
}

/** What an agent may read about a refusal that is only temporary. It shows that the service is busy or full, and no more. */
export const BUSY_FOR_AGENTS = "Too many attachments are being scanned. Try again in a minute.";
export const RUN_FULL_FOR_AGENTS = "There is no more room for attachments in this run. Discard attachments that you no longer need, or end the run.";
export const SHARED_FULL_FOR_AGENTS = "There is no more room for attachments now. Try again later when other runs finish.";
export const FULL_FOR_AGENTS = "There is no more room for attachments now. Discard attachments that you no longer need, end the run, or try again later when other runs finish.";

/** What quarantine knows about one run. A run that has ended keeps this object, but nobody can add to it. */
export interface QuarantineRun {
  readonly id: string;
  /** When the identity of the run ends, at the latest. Nobody can ask for its files after that. */
  endsAt: number;
  ended: boolean;
  scanning: number;
  readonly files: Map<string, number>;
  readonly handles: Map<string, QuarantinedAttachment>;
}

export interface AttachmentScanner {
  scan(path: string): Promise<{ clean: boolean; signature?: string }>;
}

/** Scans the exact in-memory bytes that will be exported, so no file can be swapped after the scan. */
export interface AttachmentContentScanner {
  scanContent(content: Buffer): Promise<{ clean: boolean }>;
}

export interface AttachmentQuarantineOptions {
  root: string;
  scanner: AttachmentScanner;
  now?: () => Date;
  lifetimeMs?: number;
  maxAttachmentBytes?: number;
  maxRunBytes?: number;
  maxTotalBytes?: number;
}

interface StoreAttachmentInput {
  runId: string;
  /** From `track`, taken before the download began, so that a run which ended meanwhile is noticed. */
  run?: QuarantineRun;
  grantId?: string;
  attachmentRef: string;
  filename: string;
  contentType: string;
  content: Buffer;
  /** Called after the scan, before the file can be used or replaces an earlier copy. If it throws, nothing is kept. */
  beforeKeeping?: () => void;
}

export interface QuarantinedAttachment {
  attachment_ref: string;
  filename: string;
  content_type: string;
  path: string;
  expires_at: string;
  grant_id?: string;
}

function assertId(label: string, value: string): void {
  if (!ID_PATTERN.test(value)) {
    throw new Error(`${label} is invalid`);
  }
}

function assertAttachmentRef(value: string): void {
  if (!ATTACHMENT_REF_PATTERN.test(value)) throw new Error("attachmentRef is invalid");
}

function safeFilename(filename: string): string {
  const value = basename(filename.replaceAll("\0", "")).trim();
  return value && value !== "." && value !== ".." ? value : "attachment.bin";
}

/** Two mailboxes can have the same attachment reference, because it names only the folder and the message. */
function handleKey(attachmentRef: string, grantId: string | undefined): string {
  return JSON.stringify([grantId ?? null, attachmentRef]);
}

export class AttachmentQuarantine {
  readonly #runs = new Map<string, QuarantineRun>();
  readonly #lifetimeMs: number;
  readonly #maxAttachmentBytes: number;
  readonly #maxRunBytes: number;
  readonly #maxTotalBytes: number;
  readonly #now: () => Date;
  readonly #root: string;
  readonly #scanner: AttachmentScanner;

  constructor(options: AttachmentQuarantineOptions) {
    this.#root = options.root;
    this.#scanner = options.scanner;
    this.#now = options.now ?? (() => new Date());
    this.#lifetimeMs = options.lifetimeMs ?? DEFAULT_LIFETIME_MS;
    this.#maxAttachmentBytes = options.maxAttachmentBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES;
    this.#maxRunBytes = options.maxRunBytes ?? DEFAULT_MAX_RUN_BYTES;
    this.#maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
  }

  /** Finds or begins a run. `endsAt` is the end of the caller's identity. */
  track(runId: string, endsAt?: string): QuarantineRun {
    assertId("runId", runId);
    const latest = endsAt === undefined ? this.#now().getTime() + this.#lifetimeMs : new Date(endsAt).getTime();
    let run = this.#runs.get(runId);
    if (run && run.endsAt <= this.#now().getTime()) {
      // The identity behind the old run has ended, so its files belong to nobody. It does not lend them to the new one.
      this.#runs.delete(runId);
      void this.#end(run).catch(() => undefined);
      run = undefined;
    }
    if (!run) {
      run = { id: runId, endsAt: latest, ended: false, scanning: 0, files: new Map(), handles: new Map() };
      this.#runs.set(runId, run);
    }
    run.endsAt = Math.max(run.endsAt, latest);
    return run;
  }

  async store(input: StoreAttachmentInput): Promise<QuarantinedAttachment> {
    const run = input.run ?? this.track(input.runId);
    if (run.id !== input.runId) throw new Error("runId is invalid");
    assertAttachmentRef(input.attachmentRef);
    if (!input.contentType.trim()) {
      throw new Error("attachment content type is required");
    }
    if (input.content.length > this.#maxAttachmentBytes) {
      throw new Error("attachment exceeds the quarantine size limit");
    }
    if (run.scanning >= MAX_SCANS_PER_RUN) throw new QuarantineRefusal("busy");
    run.scanning += 1;
    try {
      return await this.#scanAndKeep(run, input);
    } finally {
      run.scanning -= 1;
    }
  }

  async #scanAndKeep(run: QuarantineRun, input: StoreAttachmentInput): Promise<QuarantinedAttachment> {
    const runDirectory = join(this.#root, run.id);
    const path = join(runDirectory, randomUUID());
    if (this.#fullScope(run, input.content.length)) await this.#endRunsWithoutIdentity();
    // No await between these lines, so that two downloads cannot both take the last space.
    if (run.ended) throw new Error("the run has ended");
    const fullScope = this.#fullScope(run, input.content.length);
    if (fullScope) throw new QuarantineRefusal("quarantine_full", fullScope);
    run.files.set(path, input.content.length);
    try {
      await mkdir(this.#root, { recursive: true, mode: 0o700 });
      await chmod(this.#root, 0o700);
      await mkdir(runDirectory, { recursive: true, mode: 0o700 });
      await chmod(runDirectory, 0o700);
      await writeFile(path, input.content, { flag: "wx", mode: 0o600 });
      await chmod(path, 0o600);
      if (!(await this.#scanner.scan(path)).clean) throw new Error("attachment failed malware scanning");
      if (run.ended) throw new Error("the run has ended");
      input.beforeKeeping?.();
    } catch (error) {
      await this.#remove(run, path);
      throw error;
    }
    const attachment = {
      attachment_ref: input.attachmentRef,
      filename: safeFilename(input.filename),
      content_type: input.contentType,
      path,
      expires_at: new Date(Math.min(this.#now().getTime() + this.#lifetimeMs, run.endsAt)).toISOString(),
      ...(input.grantId === undefined ? {} : { grant_id: input.grantId }),
    };
    const key = handleKey(input.attachmentRef, input.grantId);
    const previous = run.handles.get(key);
    run.handles.set(key, attachment);
    if (previous) await this.#remove(run, previous.path);
    return attachment;
  }

  #fullScope(run: QuarantineRun, bytes: number): QuarantineFullScope | undefined {
    const sum = (files: Map<string, number>) => [...files.values()].reduce((total, size) => total + size, 0);
    const runBytes = sum(run.files);
    if (runBytes + bytes > this.#maxRunBytes) return "run";
    const total = [...this.#runs.values()].reduce((all, item) => all + sum(item.files), 0);
    if (total + bytes > this.#maxTotalBytes) return runBytes > 0 ? "shared" : "shared_empty";
    return undefined;
  }

  async #remove(run: QuarantineRun, path: string): Promise<void> {
    await rm(path, { force: true });
    run.files.delete(path);
    // The last file of an ended run takes the directory with it. While a run goes on, another download may be using it.
    if (run.ended) await this.#removeDirectory(run.id);
  }

  /** A launcher that was killed never says that its run is over, but its identity ends anyway. */
  async #endRunsWithoutIdentity(): Promise<void> {
    const now = this.#now().getTime();
    for (const run of [...this.#runs.values()]) if (run.endsAt <= now) await this.#end(run);
  }

  /** Ends exactly this run. Another one with the same name may have begun meanwhile, and keeps its files. */
  async #end(run: QuarantineRun): Promise<void> {
    if (this.#runs.get(run.id) === run) this.#runs.delete(run.id);
    // From here on, a file that is still being written or scanned removes itself.
    run.ended = true;
    run.handles.clear();
    for (const path of [...run.files.keys()]) await this.#remove(run, path);
    await this.#removeDirectory(run.id);
  }

  /** Works only when the directory is empty. */
  async #removeDirectory(runId: string): Promise<void> {
    if (!this.#runs.has(runId)) await rmdir(join(this.#root, runId)).catch(() => undefined);
  }

  /** An attachment that was stored for a mailbox grant is found only with that grant. */
  resolve(runId: string, attachmentRef: string, grantId?: string): QuarantinedAttachment {
    assertId("runId", runId);
    assertAttachmentRef(attachmentRef);
    const attachment = this.#runs.get(runId)?.handles.get(handleKey(attachmentRef, grantId));
    if (!attachment) throw new Error("quarantined attachment handle was not found for this run");
    return attachment;
  }

  /** Resolves an unexpired attachment only for the run and mailbox grant that downloaded it. */
  resolveForGrant(runId: string, grantId: string, attachmentRef: string): QuarantinedAttachment {
    const attachment = this.resolve(runId, attachmentRef, grantId);
    if (new Date(attachment.expires_at).getTime() <= this.#now().getTime()) {
      throw new Error("quarantined attachment handle was not found for this grant");
    }
    return attachment;
  }

  /** Reads a quarantined file without following links. Returns undefined when it exceeds maxBytes. */
  async read(attachment: QuarantinedAttachment, maxBytes: number): Promise<Buffer | undefined> {
    const file = await open(attachment.path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const info = await file.stat();
      if (!info.isFile()) throw new Error("quarantined attachment is not a regular file");
      if (info.size > maxBytes) return undefined;
      const content = Buffer.alloc(info.size);
      const { bytesRead } = await file.read(content, 0, info.size, 0);
      if (bytesRead !== info.size) throw new Error("quarantined attachment could not be read");
      return content;
    } finally {
      await file.close();
    }
  }

  /** Gives up one attachment of a run. Returns whether there was one. If a step fails, the agent can try again. */
  async discard(runId: string, grantId: string, attachmentRef: string, beforeRemoving?: () => Promise<void>): Promise<boolean> {
    assertAttachmentRef(attachmentRef);
    const run = this.#runs.get(runId);
    const key = handleKey(attachmentRef, grantId);
    const attachment = run?.handles.get(key);
    if (!run || !attachment) return false;
    await beforeRemoving?.();
    await this.#remove(run, attachment.path);
    // A new download may have taken its place meanwhile.
    if (run.handles.get(key) === attachment) run.handles.delete(key);
    return true;
  }

  /** Drops everything that was downloaded from one mailbox, in every run. */
  forgetGrant(grantId: string): void {
    for (const run of this.#runs.values()) {
      for (const [key, attachment] of run.handles) {
        if (attachment.grant_id !== grantId) continue;
        run.handles.delete(key);
        // Nobody can reach the file any more. If it cannot be removed now, the regular cleanup does it.
        void this.#remove(run, attachment.path).catch(() => undefined);
      }
    }
  }

  async cleanupRun(runId: string): Promise<void> {
    assertId("runId", runId);
    const run = this.#runs.get(runId);
    if (run) await this.#end(run);
    // Without a run object, only files of an earlier process can be there.
    else await rm(join(this.#root, runId), { recursive: true, force: true });
  }

  async cleanupExpired(): Promise<void> {
    await this.#endRunsWithoutIdentity();
    let runs;
    try {
      runs = await readdir(this.#root, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const cutoff = this.#now().getTime() - this.#lifetimeMs;
    for (const run of runs) {
      const runPath = join(this.#root, run.name);
      if (!run.isDirectory()) {
        await rm(runPath, { force: true });
        continue;
      }
      const entries = await readdir(runPath, { withFileTypes: true });
      for (const entry of entries) {
        const path = join(runPath, entry.name);
        const info = await lstat(path);
        if (!entry.isFile() || info.mtimeMs <= cutoff) {
          await rm(path, { recursive: true, force: true });
          this.#forgetPath(path);
        }
      }
      await this.#removeDirectory(run.name);
    }
  }

  #forgetPath(path: string): void {
    for (const run of this.#runs.values()) {
      run.files.delete(path);
      for (const [key, attachment] of run.handles) {
        if (attachment.path === path) run.handles.delete(key);
      }
    }
  }
}
