import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  AttachmentExportRefusal, type AttachmentExportRefusalReason, type AttachmentToCheck, type ExportableAttachment,
} from "./attachment-export.js";

/** Looks at a file from a sender and says what it is, or refuses it. */
export interface AttachmentChecker {
  check(input: AttachmentToCheck): Promise<ExportableAttachment>;
}

type Reply = { ready?: true; checked?: ExportableAttachment; refused?: AttachmentExportRefusalReason };

const PROCESS_URL = new URL(
  import.meta.url.endsWith(".ts") ? "./attachment-check-process.ts" : "./attachment-check-process.js",
  import.meta.url,
);

/**
 * Checks each file in a process of its own, as messages are parsed. A file that is slow to check cannot hold up the
 * gateway, which has only one thread. The gateway keeps its own copy of the bytes, and gets back only what the file is.
 */
export class ProcessAttachmentChecker implements AttachmentChecker {
  readonly #fork: typeof fork;
  readonly #killTimeoutMs: number;
  readonly #processUrl: URL;
  readonly #startTimeoutMs: number;
  readonly #timeoutMs: number;

  constructor(options: {
    startTimeoutMs?: number;
    timeoutMs?: number;
    killTimeoutMs?: number;
    /** Replaces the process in tests. */
    processUrl?: URL;
    /** Replaces child_process.fork in tests. */
    forkProcess?: typeof fork;
  } = {}) {
    this.#fork = options.forkProcess ?? fork;
    this.#killTimeoutMs = options.killTimeoutMs ?? 2_000;
    this.#processUrl = options.processUrl ?? PROCESS_URL;
    this.#startTimeoutMs = options.startTimeoutMs ?? 10_000;
    this.#timeoutMs = options.timeoutMs ?? 10_000;
  }

  async check(input: AttachmentToCheck): Promise<ExportableAttachment> {
    let child;
    try {
      child = this.#fork(fileURLToPath(this.#processUrl), [], {
        env: {},
        execArgv: ["--max-old-space-size=512"],
        serialization: "advanced",
        stdio: ["ignore", "ignore", "ignore", "ipc"],
      });
    } catch {
      throw new AttachmentExportRefusal("busy");
    }
    // Without a permanent listener, a late error after exit or a second error event would stop the gateway.
    child.on("error", () => undefined);
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    const ended = new Promise<void>((resolve) => {
      void exited.then(resolve);
      child.once("error", () => resolve());
    });
    let timer: NodeJS.Timeout | undefined;
    try {
      return await new Promise<ExportableAttachment>((resolve, reject) => {
        const fail = (reason: AttachmentExportRefusalReason) => reject(new AttachmentExportRefusal(reason));
        // A process that starts slowly, or not at all, says something about the host, not about the file.
        timer = setTimeout(() => fail("busy"), this.#startTimeoutMs);
        let started = false;
        void ended.then(() => fail(started ? "check_failed" : "busy"));
        child.on("message", (reply: Reply) => {
          if (reply.ready) {
            started = true;
            clearTimeout(timer);
            timer = setTimeout(() => fail("check_failed"), this.#timeoutMs);
            child.send(input, () => undefined);
          } else if (reply.checked) resolve(reply.checked);
          else fail(reply.refused ?? "check_failed");
        });
      });
    } finally {
      clearTimeout(timer);
      if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore kill errors; the bounded wait below avoids leaking the export slot.
        }
        let killTimer: NodeJS.Timeout | undefined;
        try {
          // Wait for SIGKILL to take effect so memory is freed, but only up to killTimeoutMs (unlike stop() in
          // message-parser.ts, which waits without a limit), so an unkillable child cannot hold one of the two
          // export slots until restart. The trade-off is that a child outliving killTimeoutMs is no longer counted
          // against MAX_CONCURRENT_EXPORTS until it exits, so it overlaps later exports and several can accumulate.
          await Promise.race([
            exited,
            new Promise<void>((resolve) => {
              killTimer = setTimeout(resolve, this.#killTimeoutMs);
              killTimer.unref();
            }),
          ]);
        } finally {
          clearTimeout(killTimer);
        }
      }
    }
  }
}
