# Same-origin operator account management and separately verified Email Manager scope

## Context

Operators want a richer browser account-management experience (including live
status and inbox sync timestamps, editable display name, send-as selection,
labels, Google and Microsoft OAuth connect/reconnect, own-domain IMAP/SMTP
management, and immediate local disconnect/removal) alongside a dedicated
Email Manager bot with full audited mailbox CRUD—including single-message
permanent deletion—across all connected accounts, without exposing credentials
to another web origin or widening general agent permissions.

## Decision

1. **Keep owner account administration on the gateway's Tailnet-only HTTPS
   operator origin (`:45874`, `/#launchpad`).**
   - The gateway serves pinned, reviewed static UI files (`/launchpad-mail.js`
     and `/launchpad-mail.css`) under the existing strict same-origin CSP,
     Tailscale owner-peer check, non-local-host check, and passkey/one-time-code
     session.
   - Passwords and OAuth tokens stay strictly server-side in the gateway:
     `/page.js` owns sign-in, gateway-only password prompts, existing
     `guardedActions` passkey re-confirmations, the Google PKCE callback
     (`/oauth/google/callback`), and Microsoft device-code polling. External
     dashboards navigate to `/#launchpad` directly and never call
     `operator.sock`, proxy credentials, or assert actor headers.
   - Operator OAuth registrations live only in a separate root-owned,
     non-world-readable `oauth-providers.json` file alongside `operator.json`
     (never bundled, and isolated from `operator.json` so rollback to older
     builds stays clean).

2. **Gate Email Manager access behind separately verified enrollment and
   per-call capability scopes.**
   - Email Manager is disabled by default and enabled only via a separate
     root-owned `email-manager.json` policy file.
   - Enrollment occurs on a dedicated local Unix socket
     (`--email-manager-socket`, mode `0600` by default, or mode `0666` inside
     its own dedicated ACL-restricted directory only when the separate
     `--email-manager-enrollment-by-directory` flag is set; never inheriting
     generic `--enrollment-by-directory`) verified with a root-provisioned,
     non-world-readable peer secret (`--email-manager-enrollment-secret-file`,
     at least 32 characters) and bounded refusal throttling. Startup fails
     closed and stops any already-started identity socket if
     `email-manager.json` and the CLI flags disagree or socket bind fails.
     Generic `identity.sock` rejects elevated roles or scopes, so a
     self-declared run ID, name, shared user, or shared node cannot escalate.
   - Every MCP call verifies the named principal, required capability scope,
     and live connected account state. Generic agents remain on existing rules
     (open-to-agents grants only, recoverable trash only, no `accounts/list`,
     no flag edits, no draft updates, no folder renames, no permanent delete).
     `magic_link` and `attachments` are explicitly refused for Email Manager
     tokens and omitted from Email Manager MCP tool discovery.
   - Permanent deletion (`messages.delete_permanent`) requires the explicit
     `messages:delete_permanent` scope, an explicit `folder`, and an exact
     `message_ref` verified against `UIDVALIDITY`; blanket purge is unsupported.
   - Existing outbound limits, idempotency keys, circuit breakers, and
     metadata-only audit rules remain enforced for Email Manager sends and
     replies.
   - Disconnecting/removing an account immediately revokes live access for both
     generic agents and Email Manager and invalidates stale grant handles.

## Consequences

- Zero credential or CORS boundary widening between external dashboards and the
  mail service.
- Rollback to earlier versions continues to start cleanly because
  `email-manager.json` and `oauth-providers.json` are separate optional files.
- Operators opting into Email Manager must provision its separate enrollment
  socket, secret file, and `email-manager.json` policy explicitly.
