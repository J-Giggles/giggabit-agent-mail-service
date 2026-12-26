import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { BwrapAttachmentInspector } from "./attachment-inspector.js";

const UNIT = resolve(import.meta.dirname, "../systemd/giggabit-agent-mail-service.service.in");
const namespaces = spawnSync("/usr/bin/unshare", ["--user", "--map-current-user", "--net", "--", "/usr/bin/bwrap", "--version"], { timeout: 10_000 }).status === 0;
/** Needs a user session of systemd and user namespaces, which a container may not have. */
const canRunUnits = spawnSync("systemd-run", ["--user", "--quiet", "--wait", "--collect", "--pipe", "/usr/bin/unshare", "--user", "--net", "/usr/bin/bwrap", "--version"], { timeout: 10_000 }).status === 0;

describe("sandboxed attachment inspector", () => {
  it("opens text only through a networkless read-only bubblewrap sandbox", async () => {
    const execute = vi.fn().mockResolvedValueOnce("text/plain\n").mockResolvedValueOnce("untrusted text");
    const inspector = new BwrapAttachmentInspector({ execute });

    await expect(inspector.inspect("/private/quarantine/item.txt")).resolves.toEqual({
      contentType: "text/plain",
      text: "untrusted text",
    });
    expect(execute).toHaveBeenCalledTimes(2);
    for (const [command, args] of execute.mock.calls as [string, string[]][]) {
      expect(command).toBe("/usr/bin/unshare");
      expect(args.slice(0, 5)).toEqual(["--user", "--map-current-user", "--net", "--", "/usr/bin/bwrap"]);
      expect(args).toEqual(expect.arrayContaining([
        "--unshare-user", "--unshare-ipc", "--unshare-pid", "--unshare-uts", "--unshare-cgroup-try", "--ro-bind", "/private/quarantine/item.txt", "/input",
      ]));
      // Either of these makes bubblewrap open a netlink socket, which the unit of the service forbids.
      expect(args).not.toContain("--unshare-all");
      expect(args).not.toContain("--unshare-net");
    }
  });

  it.skipIf(!namespaces)("runs the real sandbox, and refuses when it cannot start", async () => {
    const directory = await mkdtemp(join(tmpdir(), "attachment-inspector-"));
    try {
      const file = join(directory, "item");
      await writeFile(file, "made up, text\n", { mode: 0o600 });
      await expect(new BwrapAttachmentInspector().inspect(file)).resolves.toEqual({ contentType: "text/plain", text: "made up, text\n" });
      await expect(new BwrapAttachmentInspector().inspect(join(directory, "missing"))).rejects.toThrow();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.skipIf(!canRunUnits)("works under the rules of the service's own unit, and reaches no network", async () => {
    // The unit has a private /tmp, so the file lies elsewhere.
    const directory = await mkdtemp(join(homedir(), ".attachment-inspector-"));
    try {
      const file = join(directory, "item");
      await writeFile(file, "made up, text\n", { mode: 0o600 });
      const rules = (await readFile(UNIT, "utf8")).split("\n").filter((line) => /^(NoNewPrivileges|RestrictAddressFamilies|LockPersonality|UMask|LimitCORE)=/.test(line));
      expect(rules.some((line) => line.startsWith("RestrictAddressFamilies="))).toBe(true);
      const underTheUnit = async (command: string, args: string[]) =>
        execFileSync("systemd-run", ["--user", "--quiet", "--wait", "--collect", "--pipe", ...rules.flatMap((line) => ["-p", line]), command, ...args], { encoding: "utf8", timeout: 20_000 });
      await expect(new BwrapAttachmentInspector({ execute: underTheUnit }).inspect(file)).resolves.toEqual({ contentType: "text/plain", text: "made up, text\n" });

      // The same sandbox, but it looks around instead of reading the file.
      const lookAround = async (command: string, args: string[]) =>
        underTheUnit(command, [...args.slice(0, args.lastIndexOf("--") + 1), "/usr/bin/cat", "/proc/net/route", "/proc/net/dev"]);
      const { contentType } = await new BwrapAttachmentInspector({ execute: lookAround }).inspect(file);
      const lines = contentType.split("\n").filter((line) => line.includes(":"));
      expect(lines.map((line) => line.split(":")[0]!.trim())).toEqual(["lo"]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, 60_000);
});
