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
| Merges | the PM2 parts in TypeScript, the others in Rust | all in Rust |
| Sends reports | `postMessage` | JSON over a loopback HTTP server |

Nothing leaves the computer, except the addresses that the Nginx dashboard looks up when the user
opens its Clients view. There is no server, account or permission model.

## Crates

Each may use those below it.

| Crates | What they own |
|---|---|
| `desktop` (`app`) | the window, files, and what is loaded; one module for each kind of log, and `import` |
| `pm2-core`, `mongo-core`, `nginx-core` | one kind of log each: parsing, storage, filters, reports |
| `request-core` | what the kinds share: which endpoint a path belongs to, and how durations count |
| `zip-core`, `rar-core`, `xlsx-core` | the archive decoders and the Excel writer as the browser's workers call them |
| `vendor/unrar-rs` | RAR, for both targets |
| `archive-core` | 7z, XZ, Bzip2, LZMA, PPMd and TAR |
| `inflate-core` | Deflate and GZIP |
| `json-core`, `wire-core`, `js-core`, `simd-core`, `pool-core` | JSON, values that one worker sends another, calls from and to JavaScript, byte search and checksums, threads (on Wasm the same calls run one after the other). None knows about logs |

There are no crates from outside, except the vendored `unrar-rs`.

## Who owns which state

| State | Owner | Kept in |
|---|---|---|
| Lines of the loaded logs | the parser workers, or `AppState` on the desktop | memory |
| Report, progress and view of a dashboard | `src/store/{analysis,mongo,nginx}Store.ts` | memory |
| Filters of a dashboard | the same stores | `localStorage`: `{pm2,mongo,nginx}-analyzer-filters` |
| Theme | `analysisStore` | `pm2-analyzer-filters`, which `index.html` reads before the app starts |
| Shown dashboard, paste box | `appModeStore` | `app-analyzer-mode` |
| Preferences | `preferencesStore` | `log-analyzer-preferences` |
| Locations of addresses | `src/nginx/ipLookup.ts` | memory |

## Contracts that must not change by accident

- The reports of both targets: `pnpm test:contract` compares them with recorded ones, and with
  each other.
- The `localStorage` keys above, with the shape `{ state, version: 0 }`.
- The desktop's page origin `http://tauri.localhost` and profile `com.pm2loganalyzer.desktop`: a
  change would lose the settings of everyone who updates.
- The benchmark hooks: `__PM2_BENCH__`, `__MONGO_BENCH__`, `__NGINX_BENCH__`, `__ZIP_BENCH__`,
  `__nativeUpload`, `pm2-native-bench` and the `[native] ui ready` line.
