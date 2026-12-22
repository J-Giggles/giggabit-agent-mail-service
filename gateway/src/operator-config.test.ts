import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { readOperatorConfig } from "./operator-config.js";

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
    const read = async (attachmentExport: unknown) => {
      await writeFile(path, JSON.stringify({ attachment_export: attachmentExport }));
      return readOperatorConfig(path);
    };

    await expect(read({ enabled: false })).resolves.toEqual({});
    await expect(read({ enabled: true, grant_ids: ["test-grant"] })).resolves.toEqual({
      attachmentExportPolicy: { grantIds: ["test-grant"] },
    });
    await expect(read({ enabled: true, grant_ids: ["test-grant"], max_bytes: 1024 })).resolves.toEqual({
      attachmentExportPolicy: { grantIds: ["test-grant"], maxBytes: 1024 },
    });
    for (const invalid of [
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
  });
});
