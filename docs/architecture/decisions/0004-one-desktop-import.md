# 4. One way to import files on the desktop

Accepted, December 2026.

## Context

`desktop/src/lib.rs` had three ways to import: one that nothing called any more, one for a single
log or ZIP file, and one for everything else. The special way was once faster. Bugs were fixed in
one of them only: with a damaged access log in a ZIP file, a single ZIP failed as a whole, but the
same ZIP next to another file gave the logs that could be read.

## Decision

- Every import takes the general way, in `desktop/src/import/`. Medians of 9 to 21 imports of 10
  real logs and archives (3 KB to 459 MB) are the same as before, within 1 ms.
- What cannot be read is listed in the report, and the rest is imported, for all kinds of logs and
  as in the browser. Before, an unreadable file next to an access log made the import fail.
- An import that gives nothing fails with `Could not read <path>: <reason>` for each file.
- `pm2`, `mongo` and `nginx` each own the parsing, the loaded data and the page's commands of their
  kind. `import` knows files and archives, and calls the three with bytes.
- What every step needs is in one `Import` value, in place of up to 12 arguments.

## Consequences

A change to imports has one place. A step that is only fast for a single file has to be made in
the general way.
