# Progress

Newest first. Every entry is one or more commits, checked with `pnpm lint`, `pnpm build`, the crate
tests and `pnpm test:contract`, and names what was found on the way.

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
