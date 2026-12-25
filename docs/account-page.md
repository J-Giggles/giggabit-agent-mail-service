# Account page

The account page shows every connected mail account, when it was last tested, and
what is wrong with it. You can test accounts, reconnect them, add new ones, and
decide whether agents may use them. The same works in a terminal on the server.

The page is off until you turn it on.

## Turn it on

You need MagicDNS and HTTPS certificates in the Tailscale admin console. Your phone
or laptop has to be signed in to Tailscale as you, without tags.

1. On the server, run `giggabit-agent-mail-service-admin page-setup`. Choose a word
   that only you know. The command fetches a certificate, renews it every week, and
   restarts the mail service. Agents that are running need a new run afterwards.
2. Run `giggabit-agent-mail-service-admin add-device`. It shows the address of the
   page and a code.
3. Open the address on your phone or laptop, choose **Register this device**, and
   enter the code. Your device asks for your face, fingerprint, or PIN.
4. Answer `yes` in the terminal.

Repeat steps 2 to 4 for each further device. `remove-device` removes one and signs
everyone out. `page-off` turns the page off and forgets all devices.

The name of your server appears in public certificate logs, as with every
certificate that Tailscale fetches.

## Without your device

Run `giggabit-agent-mail-service-admin page-code` and choose **Use a code from the
server** on the page. The code works once, for 10 minutes. You can also do
everything in the terminal, without the page.

## What the page shows

| State | Meaning |
| --- | --- |
| Works | The last test signed in for reading and for sending. |
| Needs you | The login, the certificate, or the settings have to change. |
| Unknown | It was not tested yet, or the server could not be reached. |

A test signs in and out. It reads no message and sends none. An account can be
tested every 10 seconds, and 6 times in 15 minutes. After 12 refused sign-ins at one
host, everything there waits 15 minutes, so that the host does not lock you out.
When one server fails for several accounts, the page says so once.

## Reconnect an account

This works for accounts with a password (IMAP). Google and Microsoft accounts are
reconnected with `add-google` and `add-microsoft`, with the same ID as before.

First check the stored mail servers and the login name. If the mailbox has moved to
another provider, enter the new provider's servers there. Then enter the password. It
goes only to the servers that you confirmed. The new login is tested first. If reading
or sending fails, the old login stays. The account keeps its ID,
its limits, and its permissions, so agents continue with it.

A connection is always encrypted before the password is sent, and the certificate is
always checked. Neither can be turned off. Only a mail server on this machine itself,
stored with the `add-password` command as `localhost`, `127.0.0.1`, or `::1`, is used
without encryption, by agents and by the test. If that mail server is not running, another
program on this machine could take its port and receive the stored password.

A damaged login cannot be reconnected on the page. Add the account again with the admin
command and the same ID.

## Add an account

For iCloud, make an app-specific password at `account.apple.com`, under **Sign-In
and Security**. Never enter your normal Apple password. Changing the Apple password
ends all app-specific passwords, so the account needs a new one then.

A new account starts closed: no agent can use it. **Let agents use it** opens it to
every agent that may use this service, and **Don't let agents use it** closes it
again. There are no permissions for single agents.

The commands `add-password`, `add-google`, and `add-microsoft` add new accounts closed,
too. They stop the service for a moment. When it runs again, open the account with
`allow-agents` and its ID. If an account with this ID exists already, an open account
stays open, and a closed one stays closed. An ID that belongs to another mail address is
refused.

Closed accounts are stored apart from the others, also encrypted. A version without
this page does not know them, so going back to one cannot open them. If you add an
account with the same ID again in such a version, it is open there, and it stays open
when you go forward.

## Commands

```text
giggabit-agent-mail-service-admin accounts
giggabit-agent-mail-service-admin test-account [ID]
giggabit-agent-mail-service-admin test-accounts
giggabit-agent-mail-service-admin reconnect [ID]
giggabit-agent-mail-service-admin add-account
giggabit-agent-mail-service-admin allow-agents [ID]
giggabit-agent-mail-service-admin stop-agents [ID]
```

They need root access and do not stop the service. Passwords are asked for and stay
hidden. They are never part of a command. The page is the better place for passwords,
because you enter them on your own device.

## What protects the page, and what does not

The page keeps out everyone who does not have your device and your face, fingerprint,
or PIN, and no program can read your passwords from it. Anyone with administrator
rights on the server can still read everything, so give those rights to nobody and to
no program that you would not trust with your mail.

- It answers only on the Tailscale address, only devices of the operator, and never
  the server itself.
- It opens with a passkey, and asks for it again before anything changes. The passkey
  confirms exactly what you see, and nothing else. A session that you opened with a code
  of the server asks for nothing more, because there may be no passkey. A session ends after 15 minutes, and
  when you reload the page.
- Passkeys are stored in a file that only root can change.
- The service runs under its own account, and only it can open the stored logins.
- No password or token appears in the page, an answer, a log, or the audit log. The
  audit log records who did what to which account, and the result. It also records
  sign-ins, refused codes and passkeys, and added and removed devices.
- Other websites can neither call the page nor show it inside them.

It does not protect against root on the server, a stolen and unlocked device, or
software that controls the browser in which the page is open.

**A user of the server who may change Tailscale's settings** (`tailscale set
--operator`) could put another page at the address of this one. The certificate would
be real, so the browser would not warn you. Two things help:

- **Look for your word** before you use your passkey or enter anything. If it is missing
  or wrong, close the page and enter nothing. Only before your first device is
  registered does the page show no word. Enter nothing but the code of `add-device`
  then. The right word is a good sign, but no
  proof: the page shows it to every program on your own devices, also before you
  sign in, so such a program could have passed it on.
- **A passkey works only at the real address.** A page at any other address cannot use
  it.

They do not help against somebody who can also use one of your own devices. To close
this gap, take the right away with `sudo tailscale set --operator=`, once nothing else
needs it. Then run `page-setup` again and choose a new word, in case the old one is
known.
