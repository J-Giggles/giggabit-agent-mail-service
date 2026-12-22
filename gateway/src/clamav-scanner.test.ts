import { describe, expect, it, vi } from "vitest";

import { ClamAvScanner } from "./clamav-scanner.js";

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
    await expect(new ClamAvScanner({ command: "/bin/true" }).scanContent(content)).rejects.toThrow(
      "malware scanner failed closed",
    );
  });
});
