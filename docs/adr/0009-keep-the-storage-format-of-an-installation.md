# Keep the storage format of an installation

Builds older than 0.1.0 label stored logins and audit hashes differently. The
gateway reads logins with either label. Each installation has one storage format,
recorded in its vault, which decides the label for everything it writes and the
key for audit hashes. An installation keeps its format, and logins are never
converted to the newer label. The older build can therefore always read the
stored state again, so moving back only means changing the program files. The
label has no effect on security, so a later conversion would gain nothing.

There is one exception. `admin check-state --adopt-july` sets the older format
and writes every login again under the older label. It exists for the upgrade of an
installation that began with an older build, where the vault may be empty or hold
logins of both kinds. It changes nothing when anything stored has a problem. On an
installation that began with 0.1.0 or later it would change the audit hashes, so
operators should not use it by hand.

An older vault without any login cannot be told apart from a new one. If its
program was uninstalled first, the next installation counts as new, and its audit
hashes start again.

Stored state is never put back from a copy when an installation moves back. An
old copy could hold renewed tokens that a provider no longer accepts, and would
have forgotten which messages were already sent.

Only one process at a time may use the stored state, because the send state is
loaded once and saved whole.
