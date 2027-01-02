# Operations

## Health and diagnostics

Run `./scripts/doctor.sh` for a human summary or
`./scripts/doctor.sh --json` for a local value-suppressed Diagnostic Report.
The report is never uploaded.

## Upgrade

Review `CHANGELOG.md` and migration notes, check out the desired signed tag,
then run:

```bash
./scripts/upgrade.sh --check
./scripts/upgrade.sh
./scripts/doctor.sh
```

The script asks for root access with `sudo`, or with `pkexec` if you may not use
`sudo`. The last line starts with `PASS`, `FAIL`, or `ATTENTION`. `--check` builds and
checks the new version, and changes nothing. The upgrade stops the service for
about a minute. It asks the new version to read every stored login before it puts
it in place. If anything fails, the old version is put back. After a crash or a
power cut, run the same command again: it first finishes or undoes what was cut
off.

The upgrade keeps the earlier version. To go back to it, at any later time:

```bash
./scripts/upgrade.sh --rollback
```

`./scripts/upgrade.sh --forward` returns to the newer version. Both commands can be
repeated: neither turns around. They refuse a version that could not read every
stored login. Stored data is never put back from a copy, because an old
copy has forgotten which messages were sent since, and may hold tokens that a
provider no longer accepts.

The service runs under its own system account, `giggabit-mail`. The first upgrade to
a version with this account creates it, and gives it the stored data and the
operator policy. Going back to a version without it returns both to the user that
the service ran as before. The unused account stays, and nobody can sign in with
it. The script names the owner when it goes back. Agents of the user who installed the
service keep their access. Always run the
`upgrade.sh` of the newest version, also to go back: only it knows both owners.

An upgrade installs no system packages. It names missing ones and stops. It keeps
the operator policy, and creates one with magic links turned off if there is none.
Installations made from builds older than 0.1.0 can be upgraded and rolled back in
the same way.

If the check finds a damaged login, the command stops, because no version can read
it. Add the same mailbox grant again with the installed admin command, and run the
command again. If no login at all can be read, check first that the master key
belongs to this installation. New logins would replace the stored ones.

### If the stored data is damaged

Each upgrade, rollback, and return saves one copy of the stored data in
`/opt/.giggabit-agent-mail-service-upgrade/state.tar`, which only root can read. It
replaces the earlier copy only after `check-state` passed. Uninstalling deletes it.

Use it only when `check-state` reports damage that you cannot repair by revoking
and adding logins. Everything goes back to the time of the copy:

- The gateway forgets every message that it sent since, so a repeated request could
  send one again. Send limits and freezes go back too.
- Tokens that a provider renewed since no longer work. Logins added since are gone,
  and logins revoked since return.
- Audit records since then are missing.

As root, with `USER` and `GROUP` from the service unit in place now. The steps are joined, so
that nothing continues after one that failed. Use one shell for all of them:

```bash
state=/var/lib/giggabit-agent-mail-service
damaged=$state.damaged.$(date +%s)
systemctl stop giggabit-agent-mail-service.service &&
  mv -T "$state" "$damaged" &&
  install -d -m 700 -o USER -g GROUP "$state" &&
  runuser -u USER -- tar -x -f - -C "$state" \
    < /opt/.giggabit-agent-mail-service-upgrade/state.tar &&
  giggabit-agent-mail-service-admin check-state
```

Start the service only when the last line has `"ok":true`:

```bash
systemctl start giggabit-agent-mail-service.service
```

Otherwise go back to the damaged data. Keep it in any case until everything works:
it has the newer send state.

```bash
[ -d "$damaged" ] &&
  { [ ! -e "$state" ] || mv -T "$state" "$state.copy.$(date +%s)"; } &&
  mv -T "$damaged" "$state"
```

If the damaged directory does not exist, the data was never moved, and nothing
has to be put back. Do not restart the machine between these steps. The service
would start by itself on whatever is there.

The copy also holds logins that you revoke later. They are encrypted, but the
service's master key can still read them. Revoke access at the provider too, or
delete the copy.

## Stored state

The service and the admin command never use the stored state at the same time. The
admin command stops the service while it runs. A second one ends with an error
and changes nothing.

`giggabit-agent-mail-service-admin check-state` checks what is stored: logins, send
limits, send state, the audit log, and the operator policy. It prints `"ok":true`, or the parts
with a problem. It shows only counts and the storage format: `public`, or `july` for
an installation that began with an older build. An installation keeps its format.
`null` means that the service has not started with this version yet.

When a stored login can no longer be read, `revoke` deletes it. Remove its access
in the provider account too, because the gateway no longer has the token to do so.
When no stored login can be read, revoke them all before you add one again.

## A new master key

The master key encrypts all stored logins. To replace it:

```bash
giggabit-agent-mail-service-admin new-key
```

The command stops the service for a few seconds. It writes every login again with a
new key, reads each one back, and only then switches. If something fails before the
service starts again, the old key and the old logins stay in use. Once the service has
run with the new key, nothing goes back, because logins may have changed since.

After a crash or a power cut, run the command again: it finishes or undoes what was cut
off. If the cut came in the middle of the switch, the mail service stays off until you
do. Its log says so, and an upgrade refuses to run. The audit log goes on, but the same
message gets another hash in it than before.

The old key and the logins written with it are kept. When everything works, delete them
for good:

```bash
giggabit-agent-mail-service-admin remove-old-key
```

This also deletes the copy of the stored data that the last upgrade saved, because the
old key can read it. The next upgrade or rollback saves a new one.

It cannot reach copies that this program did not make. A backup or a file system
snapshot that has both the stored data and `/etc/credstore.encrypted` can still be read
on this host, and so can every old copy by someone who has the old key itself. Delete
such backups and snapshots yourself.

`upgrade.sh --rollback` works with the new key, also after `remove-old-key`: it uses the
earlier version of the program and the current stored data, not the saved copy. An
earlier version reads whichever key is installed, and the format of the stored logins
does not change. If it does not have the command `remove-old-key`, the old key stays
until you go forward again.

A new key does not change the logins themselves. Change passwords and sign in again
at Google and Microsoft after the new key is in use, not before.

## Revocation and recovery

Use `giggabit-agent-mail-service-admin revoke` to remove a Mailbox Grant and
invoke provider revocation when supported. Revoke the Provider Registration in
Microsoft or Google when local revocation cannot be confirmed. Reset an
outbound freeze only after investigating its cause.

## Backup

Do not export plaintext credentials. Back up the encrypted state only as part
of an operator-controlled, access-restricted system backup that also accounts
for the systemd credential binding. A backup that cannot restore its key is
intentionally unreadable.

## Uninstall

```bash
./scripts/uninstall.sh --dry-run
./scripts/uninstall.sh
```

The default preserves encrypted state. Permanent purge requires the explicit
`--purge-state --confirm-purge` pair and cannot be undone. Revoke provider
access separately.

## Messages that cannot be read

A message is refused when it is over 50 MiB, cannot be parsed, or takes too long
to parse: 3 seconds in a search, or 10 seconds in a read or download. One search
has 30 seconds in total, and reading one message has 60. The gateway parses at
most two messages and downloads at most six at a time.

Each parse runs in a reused child process. The service writes no core dumps, so a failed
parse leaves no message content on disk.

A read returns at most 1 MiB of text, 500 attachments, and 20,000 characters of
each address list. It adds `truncated: true` when it left something out. A
magic-link claim refuses such a message, and one with more than 1 MiB of HTML.

A search returns the other matches and lists the rest under `skipped`, with
`message_ref`, `folder`, and one of these reasons: `too_large`, `unparseable`,
`time_limit`, `busy`, or `unavailable`. The last means that the mail server did
not return the message, for example because it was just deleted. A search fails
as a whole when the connection to the mail server is lost. Moving or trashing a skipped message still works. A
magic-link claim fails when its search skips a message that arrived at or after
`request_time` (or has no known arrival time), when more than 100 messages
arrived since `request_time`, or when more than 20,000 messages fall within the
recent search window.

Audit records name the action and reason, for example
`messages.search.skipped.too_large`, `messages.read.refused.unparseable`, or
`magic_link.claim.refused.search_limited`, with a hashed message reference when
one applies. A search that found the gateway too busy is
`messages.search.refused.busy`. The agent reads the reason of a refusal, too.

## Recipients

Each entry in `to`, `cc`, and `bcc` must be exactly one address. A reply must also
name its recipient in `to`. Without it, nothing is sent and the result has
`outcome: "recipient_needed"`.

Reading a message returns `sender` with the parsed `address`. A `warning` there
means that the message is unusual and the address may not be the real sender.
Confirm it before replying. A display name that shows another complete address gets
a warning, too, but not every misleading name can be recognised. `from` is only the displayed text, which can mislead.

A reply to a mailing list, bulk mail, a bounce, or an automatic message is
refused, also when `to` names a person. The agent reads why. The audit log records
`send.reply.refused.automatic`. The gateway recognises them by the `Auto-Submitted`, `Precedence`,
`List-Id`, `X-Autoreply`, and `X-Autorespond` headers, an empty `Return-Path`, or a
sender named `mailer-daemon` or `postmaster`. Mail without these signs is not
recognised.

## Sends with an uncertain outcome

A connection can fail after the mail server accepts a message but before the
gateway hears about it, or the gateway can stop during a send. The send then returns `success: false` and
`outcome: "uncertain"`, and the audit log records `send.new.uncertain` or
`send.reply.uncertain`. The gateway never retries it. Repeating the same
idempotency key returns the same answer without sending, including after a
restart. A reply keeps its lock on the original message.

A Sent folder without the message proves nothing, because not every provider stores one.
Ask the recipient or the operator before sending again with a new key.
A send still fails as an error, and can be retried with the same key, when the
server clearly refused it or when connecting and signing in failed. The gateway
tests both before each send. If a sent message cannot be recorded, the result
says so in `detail`.

A key that comes back with other recipients, another subject, or another text sends
nothing. The result has `outcome: "key_reused"` and the answer for the first message in
`first_result`. The gateway stores only a digest of each message for this. When a
reply with the same key names another message, either answer says in `reply_to_ref` which
message was answered, because a moved message gets a new reference. If a
read of that reference in its original folder says that the message was not found, it is
probably the same message. The gateway stores no copy in the Sent
folder itself, so a missing copy there does not prove that nothing was sent.

The audit log records a refused send, for example `send.new.refused.rate_limited`,
`send.new.refused.frozen`, or `send.reply.refused.already_replied`.

## Launchpad Mail owner interface and Email Manager bot

### Owner HTTPS origin (`/#launchpad`)

The operator HTTPS server on port `45874` serves pinned static `/launchpad-mail.js`
and `/launchpad-mail.css` assets on the same Tailnet-only origin. Navigating to
`https://<tailnet-host>:45874/#launchpad` mounts the interface after normal owner
sign-in and keeps password entry, OAuth callbacks (`/oauth/google/callback`), and
`guardedActions` passkey confirmations inside `/page.js`.

Supported owner API actions (`POST /api/do/<action>`):

- `accounts/list`, `accounts/test`, `accounts/test-all`, `accounts/sync`
- `accounts/update` (`account`, `revision`, `label`, `display_name`, `send_as`, `labels`)
- `accounts/remove` (`account`, `revision`) — immediately revokes local access for
  both general agents and Email Manager and persists a `pending_revocations` reminder
  when provider-side revocation is manual or could not complete
- `accounts/dismiss-pending` (`id`)
- `accounts/add`, `accounts/agents`, `reconnect/password`
- `oauth/google/start`, `oauth/google/status`, `oauth/microsoft/start`, `oauth/microsoft/poll`

Live OAuth requires operator-owned client registrations in a separate root-owned
`oauth-providers.json` file (mode `0640`, never world-readable, never bundled) in
the operator configuration directory:

```json
{
  "google": { "client_id": "<operator-google-client-id>", "client_secret": "<operator-google-client-secret>" },
  "microsoft": { "client_id": "<operator-microsoft-client-id>", "tenant": "common" }
}
```

### Separately verified Email Manager enrollment and actions

Email Manager access is disabled by default. To enable it, an operator must:

1. Place a root-owned `email-manager.json` file (mode `0640`) in the operator
   configuration directory:
   ```json
   { "enabled": true, "principal_id": "email-manager" }
   ```
2. Provision a dedicated enrollment socket path (`--email-manager-socket`, created
   with mode `0600` by default; pass the separate `--email-manager-enrollment-by-directory`
   flag only when placing the socket in its own dedicated ACL-restricted directory
   for a separate Email Manager service account—it never inherits generic
   `--enrollment-by-directory`) and root-owned secret file
   (`--email-manager-enrollment-secret-file`, mode `0640`, never world-readable,
   at least 32 characters). Startup fails closed (and tears down any already-started
   identity socket) if `email-manager.json` enables Email Manager without both
   flags, or if any Email Manager flag is passed while Email Manager is disabled.
   Generic `identity.sock` rejects elevated roles or scopes, so a self-declared
   run ID, name, shared user, or shared node cannot obtain Email Manager access.

When enrolled and authorized, Email Manager has scoped, metadata-only audited
access across all connected accounts (with existing outbound send limits,
idempotency keys, and circuit breakers still enforced). `magic_link` and
`attachments` remain outside the Email Manager scope:

- `accounts`: `list` (connected `grant_id`s and safe routing metadata only)
- `folders`: `list`, `create`, `update` (rename ordinary folders; system roles refused)
- `messages`: `search`, `read`, `update` (`add_flags`/`remove_flags` restricted to
  `\Seen`, `\Flagged`, `\Answered`), `move`, `trash`, `delete_permanent` (single
  exact `folder` + `message_ref` only; no blanket purge)
- `send`: `draft`, `update_draft` (in Drafts only; append-before-delete), `new`, `reply`

## Retention

Audit and encrypted provider state remain local until the operator removes
them. Per-run attachments are removed when the run or its identity ends, and after
24 hours at the latest. Quarantine keeps at most 100 MiB for one run and 300 MiB in
total. A download beyond that is refused and recorded as
`attachments.download.refused.quarantine_full`, or as `busy` when too many scans are
waiting. An agent can free space earlier by discarding an attachment, recorded as
`attachments.discard`. Restarting the service empties quarantine.
Fetched bodies and access tokens are not durable. Files returned by
[attachment export](attachment-export.md) are outside this cleanup.
