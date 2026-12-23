# Keep the storage format of an installation

Builds older than 0.1.0 label stored logins and audit hashes differently. The
gateway reads logins with either label. Each installation has one storage format,
recorded in its vault, which decides the label for everything it writes and the
key for audit hashes. An installation keeps its format, and logins are never
converted to the newer label. The older build can therefore always read the
stored state again, so moving back only means changing the program files. The
label has no effect on security, so a later conversion would gain nothing.

Stored state is never put back from a copy when an installation moves back. An
old copy could hold renewed tokens that a provider no longer accepts, and would
have forgotten which messages were already sent.

Only one process at a time may use the stored state, because the send state is
loaded once and saved whole.
