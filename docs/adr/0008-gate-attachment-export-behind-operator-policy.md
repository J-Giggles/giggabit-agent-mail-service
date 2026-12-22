# Gate attachment export behind operator policy

The gateway will return raw attachment bytes only for Mailbox Grants that the
operator lists in Operator Configuration. It otherwise keeps attachments in
quarantine. Agent input cannot enable export or widen its limits, and existing
installations keep export off after an upgrade.

Export accepts PDF, PNG, JPEG, CSV, and DOCX when the extension, declared MIME
type, and content agree. The gateway reads the quarantined file into memory
once, checks and scans that buffer, writes the audit record, and returns the same
buffer. ClamAV receives the bytes over standard input, so no file can be swapped
between the scan and the export. Exceeding a ClamAV limit counts as an alert,
because `clamscan` otherwise reports oversized content as clean.

The format checks are small, strict readers in the gateway, not new parsing
dependencies. They refuse anything ambiguous, which rejects some legitimate
files. Readers repair malformed PDF and XML in different ways, so the checks
refuse malformed syntax instead of guessing. The PDF check looks for
active-content names and is not a full PDF parser, so exported files remain untrusted. The alternative of exporting any
file ClamAV passes was rejected because signature scanning alone does not stop
new macros, scripts, or disguised archives.
