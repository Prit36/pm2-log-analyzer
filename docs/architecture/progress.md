# Progress

Newest first. Every entry is one or more commits, checked with what is now
`pnpm check`, and names what was found on the way.

## 22. Verification of the import fixes

`pnpm check` passed on Windows. It checked 179 modules, 55 JavaScript and 41 Rust tests, and
63 contract scenarios per target. All 254 report comparisons agreed. All six Wasm binaries
matched fresh builds. Both desktop releases built. The portable app also imported a mixed ZIP
and an Nginx RAR on the build machine.

Median time and peak memory (ms / MiB) across 225 imports, December 26, 2026.

| Platform | Import | Runs per build | main 7ec1271 | Before ee3a04f | After ed77d94 |
|---|---|---:|---:|---:|---:|
| Browser | Raw PM2 | 3 | 144.6 / 456 | 129.6 / 452 | 125.5 / 444 |
| Browser | PM2 ZIP | 7 | 230.6 / 603 | 224.1 / 556 | 228.5 / 564 |
| Browser | MongoDB ZIP | 3 | 275.9 / 724 | 262.3 / 660 | 246.2 / 674 |
| Browser | Mixed ZIP | 7 | 407.2 / 698 | 408.2 / 659 | 398.7 / 668 |
| Browser | Nginx RAR | 7 | 326.6 / 660 | 331.5 / 577 | 335.1 / 579 |
| Browser | PM2 RAR | 3 | 965.2 / 1074 | 919.4 / 1078 | 908.0 / 1078 |
| Browser | 130k endpoints | 3 | 162.0 / 588 | 172.5 / 583 | 154.3 / 592 |
| Desktop | Raw PM2 | 3 | 81.7 / 503 | 73.1 / 495 | 73.1 / 494 |
| Desktop | PM2 ZIP | 7 | 134.2 / 566 | 124.3 / 531 | 122.4 / 541 |
| Desktop | MongoDB ZIP | 3 | 129.4 / 544 | 131.7 / 548 | 130.6 / 552 |
| Desktop | Mixed ZIP | 7 | 227.3 / 651 | 220 / 626 | 223 / 662 |
| Desktop | Nginx RAR | 12 | 133.2 / 585 | 138.5 / 579 | 140.5 / 577 |
| Desktop | PM2 RAR | 7 | 539.3 / 1076 | 513.3 / 1063 | 516.4 / 1081 |
| Desktop | 130k endpoints | 3 | 205.2 / 544 | 173.8 / 546 | 161.8 / 553 |

These are medians of fresh processes in rotating build order on one Windows PC. Each cell has
milliseconds from file selection to the first frame after the results appeared, then peak
working set in MiB for the process tree, sampled about every 25 ms. Short peaks can fall
between samples. The mixed import checks both dashboards. The desktop test uses the local
CPU build. Small differences can fall within run-to-run variation.

The six real imports count 907,336 raw PM2 requests, 956,909 PM2 requests from ZIP, 58,016
slow queries, 907,336 requests and 82,184 slow queries from the mixed ZIP, 1,361,373 Nginx
requests and 7,837,216 PM2 requests from RAR. The synthetic case has 130,000 unique endpoints.
Every run returned the expected counts. The two refactor builds also agree on the other
statistics collected by the benchmark.

The Nginx RAR was slower in the comparison above. In separate five-run checks against main,
the browser took 320 versus 316 ms and the desktop took 134 versus 135 ms. Changing the Nginx
timing lookup or the size of streamed parts did not consistently help, so neither experiment
was retained. The desktop mixed ZIP showed a short-lived peak. A second check at a 3 ms
sampling interval measured 643 MiB versus 683 MiB on main. Neither set of sampled peaks
is a hard memory bound.

## 21. Recover from a failed parser shard

- A child worker can lose its part of a large PM2 or Nginx log while the coordinating parser
  stays alive. A lost committed shard now invalidates that parser and follows the same
  dashboard recovery path as a parser crash. A spare worker can be replaced without dropping
  any logs.
- The browser contract test forces a failed shard reply after loading a 38 MB log, checks
  that MongoDB stayed loaded, then repeats the PM2 import and compares the full report.

## 20. Reports with many PM2 endpoints

- A 7 MiB synthetic log with 130,000 distinct endpoints took 180 ms in the browser, versus
  154 ms on main. The 8 MiB cutoff kept the whole import on one worker.
- Give PM2 imports above 4 MiB to the existing worker pool. Leave the other parsers alone.
  Reserve report space from the largest contributing partition, sum an endpoint in one pass
  and avoid copying the JavaScript array of paths.
- A repeat of five alternating runs measured 149 ms versus 151 ms on main. Peak working set
  was 594 versus 583 MiB. Both reported 130,000 endpoints. All 63 browser scenarios passed.

## 19. Local and portable Windows builds

- Added `pnpm build:exe:portable` and a CI build with a separate output directory. Kept the
  existing local release flags and location. See [ADR 9](decisions/0009-desktop-builds.md).
- The portable release built locally. Rust reported SSE through SSE3 and no AVX2 for it.
  The local build still uses AVX2 on this machine.
- Updated the import documentation for appending, decoder windows, worker limits and ZIP
  checksums.

## 18. Timing keys and percentile definitions

- Moved the exact zero and missing-time keys into `Timing`, shared by the Nginx parser and
  aggregator. Added a two-sample test to both percentile implementations.
- [ADR 8](decisions/0008-latency.md) records why the two ranks and count types must stay
  distinct.

## 17. The same import rules and reports on both targets

- [ADR 2](decisions/0002-unmatched-lines-of-unknown-files.md) now covers unknown files, error
  logs, containers and damage. Both targets run the same 37 folder and archive cases in addition
  to the log-kind cases. RAR requires the full signature prefix. TAR detection checks the header.
- Both ZIP decoding paths use the same local payload offset. The browser handles a full-length
  ZIP64 comment and long local extra fields without an extra file read.
- Removed the last PM2 parity exception. Checked all 63 scenarios against both engines, including
  workbook contents. All 254 comparisons passed. The snapshots agreed, so one shared file now
  records them. Integer counts and timestamps keep full precision.

## 16. Discard damaged imports before retrying

- A failed browser decoder excludes just its ZIP entry or the failed stream on retry. Discarding
  its uncommitted shards also drops partial PM2 and Nginx data. A good sibling, a duplicate in
  another archive and a good copy appended later can all be imported.
- This uses the existing retry path. Healthy files are read once. No ZIP log CRC pass was added.
- Removed both damaged-input exceptions from the parity test. All 235 comparisons passed,
  including append after damage and recovery of a good sibling.

## 15. Recovering from a parser failure

- A worker crash now drops that parser's loaded contents and clears its dashboard immediately.
  Pending filter answers are invalidated. Other dashboards stay loaded.
- The browser contract suite simulates a failure, appends a new file, restores the original and
  checks the counts. It also loads old settings and checks them again after a reload.
- TypeScript and 49 browser scenarios passed.

## 14. Stable endpoint order

- Used the same partition and sort key on both targets for PM2 report rows. Lookup tables keep
  their platform-specific fast hashes. This preserves browser order and avoids a second sort.
- Compared reports in their actual order, including 100 endpoints tied across the top 50 cutoff.
  All 219 cross-target checks passed with the existing damaged-file and unmatched-line exceptions.

## 13. Raw PM2 and ZIP import speed

- Prepared worker pools and reduced copies of raw file ranges. Browser ZIP decoding uses a 4 MiB
  output window, with at most six threads per entry. The whole pool still has up to eight.
- Added unit coverage for Wasm input and for parallel ZIP size and GZIP trailer checks.

## 12. Speed of large ZIP files in the browser

- Timed from outside against the first commit: imports of large ZIP files had become 15 to 22%
  slower. Most of it came with the one parser for all kinds of logs (entry 7).
- MongoDB shards wrote a result for every 8 MB, which has all the lines in it. They now parse a
  stretch of 32 MB for each (`stretchBytes` in `logParser.ts`), and give buffers back right away.
- CRC-32 in Wasm adds three earlier vectors to each new one instead of four, about 30% faster.
- Removed: a check of the CRC-32 of logs in ZIP files, which this branch had added. It slowed large
  imports down. As in the first commit, only the length of the unpacked log is checked, so a log
  with wrong bytes and the right length is shown as it is.

## 11. Review of the whole branch

- Compared with the first commit by machine: test ids, stored settings, visible texts, fields of the
  reports, and pictures of every view and of the drawers.
- `pnpm check:architecture` also checks which crate may use which.
- Restored: an export that asks for more numbers fails if other logs were loaded meanwhile, instead
  of writing those under the old file name. It was lost when all exports got one way to save.
- Deleted: the slowest cron run, which was computed and never shown, and a memory figure that only
  the old benchmarks read.

## 10. Excel reports

- One module had five jobs in 1,500 lines. Each is a module of its own now: the look (`kit.ts`),
  saving (`save.ts`), the first sheet (`overview.ts`), tables (`table.ts`), and the charts that
  several reports have (`reportCharts.ts`). No code changed.

## 9. Damaged logs

- Contract tests of good copies of damaged logs, and an exact comparison of the reports of both
  targets: it rounded the numbers before.
- Found and fixed in the browser: when two logs were copies and the first was damaged, both were left
  out. The files are now read again without the damaged one, like on the desktop.
- Found and fixed in the browser: after a parser worker crashed, adding its logs again said that they
  were already loaded.

## 8. Checks, tests and tools

- `pnpm check` runs every check, and CI runs it on pull requests and pushes to `main`. `pnpm check:architecture` checks the
  import directions, cycles, unused files and exports, single homes for browser features, and that
  the documents name files that exist.
- Tests for the MongoDB, Nginx and Xlsx cores, for constants that Rust and TypeScript both have
  (`tests/unit/constants.json`), and for the messages in the contract tests.
- One benchmark program, `pnpm bench <files…>`, in place of nine that were mostly copies: for each
  kind of log, in a browser or on the desktop. `bench:mongo`, `bench:nginx`, `bench:zip`,
  `bench:native`, `bench:native:mongo` and `bench:batch` are gone. It no longer reports the time to
  extract an archive, as logs are parsed while they are extracted, nor the JavaScript and Wasm heaps,
  which the memory of all processes includes.
- One hook for it in the page instead of four, recorded where every import ends. The entries that an
  archive import skips were counted through workers and Wasm for one of them only.
- What one value looks like is said once for the page and the Excel files: methods, statuses, error
  rates, MongoDB operations and severities, kinds of user agents.
- `CutLine` in `simd-core` puts lines together that two pieces of a log share. Every core did that
  itself.
- Found and fixed: the desktop kept only the last four results for the page to fetch, so it could
  drop one that the page had not fetched yet.
- Found and fixed: the unit test for cron jobs in `pm2-core` failed since the filter format changed.

## 7. Engines, sessions and dashboards

- [ADR 5](decisions/0005-one-engine-contract.md): one `LogEngine` interface with two implementations,
  one for the browser and one for the desktop. Rust puts all reports together for both.
- [ADR 6](decisions/0006-layers.md): the page has layers, and a dashboard describes itself in one
  place.
- [ADR 7](decisions/0007-state-and-stale-answers.md): `src/session` runs imports and filter changes
  the same way on both targets and for all kinds.
- One way to call workers (`src/workers/rpc.ts`), one parser worker for all kinds, and one decoder
  for each archive format.
- One store factory and one page frame, filter bar frame and inspector frame for the dashboards.
- Found and fixed in the browser: Cancel only stopped the kind whose dashboard was open. A cancelled
  import that would replace the PM2 logs lost them. A second request to a PM2 or MongoDB worker could
  leave the first unanswered. Adding the same Nginx log twice counted it twice. An archive with only
  copies of loaded logs said that it had no valid logs.
- Found and fixed on the desktop: a filter change during an import hid its report. PM2 endpoint
  numbers were rounded.
- Found and fixed: the Nginx drawer stayed open after an import.
- Changed messages: one for all kinds of an import instead of one for each. A file of an unknown
  format gives "No valid API, MongoDB or Nginx logs found in the selected files" instead of a list of
  formats. A share of zero is "0%". The box of unread Nginx lines also says how many it shows.
- The theme is stored in `log-analyzer-preferences`. The place where older versions had it is still
  read.

## 6. What the cores share

- `request-core` has the path rules and the latency buckets, quantiles and bins. They were part of
  `pm2-core`, on which `nginx-core` had to depend behind a feature flag; `mongo-core` had a copy of
  the bins, `nginx-core` one of the bucket values.
- `wire-core` writes and reads what the browser's workers send each other. Two hand-written
  formats became lists of fields.
- `pool-core` runs on Wasm too, one thing after the other, so cores need no second version of code
  that uses threads.
- Tests for the latency buckets, which had none.
- Found and fixed: a MongoDB part that could not be read was left out without a word.

## 5. The desktop always uses Rust

- Pasted text goes to Rust like files do, so the page no longer asks which engine holds the loaded
  logs. One command imports text of any kind, one clears any kind, one cancels.
- `desktop/src/commands.rs` has every command of the page and no window, `shell.rs` only the window.
  The contract tests run the real page against those commands.
- New contract tests: pasted text, clearing a dashboard, appending after either, changed filters.
- Found and fixed: clearing PM2 on the desktop also threw away the MongoDB logs, while the page
  still showed them.
- Found and fixed: Cancel on the desktop only stopped Nginx imports. For the others it hid the
  progress and the result came anyway.
- Found and fixed: adding a file while an empty dashboard was open replaced the other dashboards.
- Found: the browser keeps the first part of a damaged PM2 log, the desktop leaves the log out.

## 4. One desktop import

- [ADR 4](decisions/0004-one-desktop-import.md): one way to import instead of three, and one module
  for each kind of log. `desktop/src` has 2,000 lines less.
- Contract tests of damaged and ignored files on both targets.
- Found and fixed: one damaged access log made the import of all other logs in a ZIP file fail.
- Found and fixed: a cancel at the very end of an Nginx import could leave logs loaded that the page
  did not know of.
- An append to PM2 logs puts the report together once instead of twice.
- `pnpm lint` runs Clippy and denies its warnings.

## 3. One set of rules for the kind of a log

- [ADR 3](decisions/0003-log-kinds.md): two implementations with shared cases instead of four.
- Deleted: the ZIP core's classifier, two worker messages nobody sent with their handlers, the
  archive manifest nobody read, `tarExtractor.ts`, byte totals nobody used.
- The archive worker has one function for each format instead of one handler of 200 lines.

## 2. One Cargo workspace

- One lock file, target folder and set of profiles. `cargo test --workspace` covers every crate.
- Wasm builds are reproducible: `pnpm wasm:check` compares `src/wasm` with the sources.
- Found and fixed: the committed Wasm files contained the home folder of the computer that built
  them.

## 1. Safety net

- Contract tests of both targets ([ADR 1](decisions/0001-contract-tests.md)).
- Found and fixed: a small PM2 log could hang forever. It parses on one worker, which the page's
  warm-up ended when it started the full pool.
- Found and fixed: "Exact paths" collapsed ids on the desktop. The page said `exact`, the desktop
  only knew `raw`.
- Found: the unmatched count differs between the targets
  ([ADR 2](decisions/0002-unmatched-lines-of-unknown-files.md)).
