# Task pool

Ordered by value. Finished ones are in [progress.md](progress.md).

## Two places for one thing

The first three are in TypeScript for the browser and in Rust for the desktop. The contract tests
import the same files on both targets, which holds them together.

- [ ] Names and first bytes of archives: `src/logs/archives.ts` and `desktop/src/archive.rs`.
- [ ] Which files are worth a look: `mayBeLog` in `src/engine/browser/tasks.ts` and `is_listed` in
      `desktop/src/import/sources.rs`.
- [ ] The directory of a ZIP file: `src/engine/browser/zipDirectory.ts` and `desktop/src/zip.rs`.
- [ ] `nginx-core` has its own histogram of durations, with finer buckets than `Latencies` in
      `request-core`. One type would change its percentiles.

## Waits for a decision

- An archive with "error" in its name, such as `error-logs.zip`: the browser imports it, the
  desktop ignores it like an error log.
- A chosen file that no rule knows: the browser takes it for the kind of the open dashboard, the
  desktop for a PM2 log.
- [ADR 2](decisions/0002-unmatched-lines-of-unknown-files.md): should lines of unrecognized files
  count as unmatched?
- `.cargo/config.toml` builds the desktop app for the processor of the computer that builds it
  (`target-cpu=native`). It may not start on an older one.
