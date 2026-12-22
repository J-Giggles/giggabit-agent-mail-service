# Attachment export

By default an agent can quarantine an attachment and preview eligible text, but
it cannot receive the file. Attachment export is an operator opt-in that returns
the raw bytes of a small set of file types.

## Turn it on

Edit `/etc/giggabit-agent-mail-service/operator.json` as root and name each
Mailbox Grant that may export:

```json
{
  "attachment_export": {
    "enabled": true,
    "grant_ids": ["example-mail"],
    "max_bytes": 5242880
  }
}
```

Keep any existing `magic_link` section beside it. Then restart the service:

```bash
sudo systemctl restart giggabit-agent-mail-service.service
```

`max_bytes` is optional. It defaults to 5 MiB (5242880) and cannot exceed 10 MiB
(10485760). Base64 makes the MCP response about one third larger than the file.

Export stays off when the file, the section, or the grant is missing. A
malformed section stops the service from starting, as any invalid Operator
Configuration does. No tool argument can change the policy.

To turn export off, set `attachment_export` to `{ "enabled": false }` and
restart. Remove the section before you roll back to a version without this
feature, because older versions reject unknown settings.

## Use it

An agent calls `attachments` with `action: "download"`, then again with
`action: "export"` and the same `grant_id` and `attachment_ref`. The result has
metadata plus one embedded MCP resource whose `blob` is the base64 file.

Only the run and grant that downloaded an attachment can export it, and only
until its quarantine expires.

## What is accepted

The filename extension, the declared MIME type, and the content must all match
one row. A generic type such as `application/octet-stream` is refused.

| Type | Content check |
| --- | --- |
| PDF | Header and end marker. No encryption, JavaScript, launch, embedded-file, remote-go-to, form-submission, rich-media, or XFA names, and nothing that can open a web address without a click. This includes compressed object streams. |
| PNG | Complete chunk sequence with valid checksums and nothing after the end. |
| JPEG | Complete marker sequence with nothing after the end. |
| CSV | UTF-8 text without control characters. Comma or semicolon delimiter, at least two columns, and the same number in every row. |
| DOCX | Strict ZIP with bounded expansion. One macro-free Word main document. Every part has an allowed type and matching content. Every relationship and field is on an allow list, so macros, OLE objects, ActiveX, embedded packages, DDE, and external content are refused. Web, mail, and telephone hyperlinks are allowed. |

These checks refuse some legitimate files. Open those in your mail client.
Examples are:

- a DOCX with an embedded spreadsheet, embedded fonts, or saved printer settings;
- a DOCX whose field codes are split across tracked changes, or whose links
  point to files;
- a PDF with attachments or malformed syntax that readers would repair; and
- a PDF with actions tied to opening, closing, or moving between pages or form
  fields, or with one action chained to another;
- a PDF whose document-open action is stored separately, if it also stores a
  link action separately;
- a PDF whose text or links contain a blocked name after a slash, such as a web
  address ending in `/JavaScript`.

A PDF may contain links that a reader has to click. Their addresses are not
checked. A link can use any address, including a `file:` or
`javascript:` one, so do not follow links in an exported PDF automatically.

CSV data is never altered. `spreadsheet_formula_risk` is `true` when a cell could
run as a formula. Import such a file as text instead of opening it directly.

An accepted file is still untrusted. ClamAV and these checks lower the risk, but
they do not prove that a file is safe.

## Audit

Each attempt on a connected grant writes one metadata-only record with a hashed
attachment reference. A successful export is `attachments.export`. A refusal is
`attachments.export.refused.` followed by one of these reasons:

| Reason | Meaning |
| --- | --- |
| `not_enabled` | The policy does not allow this grant. |
| `unavailable` | This run and grant hold no current attachment with that reference. |
| `busy` | This run already has an export in progress, or two others are running. The agent can retry. |
| `too_large` | The file exceeds `max_bytes`. |
| `type_not_allowed` | The filename extension is not on the list. |
| `type_mismatch` | The declared MIME type does not match the extension. |
| `invalid_content` | The content is not a well-formed file of that type. |
| `active_content` | The file has, or may hide, active or embedded content. |
| `scan_failed` | ClamAV was missing, timed out, or gave no clear verdict. |
| `infected` | ClamAV raised an alert. |
| `internal_error` | The export failed for another reason. |

The agent sees only a generic failure. If the record cannot be written, nothing
is exported.
