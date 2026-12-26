import { describe, expect, it, vi } from "vitest";

import { revokeMailboxGrant } from "./grant-revocation.js";

describe("mailbox grant revocation", () => {
  it("revokes a Google refresh token before deleting the local encrypted grant", async () => {
    const revoke = vi.fn(() => true);
    const request = vi.fn(async () => new Response(null, { status: 200 }));
    const vault = {
      list: () => [
        {
          grantId: "google-1",
          label: "Google",
          provider: "google-oauth",
          createdAt: "2026-07-11T10:00:00.000Z",
          updatedAt: "2026-07-11T10:00:00.000Z",
        },
      ],
      get: () => ({ auth: { type: "oauth2", refreshToken: "synthetic-refresh-token" } }),
      revoke,
    };

    await expect(revokeMailboxGrant(vault, "google-1", request)).resolves.toBe("revoked");
    expect(request).toHaveBeenCalledWith(
      "https://oauth2.googleapis.com/revoke",
      expect.objectContaining({ method: "POST", body: expect.any(URLSearchParams) }),
    );
    expect(revoke).toHaveBeenCalledWith("google-1");
  });

  it("retains the local grant when provider revocation fails", async () => {
    const revoke = vi.fn(() => true);
    const vault = {
      list: () => [
        {
          grantId: "google-1",
          label: "Google",
          provider: "google-oauth",
          createdAt: "2026-07-11T10:00:00.000Z",
          updatedAt: "2026-07-11T10:00:00.000Z",
        },
      ],
      get: () => ({ auth: { type: "oauth2", refreshToken: "synthetic-refresh-token" } }),
      revoke,
    };
    await expect(revokeMailboxGrant(vault, "google-1", async () => new Response(null, { status: 500 }))).rejects.toThrow(
      "provider revocation failed",
    );
    expect(revoke).not.toHaveBeenCalled();
  });

  it("deletes the login when Google no longer knows its token, but not for any other refusal", async () => {
    const revoke = vi.fn(() => true);
    const vault = {
      list: () => [{ grantId: "google-1", label: "Google", provider: "google-oauth", createdAt: "", updatedAt: "" }],
      get: () => ({ auth: { type: "oauth2", refreshToken: "synthetic-refresh-token" } }),
      revoke,
    };
    const answer = (status: number, body: string) => revokeMailboxGrant(vault, "google-1", async () => new Response(body, { status }));
    for (const [status, body] of [[400, '{"error":"invalid_request"}'], [400, "null"], [400, "<html>"], [503, '{"error":"invalid_token"}']] as const) {
      await expect(answer(status, body)).rejects.toThrow("provider revocation failed");
    }
    expect(revoke).not.toHaveBeenCalled();
    await expect(answer(400, '{"error":"invalid_token"}')).resolves.toBe("revoked");
    expect(revoke).toHaveBeenCalledWith("google-1");
  });

  it("keeps the login when reading it fails for another reason than damage", async () => {
    const revoke = vi.fn(() => true);
    const vault = {
      list: () => [{ grantId: "google-1", label: "Google", provider: "google-oauth", createdAt: "", updatedAt: "" }],
      get: () => {
        throw new Error("database is locked");
      },
      revoke,
    };
    await expect(revokeMailboxGrant(vault, "google-1")).rejects.toThrow("database is locked");
    expect(revoke).not.toHaveBeenCalled();
  });
});
