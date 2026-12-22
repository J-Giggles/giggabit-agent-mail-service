import { fork, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";

import { Limiter } from "./limiter.js";
import type { ParsedMessage, ParseRequest } from "./message-parse-process.js";

export type UnreadableReason = "busy" | "time_limit" | "too_large" | "unavailable" | "unparseable";

/** A message the gateway will not process. The text is safe to show, and the reason goes to the audit log. */
export class UnreadableMessageError extends Error {
  readonly reason: UnreadableReason;

  constructor(reason: UnreadableReason) {
    super("message cannot be read");
    this.reason = reason;
  }
}

/** The parser process ended without answering. */
class ProcessLostError extends UnreadableMessageError {
  constructor() {
    super("unparseable");
  }
}

export interface MessageParserOptions {
  /** Time to parse one of many messages in a search. */
  parseTimeoutMs?: number;
  /** Time to parse a message that the caller asked for. */
  readTimeoutMs?: number;
  maxProcesses?: number;
  maxQueue?: number;
  maxHeapMb?: number;
  /** Replaces the parser process in tests. */
  processUrl?: URL;
}

interface ParseOptions {
  attachmentIndex?: number;
  /** Returns a preview instead of the whole text. */
  summary?: boolean;
  /** Longest total time for this call, including the wait for a free process. */
  maxTimeMs?: number;
}

type ParserReply = { ready?: true; failed?: true; message?: ParsedMessage };

const START_TIMEOUT_MS = 10_000;
/** A process keeps the memory of its largest message, so it is not used again after a big one. */
const MAX_REUSE_BYTES = 8 * 1024 * 1024;
const PROCESS_URL = new URL(
  import.meta.url.endsWith(".ts") ? "./message-parse-process.ts" : "./message-parse-process.js",
  import.meta.url,
);

/**
 * Parses untrusted messages in child processes, so a slow or failing message cannot block or stop the gateway. A
 * child that runs out of time is killed, and one that runs out of memory ends alone. Threads are not enough, because
 * a thread that exhausts its heap can abort the whole process. Share one parser for the whole gateway, because the
 * process and queue limits apply to each instance.
 */
export class MessageParser {
  readonly #idle: ChildProcess[] = [];
  readonly #maxHeapMb: number;
  readonly #limiter: Limiter;
  readonly #parseTimeoutMs: number;
  readonly #readTimeoutMs: number;
  readonly #processUrl: URL;

  constructor(options: MessageParserOptions = {}) {
    this.#parseTimeoutMs = options.parseTimeoutMs ?? 3_000;
    this.#readTimeoutMs = options.readTimeoutMs ?? options.parseTimeoutMs ?? 10_000;
    this.#limiter = new Limiter(options.maxProcesses ?? 2, options.maxQueue ?? 32, () => new UnreadableMessageError("busy"));
    this.#maxHeapMb = options.maxHeapMb ?? 512;
    this.#processUrl = options.processUrl ?? PROCESS_URL;
  }

  /** Number of messages being parsed now. */
  get running(): number {
    return this.#limiter.running;
  }

  /** Rejects with UnreadableMessageError when the message cannot be parsed within the limits. */
  async parse(source: Buffer, options: ParseOptions = {}): Promise<ParsedMessage> {
    const { maxTimeMs = 15_000, ...request } = options;
    const deadline = performance.now() + maxTimeMs;
    return this.#limiter.run(maxTimeMs, async () => {
      const reused = this.#takeIdle();
      if (reused) {
        try {
          return await this.#run({ source, ...request }, deadline, reused);
        } catch (error) {
          // The process may have ended while it was idle, which says nothing about this message. Try a new one.
          if (!(error instanceof ProcessLostError)) throw error;
        }
      }
      return this.#run({ source, ...request }, deadline);
    });
  }

  /** Stops the idle processes. */
  async close(): Promise<void> {
    await Promise.all(this.#idle.splice(0).map(stop));
  }

  #takeIdle(): ChildProcess | undefined {
    let child = this.#idle.pop();
    while (child && !child.connected) child = this.#idle.pop();
    return child;
  }

  async #run(request: ParseRequest, deadline: number, reused?: ChildProcess): Promise<ParsedMessage> {
    let child = reused;
    let reply: ParserReply;
    try {
      if (!child) {
        child = fork(fileURLToPath(this.#processUrl), [], {
          env: {},
          execArgv: [`--max-old-space-size=${this.#maxHeapMb}`],
          serialization: "advanced",
          stdio: ["ignore", "ignore", "ignore", "ipc"],
        });
        // nextReply reports a lost child. Without a listener a late error would stop the gateway.
        child.on("error", () => undefined);
        const remaining = deadline - performance.now();
        await nextReply(child, Math.min(START_TIMEOUT_MS, remaining)).catch((error: UnreadableMessageError) => {
          // Failing to start says nothing about the message, unless the caller's own time ran out.
          const outOfTime = error.reason === "time_limit" && remaining < START_TIMEOUT_MS;
          throw new UnreadableMessageError(outOfTime ? "time_limit" : "busy");
        });
      }
      const answer = nextReply(child, Math.min(request.summary ? this.#parseTimeoutMs : this.#readTimeoutMs, deadline - performance.now()));
      child.send(request, () => undefined);
      reply = await answer;
    } catch (error) {
      // Wait for the process to end before its slot is reused, so the process limit holds.
      if (child) await stop(child);
      throw error;
    }
    if (request.source.byteLength > MAX_REUSE_BYTES) {
      await stop(child);
    } else {
      child.unref();
      child.channel?.unref();
      this.#idle.push(child);
    }
    if (!reply.message) throw new UnreadableMessageError("unparseable");
    return reply.message;
  }
}

async function stop(child: ChildProcess): Promise<void> {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  child.ref();
  const ended = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGKILL");
  await ended;
}

function nextReply(child: ChildProcess, timeoutMs: number): Promise<ParserReply> {
  return new Promise((resolve, reject) => {
    child.ref();
    child.channel?.ref();
    const settle = (action: () => void) => {
      clearTimeout(timer);
      child.off("message", onMessage).off("error", onStop).off("exit", onStop);
      action();
    };
    const onMessage = (reply: unknown) => settle(() => resolve(reply as ParserReply));
    const onStop = () => settle(() => reject(new ProcessLostError()));
    const timer = setTimeout(() => settle(() => reject(new UnreadableMessageError("time_limit"))), Math.max(0, timeoutMs));
    child.once("message", onMessage).once("error", onStop).once("exit", onStop);
  });
}

/** The parser that every mailbox shares. */
export const sharedMessageParser = new MessageParser();
