# TLS IMAP/SMTP provider setup

The [account page](../account-page.md) tests a login before it saves it, and is the
easier way to add or reconnect an account.

Use this path for providers that expose standards-compatible TLS IMAP and
SMTP. Obtain the server names, ports, username, and app-password requirements
from your provider.

```bash
giggabit-agent-mail-service-admin add-password \
  --mailbox-address owner@example.com \
  --grant-id primary-mail \
  --label "Primary mail" \
  --username owner@example.com \
  --imap-host mail.example.com --imap-port 993 --imap-secure yes \
  --smtp-host mail.example.com --smtp-port 465 --smtp-secure yes
```

The password or app password is requested afterward. Nothing that you type there
appears on the screen. Paste only the password, and only after the question appears.
There is intentionally no password flag or password
environment variable.

Prefer implicit TLS where the provider supports it. For submission on port
587, use the provider's STARTTLS requirements. Do not disable certificate
verification or use plaintext IMAP/SMTP.

Before running the admin verification command, provision one selectable
folder named `Agent Gateway Test` in the provider and make Drafts and Trash
available. Verification uses their existing mailboxes and reports folder
creation as `unsupported (unpinned namespace)`. Restart the service after
verification. No agent may use a new account until you run
`giggabit-agent-mail-service-admin allow-agents primary-mail`.

Provider-specific passwords, app-password policy, quotas, and account recovery
remain the operator's responsibility.
