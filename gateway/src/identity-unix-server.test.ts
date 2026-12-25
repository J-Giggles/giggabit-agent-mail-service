import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { IdentityUnixServer } from "./identity-unix-server.js";

describe("enrollment socket permissions", () => {
  let directory: string | undefined;
  let server: IdentityUnixServer | undefined;

  afterEach(async () => {
    await server?.stop();
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  async function socketMode(options: { protectedByDirectory?: boolean }): Promise<number> {
    directory = await mkdtemp(join(tmpdir(), "identity-socket-"));
    const socketPath = join(directory, "identity.sock");
    server = new IdentityUnixServer({ handler: { handle: async () => new Response() }, socketPath, ...options });
    await server.start();
    return (await stat(socketPath)).mode & 0o777;
  }

  it("is private to the service user by default", async () => {
    expect(await socketMode({})).toBe(0o600);
  });

  it("leaves access to the directory only when the unit says so", async () => {
    expect(await socketMode({ protectedByDirectory: true })).toBe(0o666);
  });
});
