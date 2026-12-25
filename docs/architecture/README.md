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
| Unpacks | `wasm/{zip,rar,archive}-core` in workers | the same crates natively, plus zlib-rs-free own inflate |
| Parses | `wasm/{pm2,mongo,nginx}-core` in workers | the same crates natively, in threads |
| Merges | the PM2 parts in TypeScript, the others in Rust | all in Rust |
| Sends reports | `postMessage` | JSON over a loopback HTTP server |

Nothing leaves the computer, except the addresses that the Nginx dashboard looks up when the user
opens its Clients view. There is no server, account or permission model.

## Crates

```
desktop (app)
 ├── pm2-core ── simd-core, pool-core (native)
 ├── mongo-core ── simd-core, json-core, pool-core (native)
 ├── nginx-core ── pm2-core, simd-core, json-core, js-core (wasm), pool-core (native)
 ├── archive-core ── inflate-core
 ├── rar-core, zip-core ── inflate-core, js-core (wasm)
 └── xlsx-core ── (own deflate)
```

- `simd-core` scans bytes, `json-core` reads and writes JSON, `js-core` is the bridge to
  JavaScript, `pool-core` runs threads natively. None knows about logs.
- `pm2-core`, `mongo-core`, `nginx-core` each own one log format: parsing, storage, filtering.
- `inflate-core`, `archive-core`, `zip-core`, `rar-core`, `xlsx-core` own file formats.
- There are no crates from outside, except the vendored `wasm/vendor/unrar-rs`.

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
