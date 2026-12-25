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
- An account that was added on the account page, or with `add-account`, is closed to
  agents until the operator opens it. The `add-password`, `add-google`, and
  `add-microsoft` commands add open accounts.
- HTML is sanitized; remote content is not loaded; links are not opened
  automatically; attachments fail closed through ClamAV and bubblewrap.
- Messages are parsed in child processes with size, time, memory, and concurrency
  limits. A message that exceeds them is refused, and other requests continue.
- A message never decides where a reply goes: the caller must name the recipient.
  Recipient limits count people, because each entry is exactly one address.
- A send whose outcome is unknown is reported as uncertain and never retried.
- Sends and replies require idempotency keys and enforce recipient, rate, loop,
  bounce, and automatic-response controls.
- Deletion moves mail to provider trash; permanent deletion is unsupported.
- Logs and audit records exclude message content and credential material.
- The Magic-Link Capability is disabled by default and cannot exceed operator
  grant/sender/exact-host policy. It uses the parsed sender and the mail server's
  arrival time, but it cannot tell a well-forged sender from the real one.

## Explicit non-goals

- public-internet exposure;
- hosted relay or control plane;
- mutually untrusted or multi-tenant users;
- protection from a fully compromised root account or provider account;
- provider availability, consent, quotas, or account recovery; and
- per-agent mailbox authorization in v0.1.0.

Operators needing stronger isolation use separate Production Hosts or OS-level
trust domains. Report boundary failures through [SECURITY.md](../SECURITY.md).
