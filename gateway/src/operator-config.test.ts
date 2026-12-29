import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { countUnknownExportGrants, readOperatorConfig } from "./operator-config.js";

const currentUid = process.getuid?.() ?? 0;

async function writeSafe(path: string, content: string): Promise<void> {
  await writeFile(path, content, { mode: 0o640 });
  await chmod(path, 0o640);
}

describe("Operator Configuration file seam", () => {
  it("keeps the Magic-Link Capability disabled when configuration is absent or disabled, even with rules kept", async () => {
    const directory = await mkdtemp(join(tmpdir(), "operator-config-disabled-"));
    const path = join(directory, "operator.json");

    await expect(readOperatorConfig(undefined)).resolves.toEqual({});
    await writeSafe(path, JSON.stringify({ magic_link: { enabled: false } }));
    await expect(readOperatorConfig(path, { ownerUid: currentUid })).resolves.toEqual({});
    // Switching magic links off means changing only `enabled` in the documented example.
    await writeSafe(path, JSON.stringify({
      magic_link: {
        enabled: false,
        rules: [{
          grant_id: "test-grant",
          expected_senders: ["login@example.invalid"],
          expected_hostnames: ["staging.example.invalid"],
        }],
      },
    }));
    await expect(readOperatorConfig(path, { ownerUid: currentUid })).resolves.toEqual({});
    await writeSafe(path, JSON.stringify({ magic_link: { enabled: false, rules: [] } }));
    await expect(readOperatorConfig(path, { ownerUid: currentUid })).resolves.toEqual({});
    // Unknown keys are still refused when disabled.
    await writeSafe(path, JSON.stringify({ magic_link: { enabled: false, extra: true } }));
    await expect(readOperatorConfig(path, { ownerUid: currentUid })).rejects.toThrow("operator configuration is invalid");
  });

  it("loads only an explicit grant, sender, and exact-host allowlist", async () => {
    const directory = await mkdtemp(join(tmpdir(), "operator-config-enabled-"));
    const path = join(directory, "operator.json");
    await writeSafe(path, JSON.stringify({
      magic_link: {
        enabled: true,
        rules: [{
          grant_id: "test-grant",
          expected_senders: ["Login@Example.Invalid"],
          expected_hostnames: ["STAGING.EXAMPLE.INVALID"],
        }],
      },
    }));

    await expect(readOperatorConfig(path, { ownerUid: currentUid })).resolves.toEqual({
      magicLinkPolicy: {
        rules: [{
          grantId: "test-grant",
          expectedSenders: ["login@example.invalid"],
          expectedHostnames: ["staging.example.invalid"],
        }],
      },
    });
  });

  it("rejects unknown or incomplete security configuration", async () => {
    const directory = await mkdtemp(join(tmpdir(), "operator-config-invalid-"));
    const path = join(directory, "operator.json");

    await writeSafe(path, JSON.stringify({ magic_link: { enabled: true, rules: [] } }));
    await expect(readOperatorConfig(path, { ownerUid: currentUid })).rejects.toThrow("operator configuration is invalid");

    await writeSafe(path, JSON.stringify({ password: "not-allowed" }));
    await expect(readOperatorConfig(path, { ownerUid: currentUid })).rejects.toThrow("operator configuration is invalid");
  });

  it("enables attachment export only for named grants and a bounded size", async () => {
    const directory = await mkdtemp(join(tmpdir(), "operator-config-export-"));
    const path = join(directory, "operator.json");
    const exportPath = join(directory, "attachment-export.json");
    const read = async (value: unknown) => {
      await writeSafe(exportPath, typeof value === "string" ? value : JSON.stringify(value));
      return readOperatorConfig(path, { ownerUid: currentUid });
    };
    await writeSafe(path, "{}");

    // Without its own file, export is off.
    await expect(readOperatorConfig(path, { ownerUid: currentUid })).resolves.toEqual({});
    await expect(read({ enabled: false })).resolves.toEqual({});
    // Switching it off means changing only this word in the documented example.
    await expect(read({ enabled: false, grant_ids: ["example-mail"], max_bytes: 5242880 })).resolves.toEqual({});
    await expect(read({ enabled: false, grant_ids: [], max_bytes: 0 })).resolves.toEqual({});
    await expect(read({ enabled: true, grant_ids: ["test-grant"] })).resolves.toEqual({
      attachmentExportPolicy: { grantIds: ["test-grant"] },
    });
    await expect(read({ enabled: true, grant_ids: ["test-grant"], max_bytes: 1024 })).resolves.toEqual({
      attachmentExportPolicy: { grantIds: ["test-grant"], maxBytes: 1024 },
    });
    for (const invalid of [
      "",
      "{",
      true,
      {},
      { enabled: true },
      { enabled: "true", grant_ids: ["test-grant"] },
      { enabled: true, grant_ids: [] },
      { enabled: true, grant_ids: ["test-grant"], max_bytes: 0 },
      { enabled: true, grant_ids: ["test-grant"], max_bytes: 10 * 1024 * 1024 + 1 },
      { enabled: true, grant_ids: ["test-grant"], types: ["exe"] },
    ]) {
      await expect(read(invalid)).rejects.toThrow("operator configuration is invalid");
    }
    // A non-regular file is a mistake, not the same as no file.
    await rm(exportPath);
    await mkdir(exportPath);
    await expect(readOperatorConfig(path, { ownerUid: currentUid })).rejects.toThrow("operator configuration is not trusted: check owner (root:<service-group>), mode, and symlinks");
  });

  it("keeps the export policy out of the file that older versions read", async () => {
    // An older version refuses settings that it does not know, and could not start after a rollback.
    const directory = await mkdtemp(join(tmpdir(), "operator-config-shared-"));
    const path = join(directory, "operator.json");
    await writeSafe(path, JSON.stringify({ attachment_export: { enabled: false } }));
    await expect(readOperatorConfig(path, { ownerUid: currentUid })).rejects.toThrow("operator configuration is invalid");
  });

  it("refuses operator policy files that a non-root user or group can change", async () => {
    const base = await mkdtemp(join(tmpdir(), "operator-config-perms-"));
    const directory = join(base, "policy");
    const path = join(directory, "operator.json");
    const exportPath = join(directory, "attachment-export.json");
    const untrusted = "operator configuration is not trusted: check owner (root:<service-group>), mode, and symlinks";
    try {
      await mkdir(directory, { mode: 0o750 });
      await chmod(directory, 0o750);
      await writeSafe(path, "{}");

      // Default requires root (uid 0); a non-root owner is refused with the trust error.
      if (currentUid !== 0) {
        await expect(readOperatorConfig(path)).rejects.toThrow(untrusted);
      }
      await expect(readOperatorConfig(path, { ownerUid: currentUid + 1 })).rejects.toThrow(untrusted);
      await expect(readOperatorConfig(path, { ownerUid: currentUid })).resolves.toEqual({});

      // Group-writable or world-writable operator.json is refused.
      for (const mode of [0o660, 0o642, 0o666]) {
        await chmod(path, mode);
        await expect(readOperatorConfig(path, { ownerUid: currentUid })).rejects.toThrow(untrusted);
      }
      await chmod(path, 0o640);

      // Group-writable, world-writable, or sticky-writable parent directory is refused.
      for (const mode of [0o770, 0o752, 0o1777]) {
        await chmod(directory, mode);
        await expect(readOperatorConfig(path, { ownerUid: currentUid })).rejects.toThrow(untrusted);
      }
      await chmod(directory, 0o750);

      // Writable ancestor directory (without sticky bit) is refused.
      await chmod(base, 0o770);
      await expect(readOperatorConfig(path, { ownerUid: currentUid })).rejects.toThrow(untrusted);
      await chmod(base, 0o700);

      // Symlink parent directory is refused.
      const dirLink = join(base, "policy-link");
      await symlink(directory, dirLink);
      await expect(readOperatorConfig(join(dirLink, "operator.json"), { ownerUid: currentUid })).rejects.toThrow(untrusted);

      // Symlink ancestor above the policy directory is allowed only when the real target hierarchy is also trusted.
      const realRoot = join(base, "real-root");
      const realSub = join(realRoot, "policy");
      await mkdir(realSub, { recursive: true, mode: 0o750 });
      await chmod(realRoot, 0o750);
      await chmod(realSub, 0o750);
      await writeSafe(join(realSub, "operator.json"), "{}");
      const ancestorLink = join(base, "ancestor-link");
      await symlink(realRoot, ancestorLink);
      await expect(readOperatorConfig(join(ancestorLink, "policy", "operator.json"), { ownerUid: currentUid })).resolves.toEqual({});
      await chmod(realRoot, 0o770);
      await expect(readOperatorConfig(join(ancestorLink, "policy", "operator.json"), { ownerUid: currentUid })).rejects.toThrow(untrusted);
      await chmod(realRoot, 0o750);

      // Symlink operator.json is refused.
      const realPolicy = join(base, "real-operator.json");
      await writeSafe(realPolicy, "{}");
      await rm(path);
      await symlink(realPolicy, path);
      await expect(readOperatorConfig(path, { ownerUid: currentUid })).rejects.toThrow(untrusted);
      await rm(path);
      await writeSafe(path, "{}");

      // Group-writable, world-writable, and symlink attachment-export.json (live or dangling) are refused.
      await writeSafe(exportPath, JSON.stringify({ enabled: true, grant_ids: ["test-grant"] }));
      await expect(readOperatorConfig(path, { ownerUid: currentUid })).resolves.toEqual({
        attachmentExportPolicy: { grantIds: ["test-grant"] },
      });
      await chmod(exportPath, 0o660);
      await expect(readOperatorConfig(path, { ownerUid: currentUid })).rejects.toThrow(untrusted);
      await chmod(exportPath, 0o642);
      await expect(readOperatorConfig(path, { ownerUid: currentUid })).rejects.toThrow(untrusted);
      await rm(exportPath);
      await symlink(realPolicy, exportPath);
      await expect(readOperatorConfig(path, { ownerUid: currentUid })).rejects.toThrow(untrusted);
      await rm(exportPath);
      await symlink(join(base, "missing.json"), exportPath);
      await expect(readOperatorConfig(path, { ownerUid: currentUid })).rejects.toThrow(untrusted);
      await rm(exportPath);

      // Unreadable policy file (EACCES) surfaces the trust error when run as non-root.
      if (currentUid !== 0) {
        await chmod(path, 0o000);
        await expect(readOperatorConfig(path, { ownerUid: currentUid })).rejects.toThrow(untrusted);
        await chmod(path, 0o640);
      }

      // Valid JSON at exactly 1 MiB (MAX_POLICY_BYTES) is accepted, while 1 byte larger is rejected by MAX_POLICY_BYTES.
      await writeSafe(path, `{${" ".repeat(1024 * 1024 - 2)}}`);
      await expect(readOperatorConfig(path, { ownerUid: currentUid })).resolves.toEqual({});
      await writeSafe(path, `{${" ".repeat(1024 * 1024 - 1)}}`);
      await expect(readOperatorConfig(path, { ownerUid: currentUid })).rejects.toThrow("operator configuration is invalid");
    } finally {
      await chmod(path, 0o640).catch(() => undefined);
      await chmod(base, 0o700).catch(() => undefined);
      await chmod(directory, 0o700).catch(() => undefined);
      await rm(base, { recursive: true, force: true });
    }
  });

  it("counts the mailboxes that the export policy names and nobody has", () => {
    const policy = { grantIds: ["open", "closed", "opne", "opne"] };
    expect(countUnknownExportGrants(policy, ["open", "closed", "other"])).toBe(1);
    expect(countUnknownExportGrants(undefined, ["open"])).toBe(0);
  });
});
