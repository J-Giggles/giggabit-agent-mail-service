# Threat model

## Protected assets

- mailbox passwords and OAuth refresh/access tokens;
- the Credential Vault master key;
- message content, attachments, and passwordless bearer links;
- the ability to send, reply, move, or trash mail; and
- trustworthy attribution and audit records.

## Trusted boundary

One operator administers one Production Host and its Mailbox Grants. Enrolled
agent runs inside that Administrative Trust Domain may use connected grants.
The service does not provide per-agent grant authorization and is not
multi-tenant.

Trusted components are the root-owned installation, systemd, the local
enrollment socket, Tailscale node verification, the gateway, and operator-owned
provider configuration. Mail content, MCP arguments, provider responses, and
attachments are untrusted.

## Defenses

- Tailnet reachability and short-lived Agent Mail Identity are independent
  gates; every request also proves possession of an ephemeral private key.
- Identity enrollment is node-local and never exposed on HTTP.
- Credentials are encrypted at rest and never supplied through agent-visible
  arguments or environment variables.
- HTML is sanitized; remote content is not loaded; links are not opened
  automatically; attachments fail closed through ClamAV and bubblewrap.
- Raw attachment export is disabled by default and limited to operator-listed
  grants. The gateway checks, scans, audits, and returns one in-memory copy.
- Sends and replies require idempotency keys and enforce recipient, rate, loop,
  bounce, and automatic-response controls.
- Deletion moves mail to provider trash; permanent deletion is unsupported.
- Logs and audit records exclude message content and credential material.
- The Magic-Link Capability is disabled by default and cannot exceed operator
  grant/sender/exact-host policy.

## Attachment export

Export lets untrusted bytes leave quarantine, so an operator must opt in for
each Mailbox Grant. Senders control the filename, MIME type, and content. The
gateway requires all three to agree on PDF, PNG, JPEG, CSV, or DOCX.

- PDFs that are encrypted or name JavaScript, launch actions, embedded files,
  remote go-to actions, form submission, rich media, or XFA are refused, as are
  object streams the gateway cannot decode. PDFs that can open a web address
  without a click are refused. This covers document-open actions, every
  additional action (`/AA`) on a document, page, annotation, or form field,
  chained actions, and external data at a URL. Links that need a click are
  allowed, and their addresses are not checked. The
  check is not a full PDF parser and does not look for reader exploits.
- DOCX relationships and fields must be on an allow list. This refuses macros,
  OLE objects, ActiveX, embedded packages, DDE, and external content. Entry count,
  expanded size, and tag count are bounded. Images inside a DOCX get a signature
  check only.
- CSV content is returned unchanged. The gateway flags possible spreadsheet
  formulas, and the recipient must handle them.
- One run can have one export in progress, and the gateway runs at most two, to
  bound scanner memory.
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
