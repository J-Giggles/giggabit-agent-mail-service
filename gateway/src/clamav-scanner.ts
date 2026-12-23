import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { Limiter } from "./limiter.js";
import { ScannerBusyError, type AttachmentContentScanner, type AttachmentScanner } from "./quarantine.js";

const execFileAsync = promisify(execFile);

export interface ScanCommandResult {
  exitCode: number;
  output: string;
}

export type ScanCommand = (command: string, args: string[], input?: Buffer) => Promise<ScanCommandResult>;

export interface ClamAvScannerOptions {
  command?: string;
  execute?: ScanCommand;
}

async function execute(command: string, args: string[], input?: Buffer): Promise<ScanCommandResult> {
  let inputFailed = false;
  try {
    const running = execFileAsync(command, args, { timeout: 120_000, maxBuffer: 256 * 1024 });
    if (input) {
      running.child.stdin?.once("error", () => {
        inputFailed = true;
      });
      running.child.stdin?.end(input);
    }
    const result = await running;
    if (inputFailed) return { exitCode: 2, output: "" };
    return { exitCode: 0, output: `${result.stdout}${result.stderr}` };
  } catch (error) {
    const failure = error as { code?: unknown; stdout?: unknown; stderr?: unknown };
    return {
      exitCode: typeof failure.code === "number" ? failure.code : 2,
      output: `${typeof failure.stdout === "string" ? failure.stdout : ""}${
        typeof failure.stderr === "string" ? failure.stderr : ""
      }`,
    };
  }
}

/** Every scan loads the whole signature database, about 1 GB, so only a few run at once and few others wait. */
const MAX_SCANS = 2;
const MAX_WAITING_SCANS = 16;
const MAX_SCAN_WAIT_MS = 60_000;

export class ClamAvScanner implements AttachmentScanner, AttachmentContentScanner {
  readonly #command: string;
  readonly #execute: ScanCommand;
  readonly #limiter = new Limiter(MAX_SCANS, MAX_WAITING_SCANS, () => new ScannerBusyError());

  constructor(options: ClamAvScannerOptions = {}) {
    this.#command = options.command ?? "/usr/bin/clamscan";
    this.#execute = options.execute ?? execute;
  }

  async scan(path: string): Promise<{ clean: boolean; signature?: string }> {
    const result = await this.#limiter.run(MAX_SCAN_WAIT_MS, () => this.#execute(this.#command, ["--no-summary", path]));
    if (result.exitCode === 0) return { clean: true };
    if (result.exitCode === 1) return { clean: false };
    throw new Error("malware scanner failed closed");
  }

  /**
   * Scans bytes over stdin for export. By default clamscan reports content beyond its limits as clean, so this
   * turns those limits into alerts and requires an explicit OK verdict.
   */
  async scanContent(content: Buffer): Promise<{ clean: boolean }> {
    const result = await this.#limiter.run(MAX_SCAN_WAIT_MS, () => this.#execute(
      this.#command,
      ["--no-summary", "--stdout", "--alert-exceeds-max=yes", "--alert-encrypted=yes", "-"],
      content,
    ));
    if (result.exitCode === 0 && /^stdin: OK$/m.test(result.output)) return { clean: true };
    if (result.exitCode === 1) return { clean: false };
    throw new Error("malware scanner failed closed");
  }
}
