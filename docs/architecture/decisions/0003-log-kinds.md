# 3. One set of rules for the kind of a log

There were four copies of the rules that tell PM2, MongoDB and Nginx logs apart, and each gave
another answer for some names. `nginx-mongo.log` was MongoDB on the desktop and Nginx in the
browser. `mongo1.log` had a kind only in the browser's main thread, and colored PM2 logs only in
Rust.

Now `src/logs/kind.ts` decides in the browser, for the page and all workers, and
`desktop/src/kind.rs` on the desktop. `tests/unit/logKinds.json` holds both to the same
cases. A single copy would need Wasm on the page's main thread before the first file can be looked
at.

- What a log contains wins only for access logs, because their lines are unmistakable. Otherwise
  the name goes first, then the content.
- Names are checked for Nginx, then MongoDB, then PM2.
- The new rules accept every name that one of the old copies accepted.
- Names of hidden files, macOS metadata and error logs are ignored (`isIgnoredFile`,
  `archive_core::is_ignored_file`).
- [ADR 2](0002-unmatched-lines-of-unknown-files.md) describes explicit selections, unknown
  archive entries and damaged inputs.
- The browser reads slices of a Blob before the workers are available. The desktop can read
  memory-mapped bytes directly. Their file selection and signature checks share cases in
  `tests/unit/fileRules.json`. The ZIP readers use the same contract inputs, including stored
  entries, long local fields, nested archives and ZIP64 with a maximum-length comment.
