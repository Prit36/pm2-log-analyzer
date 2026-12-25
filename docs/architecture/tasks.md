# Task pool

Ordered by value. Finished ones are in [progress.md](progress.md).

## Known faults

- [ ] Browser: after a parser worker crashed, its dashboard still names the logs that were lost,
      also next to logs that are added later. No such crash is known: workers catch what they call.
- [ ] Desktop: when `zip::unpack` decodes an entry on one thread it checks the length, not the
      CRC-32.

## Two places for one thing

The first three are in TypeScript for the browser and in Rust for the desktop. The contract tests
import the same files on both targets, which holds them together.

- [ ] Names and first bytes of archives: `src/logs/archives.ts` and `desktop/src/archive.rs`.
- [ ] Which files are worth a look: `mayBeLog` in `src/engine/browser/tasks.ts` and `is_listed` in
      `desktop/src/import/sources.rs`.
- [ ] The directory of a ZIP file: `src/engine/browser/zipDirectory.ts` and `desktop/src/zip.rs`.
- [ ] `nginx-core` has its own histogram of durations, with finer buckets than `Latencies` in
      `request-core`. One type would change its percentiles.

## Size

- [ ] `src/export/report.ts` (about 1,400 lines) has the look of a workbook, its overview sheet and
      its tables. Three modules would each be easier to read.

## Waits for a decision

- An archive with "error" in its name, such as `error-logs.zip`: the browser imports it, the
  desktop ignores it like an error log.
- A damaged PM2 or Nginx log: the browser keeps what came before the damage and says so, the desktop
  leaves the log out. For MongoDB both leave it out. In the same way, the browser keeps the logs
  before the damage in a RAR, 7z or TAR archive, and the desktop leaves the whole archive out.
- A chosen file that no rule knows: the browser takes it for the kind of the open dashboard, the
  desktop for a PM2 log.
- [ADR 2](decisions/0002-unmatched-lines-of-unknown-files.md): should lines of unrecognized files
  count as unmatched?
- `.cargo/config.toml` builds the desktop app for the processor of the computer that builds it
  (`target-cpu=native`). It may not start on an older one.
