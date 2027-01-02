# Changelog

All notable changes are documented here. The project follows Semantic
Versioning once it reaches 1.0. Before then, breaking changes include migration
notes.

## Unreleased

- add Launchpad Mail Design B owner gateway support on the existing Tailnet HTTPS
  operator origin (`/#launchpad` pinned static asset mount, `last_sync_at`,
  `display_name`, verified `send_as` / `send_as_options`, `labels`, optimistic
  `revision`, effective `email_manager` status, `accounts/sync`, `accounts/update`,
  `accounts/remove` with immediate local revocation and persistent
  `pending_revocations`, `accounts/dismiss-pending`, live Google PKCE and
  Microsoft device-code OAuth via root-owned `oauth-providers.json`) and a
  separately verified Email Manager bot enrollment/scope boundary
  (`email-manager.json`, dedicated enrollment socket + credential, `accounts.list`,
  `folders.update`, `messages.update`, `send.update_draft`, and single-message
  `messages.delete_permanent`);
- handle `--help`, missing arguments, and unknown subcommands directly in the
  `giggabit-agent-mail-service-admin` wrapper without invoking `pkexec`, refuse
  immediately when non-root commands are run without a terminal or graphical
  session, and bound every `pkexec` call (admin wrapper, `install.sh`,
  `uninstall.sh`, and `upgrade.sh`) with a `timeout` limit;
- tailor `quarantine_full` advice to distinguish per-run vs shared capacity
  (avoiding telling a run at its own 100 MiB limit to wait for other runs, or an
  empty run hitting the shared limit to discard attachments), document
  `ProcessAttachmentChecker`'s bounded teardown trade-off, and add tests for
  service export policy/scanner wiring, OAuth token refresh timeouts, and
  provider verification handling of uncertain sends and skipped search results;
- add folder creation follow-ups: validate folder names and provider support
  before counting against the 10-per-minute folder creation limit (recording
  `folders.create.refused` / `folders.create.refused.*` metadata-only audit
  events without consuming quota), state in the `folders` tool description and
  refusal that password mailboxes do not support folder creation, treat
  `NAMESPACE` `NO` refusals as temporary retries instead of unsupported servers,
  resolve selectable `Drafts`/`Trash` folders in `admin verify` in the same
  order as normal draft/trash behavior, and remove unreachable namespace-shape
  checks and the obsolete ImapFlow `listOnly` cast;
- update `cross-spawn`, `domutils`, `hono`, and `vite` to clear published
  security advisories;
- parse messages in separate processes with size, time, and memory limits,
  and report messages that a search skipped instead of failing the search;
- keep running when a mail server drops a connection;
- **breaking:** replies must name their recipient in `to`, and each recipient
  entry must be exactly one address. Reading a message now returns `sender`, with
  a warning when the message is unusual;
- match magic links by parsed sender and by the mail server's arrival time, and
  say so when an operator has not turned them on for a mailbox;
- **breaking:** harden magic-link claims and operator policy loading: require
  root-owned, root-only-writable policy files and parent directory (not
  symlinks), and root-owned ancestor directories not writable by non-root (or
  sticky; root-owned ancestor symlinks whose resolved hierarchy meets the same
  rules are accepted), accept `magic_link.enabled: false` with existing `rules`,
  require an explicit time zone in `request_time`, ignore pre-request messages
  even when unreadable or truncated, search beyond the newest 100 folder
  messages using arrival times, and report `search_limited` when more than 100
  post-request messages arrive or more than 20,000 messages fall in the recent
  search window. Migration: before upgrading, replace any policy file or
  directory symlinks with regular files/directories, set `operator.json` and
  `attachment-export.json` (when present) to mode `0640` (without group or world
  write bits), and pass timezone-qualified ISO 8601 values for `request_time`;
  `upgrade.sh` creates the `giggabit-mail` account/group and sets
  `root:giggabit-mail` ownership (recursively) and mode `0750` on
  `/etc/giggabit-agent-mail-service` during the upgrade;
- refuse replies to mailing lists and to messages without a return address, which
  were not recognised before;
- tell agents in the magic-link skill to stop when the capability is off,
  return a distinct agent-readable refusal when no matching magic-link message
  has arrived yet (keeping ambiguity and other claim errors generic), classify
  the account check into three states (expected account, another or unknown
  account, and not signed in — retrying only the last), report distinct outcomes
  when `claim`, `consume`, or wrong-account sign-out fails, catch navigation and
  follow-up errors inside the isolate without leaking URLs, and note that the
  early `release` probe cannot tell an unknown mailbox from an allowed one;
- upgrade installations made from builds older than 0.1.0, and keep their storage
  format and audit hashes;
- make upgrades safe to interrupt: read every stored login with the new version
  first, put the old version back if anything fails, and add
  `upgrade.sh --check`, `upgrade.sh --rollback`, and `upgrade.sh --forward`.
  `install.sh` is now for new hosts only. A saved version that does not say whether
  it is older or newer is refused;
- add `new-key`, which writes all stored logins again under a new master key, and
  `remove-old-key`, which then deletes the old one for good;
- add an account page and matching commands that show every account with its last
  test, reconnect password accounts, and add new ones. A login is saved only after
  reading and sending both worked. A new account is closed to agents until the
  operator opens it. The page is off until `page-setup`. See `docs/account-page.md`;
- `add-password`, `add-google`, and `add-microsoft` add new accounts closed to agents,
  too. Open one with `allow-agents`. Signing in again to an existing account keeps it
  open or closed, as it was;
- run the service under its own system account, `giggabit-mail`. An upgrade
  creates the account and hands the stored data over, and `upgrade.sh --rollback`
  hands it back. The `acl` package is a new requirement;
- refuse to create a new master key when a login vault exists;
- let only one process at a time use the stored state, and add
  `admin check-state`;
- delete a stored login that can no longer be read when it is revoked, and say
  that the provider still has to end its access;
- report a send as uncertain, and never repeat it, when the connection fails
  after the server may have accepted it;
- add idempotent creation of nested mailbox folders;
- tell agents when they reach the folder creation limit, and say in `admin verify`
  why the test folder could not be created. For a server that does not match the
  pinned namespace, it uses an existing test folder and checks everything else;
- add operator-controlled export of PNG, JPEG, and CSV attachments,
  off by default and gated by content checks, ClamAV, a size cap, and audit;
- accept full-length IMAP attachment references in quarantine, which previously
  refused references over 128 characters, so that downloads and previews from
  ordinary mailboxes work;
- let agents discard a downloaded attachment, which frees its space in quarantine,
  clarify quarantine-full advice when other runs hold space, report synchronous
  attachment-check fork failures as busy with late-error protection, and re-check
  run/identity expiry after attachment downloads before scanning;
- send no reply for a run that ended while the gateway was reading the original
  message;
- tell agents why a message cannot be read or a send was refused (including malformed
  recipients, missing or invalid idempotency keys, expired message references on move
  and trash, and caveats on Sent folders for uncertain sends and already-replied
  messages), and do not call a message missing when the connection ended;
- keep inline `cid:` links in parsed HTML so large inline images do not inflate HTML
  size checks or mark complete reads as truncated;
- accept a sender's own punycode domain in the display name without a misleading-name
  warning;
- let the built admin and operator CLI commands run when started through a symlink;
- say so when an idempotency key comes back with another message, instead of returning
  the first answer;
- warn about a sender whose display name shows another address;
- let `admin revoke` finish when Google had already ended the access;
- run at most two malware scans at once, and keep at most 100 MiB in quarantine for
  one run and 300 MiB in total, also when export is off;
- make text previews of attachments work in the installed service, whose unit forbade
  the way in which the sandbox cut off the network. They need unprivileged user
  namespaces, and `doctor.sh` says whether the host allows them;
- harden HTML entity decoding for the disabled-by-default Magic-Link
  Capability;
- keep typed secrets hidden in the admin command, and restore the terminal when it is
  cancelled;
- make verification fail closed when required tools are missing;
- support releases after the sanitized root commit;
- make the public quickstart exercise strict synthetic integration; and
- group Bun-aware dependency updates and refresh GitHub Actions runtimes.

## 0.1.0 - 2026-07-12

Initial public preview:

- tailnet-only MCP mail gateway with short-lived agent identities;
- operator-owned Microsoft Entra, Google, and TLS IMAP/SMTP providers;
- encrypted credential storage, local metadata-only audit, circuit breakers,
  attachment quarantine, and recoverable deletion;
- guided systemd Linux installation and synthetic Docker environment;
- client-neutral MCP launcher and optional Codex plugin; and
- disabled-by-default, policy-constrained Magic-Link Capability.
