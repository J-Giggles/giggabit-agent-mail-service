import { existsSync, statSync } from "node:fs";
import { mkdtemp, readdir, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { AttachmentQuarantine } from "./quarantine.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("Attachment quarantine seam", () => {
  it("scans a private per-run file, returns no content, and removes the run directory on cleanup", async () => {
    const root = await mkdtemp(join(tmpdir(), "giggabit-agent-mail-service-quarantine-"));
    temporaryDirectories.push(root);
    const scannedPaths: string[] = [];
    const quarantine = new AttachmentQuarantine({
      root,
      scanner: {
        async scan(path) {
          scannedPaths.push(path);
          return { clean: true };
        },
      },
    });

    const result = await quarantine.store({
      runId: "run-42",
      attachmentRef: "attachment-7",
      filename: "../../statement.pdf",
      contentType: "application/pdf",
      content: Buffer.from("synthetic attachment"),
    });

    expect(result).toEqual({
      attachment_ref: "attachment-7",
      filename: "statement.pdf",
      content_type: "application/pdf",
      path: expect.stringContaining("/run-42/"),
      expires_at: expect.any(String),
    });
    expect(JSON.stringify(result)).not.toContain("synthetic attachment");
    expect(scannedPaths).toEqual([result.path]);
    expect(statSync(result.path).mode & 0o777).toBe(0o600);

    await quarantine.cleanupRun("run-42");
    expect(existsSync(join(root, "run-42"))).toBe(false);
  });

  it("removes expired attachment files after the 24-hour fallback window", async () => {
    const root = await mkdtemp(join(tmpdir(), "giggabit-agent-mail-service-quarantine-"));
    temporaryDirectories.push(root);
    const now = new Date("2026-07-11T10:00:00.000Z");
    const quarantine = new AttachmentQuarantine({
      root,
      now: () => now,
      scanner: { scan: async () => ({ clean: true }) },
    });
    const expired = await quarantine.store({
      runId: "run-old",
      attachmentRef: "attachment-old",
      filename: "old.txt",
      contentType: "text/plain",
      content: Buffer.from("old"),
    });
    const current = await quarantine.store({
      runId: "run-current",
      attachmentRef: "attachment-current",
      filename: "current.txt",
      contentType: "text/plain",
      content: Buffer.from("current"),
    });
    await utimes(expired.path, new Date("2026-07-09T09:00:00.000Z"), new Date("2026-07-09T09:00:00.000Z"));
    await utimes(current.path, new Date("2026-07-11T09:00:00.000Z"), new Date("2026-07-11T09:00:00.000Z"));

    await quarantine.cleanupExpired();

    expect(existsSync(expired.path)).toBe(false);
    expect(existsSync(current.path)).toBe(true);
  });

  it("removes the quarantined file when the malware scanner itself fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "giggabit-agent-mail-service-quarantine-"));
    temporaryDirectories.push(root);
    const quarantine = new AttachmentQuarantine({
      root,
      scanner: { scan: async () => Promise.reject(new Error("scanner unavailable")) },
    });

    await expect(
      quarantine.store({
        runId: "run-failed-scan",
        attachmentRef: "attachment-failed-scan",
        filename: "unknown.bin",
        contentType: "application/octet-stream",
        content: Buffer.from("untrusted"),
      }),
    ).rejects.toThrow("scanner unavailable");
    await expect(readdir(join(root, "run-failed-scan"))).resolves.toEqual([]);
  });

  it("accepts provider-length references and filenames without using them in the host path", async () => {
    const root = await mkdtemp(join(tmpdir(), "giggabit-agent-mail-service-quarantine-"));
    temporaryDirectories.push(root);
    const quarantine = new AttachmentQuarantine({ root, scanner: { scan: async () => ({ clean: true }) } });
    const messageRef = `m1.${Buffer.from(
      JSON.stringify({ version: 1, folder: "INBOX", uidValidity: "1700000000", uid: 4242 }),
    ).toString("base64url")}`;
    const attachmentRef = `a1.${Buffer.from(JSON.stringify({ version: 1, messageRef, index: 0 })).toString("base64url")}`;
    const filename = `${"long-name-".repeat(25)}.pdf`;

    const result = await quarantine.store({
      runId: "run-1",
      attachmentRef,
      filename,
      contentType: "application/pdf",
      content: Buffer.from("synthetic"),
    });

    expect(result).toMatchObject({ attachment_ref: attachmentRef, filename });
    expect(result.path).not.toContain("long-name");
    expect(quarantine.resolve("run-1", attachmentRef)).toBe(result);
  });

  it("limits what one run and all runs together can keep", async () => {
    const root = await mkdtemp(join(tmpdir(), "giggabit-agent-mail-service-quarantine-"));
    temporaryDirectories.push(root);
    let finish = () => {};
    let blocked: Promise<void> | undefined;
    const quarantine = new AttachmentQuarantine({
      root, maxRunBytes: 100, maxTotalBytes: 150, scanner: { scan: async () => { await blocked; return { clean: true }; } },
    });
    const store = (runId: string, attachmentRef: string, size: number) =>
      quarantine.store({ runId, attachmentRef, filename: "a", contentType: "text/plain", content: Buffer.alloc(size) });
    await store("run-1", "a", 60);
    await expect(store("run-1", "b", 60)).rejects.toMatchObject({ reason: "quarantine_full", scope: "run" });
    await store("run-1", "b", 40);
    // Until a new copy has passed the scan, both copies need space.
    await expect(store("run-1", "b", 40)).rejects.toMatchObject({ reason: "quarantine_full", scope: "run" });
    // A run with no files of its own hitting the shared limit gets shared_empty scope.
    await expect(store("run-2", "a", 60)).rejects.toMatchObject({ reason: "quarantine_full", scope: "shared_empty" });
    // A run with existing files hitting the shared limit (within its own 100-byte run limit) gets shared scope.
    await store("run-2", "a", 20);
    await expect(store("run-2", "b", 40)).rejects.toMatchObject({ reason: "quarantine_full", scope: "shared" });
    await quarantine.cleanupRun("run-2");
    await quarantine.cleanupRun("run-1");
    // What is still being scanned counts too.
    blocked = new Promise((resolve) => { finish = resolve; });
    const pending = store("run-2", "a", 90);
    await expect(store("run-3", "a", 90)).rejects.toThrow("quarantine is full");
    finish();
    await pending;
    expect((await readdir(root)).sort()).toEqual(["run-2"]);
  });

  it("gives back the space of a refused attachment", async () => {
    const root = await mkdtemp(join(tmpdir(), "giggabit-agent-mail-service-quarantine-"));
    temporaryDirectories.push(root);
    const quarantine = new AttachmentQuarantine({ root, maxRunBytes: 100, scanner: { scan: async () => ({ clean: false }) } });
    for (let count = 0; count < 3; count += 1) {
      await expect(quarantine.store({
        runId: "run-1", attachmentRef: "a", filename: "a", contentType: "text/plain", content: Buffer.alloc(90),
      })).rejects.toThrow("failed malware scanning");
    }
  });

  it("keeps attachments of two mailboxes apart when their references are the same", async () => {
    const root = await mkdtemp(join(tmpdir(), "giggabit-agent-mail-service-quarantine-"));
    temporaryDirectories.push(root);
    const quarantine = new AttachmentQuarantine({ root, scanner: { scan: async () => ({ clean: true }) } });
    const store = (grantId: string) => quarantine.store({
      runId: "run-1", grantId, attachmentRef: "a", filename: "a", contentType: "text/plain", content: Buffer.from(grantId),
    });
    const first = await store("mailbox-1");
    const second = await store("mailbox-2");
    expect(quarantine.resolveForGrant("run-1", "mailbox-1", "a")).toBe(first);
    expect(quarantine.resolveForGrant("run-1", "mailbox-2", "a")).toBe(second);
    expect(existsSync(first.path)).toBe(true);
    expect(() => quarantine.resolve("run-1", "a")).toThrow("not found");
  });

  describe("runs that end", () => {
    const file = (runId: string, attachmentRef: string, size = 10) =>
      ({ runId, attachmentRef, filename: "a", contentType: "text/plain", content: Buffer.alloc(size) });
    const setup = async (options: { scan?: () => Promise<{ clean: boolean }>; now?: () => Date } = {}) => {
      const root = await mkdtemp(join(tmpdir(), "giggabit-agent-mail-service-quarantine-"));
      temporaryDirectories.push(root);
      const quarantine = new AttachmentQuarantine({
        root, maxRunBytes: 100, maxTotalBytes: 100, scanner: { scan: options.scan ?? (async () => ({ clean: true })) },
        ...(options.now ? { now: options.now } : {}),
      });
      return { quarantine, root };
    };

    it("frees the space of a run whose identity has ended, although nobody said goodbye", async () => {
      let now = new Date("2026-07-11T10:00:00.000Z");
      const { quarantine, root } = await setup({ now: () => now });
      const run = quarantine.track("run-1", "2026-07-11T18:00:00.000Z");
      const stored = await quarantine.store({ ...file("run-1", "a", 90), run });
      expect(stored.expires_at).toBe("2026-07-11T18:00:00.000Z");
      await expect(quarantine.store(file("run-2", "a", 90))).rejects.toMatchObject({ reason: "quarantine_full" });
      now = new Date("2026-07-11T18:00:00.000Z");
      await quarantine.store(file("run-2", "a", 90));
      expect(await readdir(root)).toEqual(["run-2"]);
      expect(() => quarantine.resolve("run-1", "a")).toThrow("not found");
    });

    it("removes the files of such a run at the regular cleanup, and leaves the others", async () => {
      let now = new Date("2026-07-11T10:00:00.000Z");
      const { quarantine, root } = await setup({ now: () => now });
      await quarantine.store({ ...file("run-1", "a"), run: quarantine.track("run-1", "2026-07-11T11:00:00.000Z") });
      await quarantine.store({ ...file("run-2", "a"), run: quarantine.track("run-2", "2026-07-11T18:00:00.000Z") });
      now = new Date("2026-07-11T11:00:00.000Z");
      await quarantine.cleanupExpired();
      expect(await readdir(root)).toEqual(["run-2"]);
      expect(() => quarantine.resolve("run-1", "a")).toThrow("not found");
      expect(quarantine.resolve("run-2", "a")).toBeDefined();
    });

    it("begins anew when an ID is used again after its identity has ended", async () => {
      let now = new Date("2026-07-11T10:00:00.000Z");
      const { quarantine, root } = await setup({ now: () => now });
      const old = quarantine.track("run-1", "2026-07-11T11:00:00.000Z");
      const stored = await quarantine.store({ ...file("run-1", "a", 90), run: old });
      now = new Date("2026-07-11T11:00:00.000Z");
      const renewed = quarantine.track("run-1", "2026-07-11T18:00:00.000Z");
      expect(() => quarantine.resolve("run-1", "a")).toThrow("not found");
      await expect(quarantine.store({ ...file("run-1", "late", 1), run: old })).rejects.toThrow("run has ended");
      const next = await quarantine.store({ ...file("run-1", "b", 90), run: renewed });
      await vi.waitFor(() => expect(existsSync(stored.path)).toBe(false));
      expect(existsSync(next.path)).toBe(true);
      expect(await readdir(join(root, "run-1"))).toHaveLength(1);
    });

    it("keeps nothing that arrives after the run has ended", async () => {
      const { quarantine, root } = await setup();
      // The download from the mail server began before the end and finished after it.
      const run = quarantine.track("run-1", "2100-01-01T00:00:00.000Z");
      await quarantine.cleanupRun("run-1");
      await expect(quarantine.store({ ...file("run-1", "a", 90), run })).rejects.toThrow("run has ended");
      await quarantine.store(file("run-2", "a", 90));
      expect(await readdir(root)).toEqual(["run-2"]);
    });

    it("leaves nothing behind when a run ends at any moment of a download", async () => {
      const { quarantine, root } = await setup({
        scan: async () => { await new Promise((resolve) => setTimeout(resolve, Math.random() * 2)); return { clean: true }; },
      });
      for (let count = 0; count < 150; count += 1) {
        const runId = `run-${count}`;
        const pending = quarantine.store({ ...file(runId, "a", 90), run: quarantine.track(runId, "2100-01-01T00:00:00.000Z") }).catch(() => undefined);
        await new Promise((resolve) => setTimeout(resolve, Math.random() * 3));
        await quarantine.cleanupRun(runId);
        await pending;
      }
      expect(await readdir(root)).toEqual([]);
      await quarantine.store(file("last", "a", 100));
    }, 20_000);

    it("does not touch a renewed run with the same name when the old one ends", async () => {
      let now = new Date("2026-07-11T10:00:00.000Z");
      const { quarantine } = await setup({ now: () => now });
      for (let count = 0; count < 100; count += 1) {
        now = new Date(now.getTime() + 3_600_000);
        const soon = new Date(now.getTime() + 1_000).toISOString();
        await quarantine.store({ ...file("run-1", "old", 60), run: quarantine.track("run-1", soon) });
        now = new Date(now.getTime() + 2_000);
        // Two downloads of other runs need space at once, and the renewed run begins in between.
        const others = [1, 2].map((index) => quarantine.store(file(`other-${index}`, "a", 45)).catch(() => undefined));
        await new Promise((resolve) => setImmediate(resolve));
        const renewed = quarantine.track("run-1", "2100-01-01T00:00:00.000Z");
        await expect(quarantine.store({ ...file("run-1", "new", 5), run: renewed })).resolves.toBeDefined();
        await Promise.all(others);
        expect(renewed.ended).toBe(false);
        for (const runId of ["run-1", "other-1", "other-2"]) await quarantine.cleanupRun(runId);
      }
    }, 20_000);

    it("keeps one copy when the same attachment is downloaded twice at once", async () => {
      const { quarantine, root } = await setup();
      for (let count = 0; count < 20; count += 1) await Promise.all([1, 2].map(() => quarantine.store(file("run-1", "a", 20))));
      expect(await readdir(join(root, "run-1"))).toHaveLength(1);
      await quarantine.store(file("run-1", "b", 80));
    });

    it("keeps a replacement download when an older discard overlaps it", async () => {
      const { quarantine, root } = await setup();
      await quarantine.store({ ...file("run-1", "a", 5), grantId: "mailbox-1", content: Buffer.from("first") });
      let resumeDiscard = () => {};
      const gate = new Promise<void>((resolve) => { resumeDiscard = resolve; });
      const discarding = quarantine.discard("run-1", "mailbox-1", "a", () => gate);
      await quarantine.store({ ...file("run-1", "a", 6), grantId: "mailbox-1", content: Buffer.from("second") });
      resumeDiscard();
      await expect(discarding).resolves.toBe(true);
      const current = quarantine.resolveForGrant("run-1", "mailbox-1", "a");
      expect(await quarantine.read(current, 100)).toEqual(Buffer.from("second"));
      expect(await readdir(join(root, "run-1"))).toHaveLength(1);
      // Byte accounting stayed accurate (6 + 94 = 100-byte run limit, 95 would exceed it).
      await expect(quarantine.store(file("run-1", "over", 95))).rejects.toMatchObject({ reason: "quarantine_full" });
      await quarantine.store(file("run-1", "fit", 94));
    });

    it("scans at most four files of one run at once", async () => {
      let finish = () => {};
      const blocked = new Promise<{ clean: boolean }>((resolve) => { finish = () => resolve({ clean: true }); });
      const { quarantine } = await setup({ scan: () => blocked });
      const pending = [1, 2, 3, 4].map((index) => quarantine.store(file("run-1", `a${index}`)));
      await expect(quarantine.store(file("run-1", "a5"))).rejects.toMatchObject({ reason: "busy" });
      const other = quarantine.store(file("run-2", "a"));
      finish();
      await Promise.all([...pending, other]);
    });
  });
});
