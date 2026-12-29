# Advanced Magic-Link Capability

The Magic-Link Capability handles an expected passwordless-authentication
message without exposing its bearer URL as plaintext to the MCP client. It is
disabled by default.

Enable it only for a dedicated non-primary mailbox and staging/test
application. Operator Configuration must allowlist the Mailbox Grant, expected
sender, and exact HTTPS hostname. Agent arguments may narrow but cannot expand
that policy.

Edit `/etc/giggabit-agent-mail-service/operator.json` as root, using only your
own non-secret policy identifiers:

```json
{
  "magic_link": {
    "enabled": true,
    "rules": [
      {
        "grant_id": "staging-mail",
        "expected_senders": ["login@example.invalid"],
        "expected_hostnames": ["staging.example.invalid"]
      }
    ]
  }
}
```

Restart the service after policy changes. Keep `enabled` false when the
capability is not required; existing `rules` may stay in the file when
`enabled` is `false`. Before you install an older version, remove `rules` from
`operator.json` while magic links are off.

`/etc/giggabit-agent-mail-service`, `operator.json`, and `attachment-export.json`
(when present) must be owned by `root` (with the service group, for example
`root:giggabit-mail`, so the service can read mode `0750` on the directory and
`0640` on the files), must not be symlinks, and must be writable only by `root`.
Every ancestor directory above `/etc/giggabit-agent-mail-service` must also be
owned by `root` and not writable by non-root (unless sticky); an ancestor
symlink is accepted only if it is owned by `root` and its resolved directory
hierarchy meets the same rules. Otherwise the service refuses to start
(`operator configuration is not trusted: check owner (root:<service-group>), mode, and symlinks`)
and `check-state` reports `operator_policy`.

A claim requires `request_time` to be an ISO 8601 timestamp with an explicit
time zone (for example `2026-07-12T07:59:00Z`, `2026-07-12T07:59Z`,
`2026-07-12T09:59:00+02:00`, or `2026-07-12T09:59:00+0200`). It needs exactly
one message that the mail server received at or after `request_time`, from the
expected sender, to the recipient alias. The gateway compares the parsed sender
address, refuses a message whose From line is unusual, and ignores the date that
the sender wrote. Messages whose mail-server arrival time is before
`request_time` are ignored even when unreadable or truncated; unreadable or
truncated messages without an earlier arrival time still fail the claim closed.
If more than 100 messages arrived at or after `request_time`, or more than
20,000 messages fall within the recent search window (from two days before
`request_time`), the claim fails closed and reports that the search was limited.

When no mailbox is enabled in `operator.json`, the `magic_link` tool is not
advertised at all. When `magic_link` is enabled for another mailbox, calling it
for a mailbox outside the policy returns `outcome: "disabled"` and reads no
messages.

**A claim cannot tell a well-forged sender from the real one.** The gateway does
not check whether the mail provider verified the sender. A forged message that
arrives first could sign the browser in to an account that someone else controls
on the expected site. Use this only with a test mailbox and a test account, and
never enter real data in the session.

Claims are correlated by request time, recipient alias, sender, and exact
hostname; bound to one agent run; encrypted to a caller-supplied public key;
single-use; and limited to five minutes. Consumption moves the correlated
message to provider trash. Release abandons the claim without disclosing the
link.

Never use ordinary message search/read to obtain a magic link, never copy it
into model context, and never let mail content choose a destination. The
included loopback staging harness is synthetic test infrastructure, not a
production web application.
