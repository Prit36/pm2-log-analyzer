# 2. Which files contribute unmatched lines

The browser used to send every unrecognized archive member to PM2. The desktop left those
members out. A README next to a log could therefore increase the browser's unmatched count.

## Decision

Only files identified as logs contribute lines from an archive or folder. For example,
`notes.txt` containing plain prose is skipped, while unmatched lines in `api-out.log` still count.
An explicit file selection signals intent. When neither its name nor its contents identify a
kind, use the open dashboard. The desktop command uses PM2 when an older caller omits
`unknownKind`.

Hidden files, macOS metadata and error logs are ignored. An archive such as `error-logs.zip`
can contain valid logs. Check each entry individually. A single compressed error log such as
`api-error.log.gz` is still an error log.

## Failure and recovery

Keep independently decodable ZIP entries. Discard a failed entry or an incomplete archive
stream as a unit, including any partial results from that stream. A failure is reported and
cannot prevent a good duplicate from loading now or later. A ZIP length mismatch is a failure.
An incorrect stored CRC-32 alone does not guarantee rejection.

The browser reuses its existing retry mechanism. An attempt that streamed a damaged entry into
shards cancels any uncommitted work, excludes the failed source by its place in the import and
retries. This keeps the normal path streaming with no extra copy or validation pass.
