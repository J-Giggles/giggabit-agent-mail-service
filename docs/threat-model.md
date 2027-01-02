# Threat model

## Protected assets

- mailbox passwords and OAuth refresh/access tokens;
- the Credential Vault master key;
- message content, attachments, and passwordless bearer links;
- the ability to send, reply, move, or trash mail; and
- trustworthy attribution and audit records.

## Trusted boundary

One operator administers one Production Host and its Mailbox Grants. Enrolled
agent runs inside that Administrative Trust Domain may use connected grants, except
those that the operator closed to all agents.
The service does not provide per-agent grant authorization and is not
multi-tenant.

Trusted components are the root-owned installation, the service's own system
account, systemd, the local
enrollment socket, Tailscale node verification, the gateway, and operator-owned
provider configuration. Mail content, MCP arguments, provider responses, and
attachments are untrusted.

## Defenses

- Tailnet reachability and short-lived Agent Mail Identity are independent
  gates; every request also proves possession of an ephemeral private key.
- Identity enrollment is node-local, open to one local user, and never exposed on
  HTTP.
- The service and its stored data belong to a system account of their own.
- Credentials are encrypted at rest and never supplied through agent-visible
  arguments or environment variables.
- The optional account page answers only the operator's own tailnet devices, needs a
  passkey that root registered, and asks for it again before each change. A one-time
  code of a root command opens it without a passkey, for 15 minutes. Its limits
  are in [the account page guide](account-page.md).
- A new account is closed to agents until the operator opens it, however it was added.
  Signing in again to an existing account does not change whether agents may use it.
- HTML is sanitized; remote content is not loaded; links are not opened
  automatically; attachments fail closed through ClamAV and bubblewrap.
- Messages are parsed in child processes with size, time, memory, and concurrency
  limits. A message that exceeds them is refused, and other requests continue.
- A message never decides where a reply goes: the caller must name the recipient.
  Recipient limits count people, because each entry is exactly one address.
- A send whose outcome is unknown is reported as uncertain and never retried.
- Raw attachment export is disabled by default and limited to operator-listed
  grants. The gateway checks, scans, audits, and returns one in-memory copy.
- Sends and replies require idempotency keys and enforce recipient, rate, loop,
  bounce, and automatic-response controls.
- Deletion moves mail to provider trash for general agents; single-message
  permanent deletion (`messages.delete_permanent`, requiring explicit `folder`
  and `message_ref` with `UIDVALIDITY` verification and never blanket purge) is
  restricted strictly to an operator-enabled, separately verified Email Manager
  principal holding the `messages:delete_permanent` scope.
- Owner account administration (including live Google/Microsoft OAuth via
  operator-owned `oauth-providers.json`, own-domain IMAP/SMTP entry, and
  `/#launchpad` static assets) stays on the tailnet-only HTTPS operator origin
  so passwords and tokens never leave the gateway or cross origins; removing an
  account revokes local agent and Email Manager access immediately.
- Logs and audit records exclude message content and credential material.
- Operator policy files (`operator.json`, `attachment-export.json`,
  `email-manager.json`, and `oauth-providers.json`) and their parent directory
  must be owned by root, must not be symlinks, and must be writable only by
  root (with `oauth-providers.json` also non-world-readable) before the gateway
  trusts them.
- The Magic-Link Capability is disabled by default and cannot exceed operator
  grant/sender/exact-host policy. It uses the parsed sender and the mail server's
  arrival time (requiring a timezone-qualified `request_time` and failing closed
  if the search limit is reached), but it cannot tell a well-forged sender from
  the real one.

## Attachment export

Export lets untrusted bytes leave quarantine, so an operator must opt in for
each Mailbox Grant. Senders control the filename, MIME type, and content. The
gateway requires all three to agree on PNG, JPEG, or CSV. Mail programs label CSV files
in several ways, so there the content decides.

- PDF and Word documents are not exported. Readers repair malformed documents
  differently, so checking the original bytes does not show what a reader will do.
- Images must be complete, have nothing after the end, and stay within side and
  pixel limits. Known marks of other formats are refused. Metadata is kept, and
  data hidden in metadata or pixels is not detected.
- CSV content is returned unchanged. The gateway flags possible spreadsheet
  formulas, and the recipient must handle them.
- One run can have one export in progress, and the gateway runs at most two. At most
  two scans run at once, for downloads and exports together, because each loads the
  whole signature database.
- Quarantine keeps at most 100 MiB for one run and 300 MiB in total.
- A scanner error, timeout, or missing scanner refuses the export. So does a
  failed audit write.

An exported file has left the gateway's control. Run cleanup and expiry do not
reach copies that the agent keeps.

## Explicit non-goals

- public-internet exposure;
- hosted relay or control plane;
- mutually untrusted or multi-tenant users;
- protection from a fully compromised root account or provider account;
- provider availability, consent, quotas, or account recovery; and
- per-agent mailbox authorization in v0.1.0.

Operators needing stronger isolation use separate Production Hosts or OS-level
trust domains. Report boundary failures through [SECURITY.md](../SECURITY.md).
