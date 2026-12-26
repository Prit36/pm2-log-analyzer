# Architecture

What the parts are, who owns what, and which way they may depend on each other. Read this before
you change more than one file. The other files here:

- [tasks.md](tasks.md): what is left to improve, and what waits for a decision
- [progress.md](progress.md): what was done, and how it was checked
- [decisions/](decisions): why things are the way they are

## The product

One analyzer for PM2, MongoDB and Nginx logs, with one user interface and two engines:

| | Browser | Windows desktop |
|---|---|---|
| Interface | `src/` (SolidJS) | the same `src/`, in WebView2 |
| Reads files | `File` streams, or whole in workers | `desktop/src` reads or maps them |
| Unpacks | `wasm/{zip,rar}-core` in workers | `archive-core`, `inflate-core` and `unrar-rs`, which those two wrap |
| Parses | `wasm/{pm2,mongo,nginx}-core` in workers | the same crates natively, in threads |
| Reports | the same crates, from the answers of all workers | the same crates, from all threads |
| Sends reports | `postMessage` | the same bytes over a loopback HTTP server |

Nothing leaves the computer, except the addresses that the Nginx dashboard looks up when the user
opens its Clients view. There is no server, account or permission model.

[ADR 9](decisions/0009-desktop-builds.md) covers the local and portable Windows builds.
[ADR 8](decisions/0008-latency.md) describes which latency calculations the parsers share.

## The page

An import goes down this path, and the report comes back up:

```text
components   what the user sees and clicks
session      importFiles, cancelImport, applyFilters: what the user can do
engine       LogEngine, the contract of both engines
  browser      FileImport: finds the logs, decodes and parses them in workers
  desktop      calls desktop/src/commands.rs
store        what the page shows; components read it
```

[ADR 6](decisions/0006-layers.md) has all folders of `src` and what each may import.
`pnpm check:architecture` holds the code to it.

| To change | Start at |
|---|---|
| What a line means | `parse.rs` of the kind's core |
| A number in a report | `report.rs` in `pm2-core`, `reagg.rs` in `mongo-core`, `aggregate.rs` in `nginx-core`; then `types.ts` in `src/{pm2,mongo,nginx}` |
| A view of a dashboard | `views.ts` in `src/components/{mongo,nginx}` |
| What a kind of log is called, or its place in the app | `dashboard.ts` in `src/components/{pm2,mongo,nginx}` |
| Which file is which kind of log | `src/logs/kind.ts` and `desktop/src/kind.rs`, with `tests/unit/logKinds.json` |
| An archive format | `wasm/archive-core`, then `src/logs/archives.ts` and `desktop/src/archive.rs`, with `tests/unit/fileRules.json` |
| What the engines can do | `src/engine/engine.ts`, then both engines |

## Crates

Each may use those below it, which `pnpm check:architecture` checks as well.

| Crates | What they own |
|---|---|
| `desktop` (`app`) | the window, files, and what is loaded; one module for each kind of log, and `import` |
| `pm2-core`, `mongo-core`, `nginx-core` | one kind of log each: parsing, storage, filters, reports |
| `request-core` | what the kinds share: which endpoint a path belongs to, and how durations count |
| `zip-core`, `rar-core`, `xlsx-core` | the archive decoders and the Excel writer as the browser's workers call them |
| `vendor/unrar-rs` | RAR, for both targets |
| `archive-core` | 7z, XZ, Bzip2, LZMA, PPMd and TAR |
| `inflate-core` | Deflate and GZIP |
| `json-core`, `wire-core` | JSON, and the values that one worker sends another |
| `simd-core`, `js-core`, `pool-core` | byte search and checksums, calls from and to JavaScript, threads (on Wasm the same calls run one after the other) |

The last four rows know nothing about logs.

There are no crates from outside, except the vendored `unrar-rs`.

## Who owns which state

| State | Owner | Kept in |
|---|---|---|
| Lines of the loaded logs | the parser workers, or `AppState` on the desktop | memory |
| Which files are loaded, to tell copies apart | `BrowserEngine`, or `AppState` on the desktop | memory |
| Report, files, view and drawer of a dashboard | `src/store/{pm2,mongo,nginx}Store.ts` | memory |
| Filters of a dashboard | the same stores | `localStorage`: `{pm2,mongo,nginx}-analyzer-filters` |
| Open dashboard, progress, message, paste box | `src/store/appStore.ts` | `app-analyzer-mode` has the dashboard |
| Theme, and how numbers and dates look | `src/preferences/preferences.ts` | `log-analyzer-preferences` |
| Locations of addresses | `src/nginx/ipLookup.ts` | memory |

[ADR 7](decisions/0007-state-and-stale-answers.md) says who may change them.

## Contracts that must not change by accident

- The reports of both targets: `pnpm test:contract` compares them with recorded ones, and with
  each other. See [ADR 2](decisions/0002-unmatched-lines-of-unknown-files.md) for input selection and recovery.
- The `localStorage` keys above, with the shape `{ state, version: 0 }`. `pm2-analyzer-filters` can
  still hold the theme of an older version.
- The desktop's page origin `http://tauri.localhost` and profile `com.pm2loganalyzer.desktop`: a
  change would lose the settings of everyone who updates.

`scripts/bench` reads `window.__BENCH__` and calls `window.__nativeUpload`, both in
`src/session/bench.ts`. No one else does, so they can change together.
