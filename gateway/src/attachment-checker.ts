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
  readonly #processUrl: URL;
  readonly #timeoutMs: number;

  constructor(options: { timeoutMs?: number; /** Replaces the process in tests. */ processUrl?: URL } = {}) {
    this.#processUrl = options.processUrl ?? PROCESS_URL;
    this.#timeoutMs = options.timeoutMs ?? 10_000;
  }

  async check(input: AttachmentToCheck): Promise<ExportableAttachment> {
    const child = fork(fileURLToPath(this.#processUrl), [], {
      env: {},
      execArgv: ["--max-old-space-size=512"],
      serialization: "advanced",
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    const ended = new Promise<void>((resolve) => child.once("exit", () => resolve()).once("error", () => resolve()));
    let timer: NodeJS.Timeout | undefined;
    try {
      return await new Promise<ExportableAttachment>((resolve, reject) => {
        const fail = (reason: AttachmentExportRefusalReason) => reject(new AttachmentExportRefusal(reason));
        timer = setTimeout(() => fail("check_failed"), this.#timeoutMs);
        void ended.then(() => fail("check_failed"));
        child.on("message", (reply: Reply) => {
          if (reply.ready) child.send(input, () => undefined);
          else if (reply.checked) resolve(reply.checked);
          else fail(reply.refused ?? "check_failed");
        });
      });
    } finally {
      clearTimeout(timer);
      child.kill("SIGKILL");
      // Its memory is free before the next check begins.
      if (child.pid !== undefined) await ended;
    }
  }
}
