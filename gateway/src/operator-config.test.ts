import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { countUnknownExportGrants, readOperatorConfig } from "./operator-config.js";

describe("Operator Configuration file seam", () => {
  it("keeps the Magic-Link Capability disabled when configuration is absent or disabled", async () => {
    const directory = await mkdtemp(join(tmpdir(), "operator-config-disabled-"));
    const path = join(directory, "operator.json");

    await expect(readOperatorConfig(undefined)).resolves.toEqual({});
    await writeFile(path, JSON.stringify({ magic_link: { enabled: false } }));
    await expect(readOperatorConfig(path)).resolves.toEqual({});
  });

  it("loads only an explicit grant, sender, and exact-host allowlist", async () => {
    const directory = await mkdtemp(join(tmpdir(), "operator-config-enabled-"));
    const path = join(directory, "operator.json");
    await writeFile(path, JSON.stringify({
      magic_link: {
        enabled: true,
        rules: [{
          grant_id: "test-grant",
          expected_senders: ["Login@Example.Invalid"],
          expected_hostnames: ["STAGING.EXAMPLE.INVALID"],
        }],
      },
    }));

    await expect(readOperatorConfig(path)).resolves.toEqual({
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

    await writeFile(path, JSON.stringify({ magic_link: { enabled: true, rules: [] } }));
    await expect(readOperatorConfig(path)).rejects.toThrow("operator configuration is invalid");

    await writeFile(path, JSON.stringify({ password: "not-allowed" }));
    await expect(readOperatorConfig(path)).rejects.toThrow("operator configuration is invalid");
  });

  it("enables attachment export only for named grants and a bounded size", async () => {
    const directory = await mkdtemp(join(tmpdir(), "operator-config-export-"));
    const path = join(directory, "operator.json");
    const exportPath = join(directory, "attachment-export.json");
    const read = async (value: unknown) => {
      await writeFile(exportPath, typeof value === "string" ? value : JSON.stringify(value));
      return readOperatorConfig(path);
    };
    await writeFile(path, "{}");

    // Without its own file, export is off.
    await expect(readOperatorConfig(path)).resolves.toEqual({});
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
    // A file that cannot be read is a mistake, not the same as no file.
    await rm(exportPath);
    await mkdir(exportPath);
    await expect(readOperatorConfig(path)).rejects.toThrow("operator configuration is invalid");
  });

  it("keeps the export policy out of the file that older versions read", async () => {
    // An older version refuses settings that it does not know, and could not start after a rollback.
    const directory = await mkdtemp(join(tmpdir(), "operator-config-shared-"));
    const path = join(directory, "operator.json");
    await writeFile(path, JSON.stringify({ attachment_export: { enabled: false } }));
    await expect(readOperatorConfig(path)).rejects.toThrow("operator configuration is invalid");
  });

  it("counts the mailboxes that the export policy names and nobody has", () => {
    const policy = { grantIds: ["open", "closed", "opne", "opne"] };
    expect(countUnknownExportGrants(policy, ["open", "closed", "other"])).toBe(1);
    expect(countUnknownExportGrants(undefined, ["open"])).toBe(0);
  });
});
