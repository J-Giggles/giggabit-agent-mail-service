# Gate attachment export behind operator policy

The gateway will return raw attachment bytes only for Mailbox Grants that the
operator lists in Operator Configuration. It otherwise keeps attachments in
quarantine. Agent input cannot enable export or widen its limits, and existing
installations keep export off after an upgrade.

The export policy has a file of its own beside the shared one. Versions without
export refuse settings that they do not know. With the policy in the shared file,
they could not start after an upgrade was undone or rolled back.

Export accepts PNG, JPEG, and CSV when the extension, declared MIME
type, and content agree. The gateway reads the quarantined file into memory
once, checks and scans that buffer, writes the audit record, and returns the same
buffer. ClamAV receives the bytes over standard input, so no file can be swapped
between the scan and the export. Exceeding a ClamAV limit counts as an alert,
because `clamscan` otherwise reports oversized content as clean.

The format checks are small, strict readers, not new parsing dependencies. They run in
a process of their own with a time limit, because a sender chooses the bytes and the
gateway has only one thread. They refuse anything ambiguous, which rejects some legitimate
files, and exported files remain untrusted. Exporting any file that ClamAV passes
was rejected, because signature scanning alone does not stop disguised archives
or new scripts.

PDF and Word documents are left out. Readers repair malformed documents in
different ways, so a check that approves the original bytes cannot match every
reader. Supporting them needs a different approach, such as exporting a rebuilt
copy.
