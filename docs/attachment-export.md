# Attachment export

By default an agent can quarantine an attachment and preview eligible text, but
it cannot receive the file. Attachment export is an operator opt-in that returns
the raw bytes of a small set of file types.

## Turn it on

Create `/etc/giggabit-agent-mail-service/attachment-export.json` as root, and name
each Mailbox Grant that may export:

```json
{
  "enabled": true,
  "grant_ids": ["example-mail"],
  "max_bytes": 5242880
}
```

Give it the owner, group, and mode of `operator.json` beside it, and restart the
service:

```bash
cd /etc/giggabit-agent-mail-service
sudo chown --reference=operator.json attachment-export.json
sudo chmod --reference=operator.json attachment-export.json
sudo systemctl restart giggabit-agent-mail-service.service
```

`max_bytes` is optional. It defaults to 5 MiB (5242880) and cannot exceed 10 MiB
(10485760). Base64 makes the MCP response about one third larger than the file.

A file that is malformed or cannot be read stops the service from starting, as any
invalid Operator Configuration does. `giggabit-agent-mail-service-admin
check-state` reports it as `operator_policy`. A Mailbox Grant that does not exist is
ignored, and the service says so in its log when it starts. An account that is closed
to agents cannot be exported from, and closing one drops what was downloaded from it. Once you open it on the account page, its export
works without a restart, if the policy names it. No tool argument can change the
policy.

## Turn it off

Delete the file, or set `enabled` to `false`, and restart the service. The other
settings can stay in the file. Agents then no longer see the export action. Files
that they already received stay with them.

The policy has a file of its own, so it does not get in the way when you go back to a
version without export. That version does not read the file, and simply has export
turned off. Repair or delete a malformed file first: `upgrade.sh` can refuse to go
back while the installed version reports a problem.

## Use it

An agent calls `attachments` with `action: "download"`, then again with
`action: "export"` and the same `grant_id` and `attachment_ref`. The result has
metadata plus one embedded MCP resource whose `blob` is the base64 file.

With `action: "discard"`, the agent gives up an attachment that it no longer needs. A run
has room for 100 MiB.

Only the run and grant that downloaded an attachment can export it, and only
until its quarantine expires.

## What is accepted

The filename extension, the declared MIME type, and the content must all match
one row. A generic type such as `application/octet-stream` is refused. For CSV, the
other types that mail programs declare are accepted too, such as
`application/vnd.ms-excel`, which Windows uses when Excel is installed. The content
decides: a real Excel file is refused under any name and type.

| Type | Content check |
| --- | --- |
| PNG | One unbroken run of pixel data, known metadata chunks, valid checksums, and nothing after the end. |
| JPEG | One baseline or progressive image with standard segments, and nothing after the end. |
| CSV | UTF-8 text without control or direction-override characters. Comma, semicolon, or tab delimiter, at least two columns, and the same number in every row. |

Images are limited so that a small file cannot use up a viewer's memory. An image
may have about 110 million pixels, or half that with 16-bit colour, and 32,767
pixels on a side. Progressive JPEG scans and compressed PNG metadata are limited
too.

A file is refused when it contains the marks of a PDF, PostScript, ZIP, RAR, 7z,
tar, ISO, or VHD file, or, for an image, common HTML, SVG, or PHP markup. Short
marks also occur by chance in compressed pixels. After the first 1,024 bytes, only
longer marks count there, and a ZIP file only when its directory is there too.
This stops common files that are valid in two formats, not every possible one. Keep
the file's name and type when you pass it on.

These checks refuse some legitimate files. Open those in your mail client.
Examples are phone photos that store a video or second picture after the image,
animated PNGs, tables with a title row, and spreadsheets saved in an encoding
other than UTF-8.

PDF and Word documents are not supported. Readers repair malformed documents in
different ways, so a check on the original file cannot show what a reader will
do with it.

Image metadata, such as a location or comment, is kept. Data can also be hidden
inside metadata, pixels, or unused space in the compressed image data.

CSV data is never altered. `spreadsheet_formula_risk` is `true` when a cell
could run as a formula. It can be `true` for harmless cells too, such as a phone
number that starts with `+`, a date such as `02-Jan-2024` after a negative number,
or a dash that stands for "nothing" in a table with tabs. Import a flagged file as text instead of opening it directly. The check
covers cells separated by commas, semicolons, tabs, or `|`. It does not cover
another separator chosen during import, and it may ignore arithmetic on plain
numbers.

An accepted file is still untrusted. ClamAV and these checks lower the risk, but
they do not prove that a file is safe.

## Audit

Each attempt that names a connected grant writes one metadata-only record with a hashed
attachment reference. A successful export is `attachments.export`. A refusal is
`attachments.export.refused.` followed by one of these reasons:

| Reason | Meaning |
| --- | --- |
| `not_enabled` | The policy does not allow this grant. |
| `unavailable` | This run and grant hold no current attachment with that reference. The run may have ended, or the account been closed to agents, also during the scan. |
| `busy` | This run already has an export in progress, two others are running, too many scans are waiting, or the host could not start the check in time. Trying again later can work. |
| `too_large` | The file exceeds `max_bytes`. |
| `type_not_allowed` | The filename extension is not on the list. |
| `type_mismatch` | The declared MIME type does not match the extension. |
| `invalid_content` | The content is not a well-formed file of that type. |
| `check_failed` | The check of the content took too long, or its process ended. |
| `scan_failed` | ClamAV was missing, timed out, or gave no clear verdict. |
| `infected` | ClamAV raised an alert. |
| `internal_error` | The export failed for another reason. |

The agent reads that it can try again after `busy`, and that a file can never be
exported after `type_not_allowed`, `type_mismatch`, and `invalid_content`. Everything else is a generic failure. The audit log has the reason.
If the record cannot be written, nothing is exported.
