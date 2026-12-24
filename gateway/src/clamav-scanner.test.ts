import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { ClamAvScanner } from "./clamav-scanner.js";
import { ScannerBusyError } from "./quarantine.js";

describe("ClamAV scanner", () => {
  it("fails closed on scanner errors and distinguishes infected attachments", async () => {
    const execute = vi
      .fn()
      .mockResolvedValueOnce({ exitCode: 0, output: "OK" })
      .mockResolvedValueOnce({ exitCode: 1, output: "Eicar-Test-Signature FOUND" })
      .mockResolvedValueOnce({ exitCode: 2, output: "database unavailable" });
    const scanner = new ClamAvScanner({ command: "/usr/bin/clamdscan", execute });

    await expect(scanner.scan("/quarantine/clean.pdf")).resolves.toEqual({ clean: true });
    await expect(scanner.scan("/quarantine/eicar.txt")).resolves.toMatchObject({ clean: false });
    await expect(scanner.scan("/quarantine/unknown.bin")).rejects.toThrow("malware scanner failed closed");
    expect(execute).toHaveBeenCalledWith("/usr/bin/clamdscan", ["--no-summary", "/quarantine/clean.pdf"]);
  });

  it("scans in-memory content over stdin and accepts only an explicit clean verdict", async () => {
    const execute = vi
      .fn()
      .mockResolvedValueOnce({ exitCode: 0, output: "LibClamAV Warning: old database\nstdin: OK\n" })
      .mockResolvedValueOnce({ exitCode: 1, output: "stdin: Eicar-Test-Signature FOUND\n" })
      .mockResolvedValueOnce({ exitCode: 2, output: "stdin: Heuristics.Limits.Exceeded.MaxFileSize FOUND\n" })
      .mockResolvedValueOnce({ exitCode: 0, output: "" });
    const scanner = new ClamAvScanner({ execute });
    const content = Buffer.from("synthetic");

    await expect(scanner.scanContent(content)).resolves.toEqual({ clean: true });
    await expect(scanner.scanContent(content)).resolves.toEqual({ clean: false });
    await expect(scanner.scanContent(content)).rejects.toThrow("malware scanner failed closed");
    await expect(scanner.scanContent(content)).rejects.toThrow("malware scanner failed closed");
    expect(execute).toHaveBeenCalledWith(
      "/usr/bin/clamscan",
      ["--no-summary", "--stdout", "--alert-exceeds-max=yes", "--alert-encrypted=yes", "-"],
      content,
    );
  });

  it("fails closed when the scanner is missing or exits without reading its input", async () => {
    const content = Buffer.alloc(4 * 1024 * 1024);
    await expect(new ClamAvScanner({ command: "/nonexistent/clamscan" }).scanContent(content)).rejects.toThrow(
      "malware scanner failed closed",
    );
    // This stand-in claims a clean verdict without reading what it was given.
    const root = await mkdtemp(join(tmpdir(), "clamav-scanner-"));
    const command = join(root, "clamscan");
    try {
      await writeFile(command, "#!/bin/sh\necho 'stdin: OK'\n", { mode: 0o700 });
      await expect(new ClamAvScanner({ command }).scanContent(content)).rejects.toThrow("malware scanner failed closed");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("runs at most two scans at once, of files and of exports together", async () => {
    let running = 0;
    let most = 0;
    const scanner = new ClamAvScanner({
      execute: async () => {
        running += 1;
        most = Math.max(most, running);
        await new Promise((resolve) => setTimeout(resolve, 5));
        running -= 1;
        return { exitCode: 0, output: "stdin: OK\n" };
      },
    });
    await Promise.all(Array.from({ length: 10 }, (_, index) =>
      index % 2 ? scanner.scan(`/quarantine/${index}`) : scanner.scanContent(Buffer.from("x"))));
    expect(most).toBe(2);
    // Beyond the queue, a scan is refused at once.
    const results = await Promise.allSettled(Array.from({ length: 40 }, () => scanner.scan("/quarantine/a")));
    const refused = results.flatMap((result) => (result.status === "rejected" ? [result.reason as unknown] : []));
    // Two run and 16 wait.
    expect(refused).toHaveLength(22);
    for (const reason of refused) {
      expect(reason).toBeInstanceOf(ScannerBusyError);
      expect(reason).toMatchObject({ reason: "busy" });
    }
  });
});
