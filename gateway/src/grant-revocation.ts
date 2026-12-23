import { UnreadableLoginError, type CredentialVault, type JsonValue, type MailboxSecret } from "./vault.js";

type RevocationVault = Pick<CredentialVault, "get" | "list" | "revoke">;

function refreshToken(auth: JsonValue | undefined): string {
  if (!auth || typeof auth !== "object" || Array.isArray(auth) || typeof auth.refreshToken !== "string") {
    throw new Error("mailbox grant OAuth token is unavailable");
  }
  return auth.refreshToken;
}

export async function revokeMailboxGrant(
  vault: RevocationVault,
  grantId: string,
  request: typeof fetch = fetch,
): Promise<"revoked" | "not_found" | "unreadable"> {
  const summary = vault.list().find((grant) => grant.grantId === grantId);
  if (!summary) return "not_found";
  let secret: MailboxSecret | null;
  try {
    secret = vault.get(grantId);
  } catch (error) {
    if (!(error instanceof UnreadableLoginError)) throw error;
    // Its token is lost, so only the operator can end the access at the provider.
    return vault.revoke(grantId) ? "unreadable" : "not_found";
  }
  if (!secret) return "not_found";
  if (summary.provider === "google-oauth") {
    const response = await request("https://oauth2.googleapis.com/revoke", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: refreshToken(secret.auth) }),
      redirect: "error",
    });
    if (!response.ok) throw new Error("mailbox provider revocation failed");
  }
  return vault.revoke(grantId) ? "revoked" : "not_found";
}
