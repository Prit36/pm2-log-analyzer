# PM2, MongoDB & Nginx Log Analyzer

High-performance, client-side ops console and native desktop application for massive PM2 HTTP logs, cron jobs, MongoDB query logs, and Nginx access logs. Ingest raw log files, gzip logs, ZIP, RAR, 7z, TAR, and compressed TAR archives, or entire directories—get real-time KPI metrics, filterable API and query tables, percentile charts, execution diagnostics, and formatted Excel workbooks.

Runs 100% locally with zero backend dependencies. Logs never leave your machine.

---

## Dual Targets

The analyzer supports two first-class runtime targets sharing a unified SolidJS 2 UI:

1. **Browser Web Application (WebAssembly + Web Workers)**:
   - Zero-install, client-side Single Page Application (SPA).
   - Rust engines compiled to WebAssembly with SIMD128, relaxed-simd, and Binaryen `wasm-opt -O3`.
   - Multi-threaded Web Worker architecture with zero-copy transferable `ArrayBuffer` pipelines.
   - Cross-Origin Isolation (COOP/COEP) enabled.
2. **Native Desktop Application (Windows, Rust + WebView2)**:
   - One executable: a Win32 window (`desktop/src/shell.rs`) that shows the UI in the system WebView2 runtime and runs the native Rust cores. No app framework.
   - Multi-threading (`wasm/pool-core`) over line-aligned ranges of a raw log (up to 16 CPU shards). Each range is read through its own file handle, 256 KB at a time (`log_bytes.rs`); archives are memory-mapped.
   - High-throughput entry decompression: large GZIP members and ZIP entries inflate on all cores (`par_inflate.rs`, rapidgzip-style block search with 32 KiB window markers, CRC-32 verified) and are parsed on the same threads as they decode (`import/chunks.rs`), so a decoded log is never whole in memory; smaller ones are decoded on one thread each.
   - Ephemeral loopback HTTP payload server (`PayloadServer` on `127.0.0.1` at 300+ MB/s) to eliminate IPC serialization bottlenecks.
   - Detached-thread unmapping to avoid Windows `UnmapViewOfFile` stalls.
   - In-house memory allocator (`allocator.rs`): small blocks from lists per thread, large ones reused and grown in place, returned to Windows after each import.
3. **Warm-up in both**: while the start page is idle, the app parses a small made-up log (`src/workers/sampleLogs.ts`) and builds each dashboard once out of sight (`src/components/ui/warmUpView.tsx`), so the first import already runs on optimized code. An import that arrives meanwhile stops it.

---

## Features

### Ingestion & Archive Pipeline
- **Flexible Sources**: Single log files (`.log`, `.txt`), compressed logs (`.gz`), ZIP, RAR4/RAR5, 7z, TAR, TAR.GZ/TGZ, TAR.BZ2/TBZ/TBZ2, TAR.XZ/TXZ archives, nested folders/directories, and pasted text.
- **Smart Auto-Classification**: Automatically detects PM2, MongoDB, and Nginx entries, skips irrelevant assets/system files, and dispatches them to their respective engines. Nginx structure is recognized before generic HTTP-method matching, including ambiguously named raw files.
- **Batch Multi-Archive Import**: Parallel decompression (up to eight browser decoder workers) and direct shard partitioning for multi-archive or multi-file drops, and for a single ZIP that bundles other archives (`.zip`, `.gz`, 7z, RAR, TAR). Byte-identical logs (the same log in two archives, or a `.gz` next to its unpacked copy) are skipped before decompression using the CRC-32 and size stored in ZIP central directories, GZIP trailers and RAR/7z headers; the first copy in upload order is kept. In the browser, a plain file or TAR entry, which stores no CRC-32, is checksummed only when its size matches another log, and logs that merely have the same size are all imported. Nested ZIPs stay in memory and their entries are sliced straight to decoders. In the browser, every single archive upload (ZIP, Gzip, RAR, 7z or TAR) takes this pipeline too. ZIP and Gzip entries inflate through fixed 2 MiB input / 8 MiB output windows (the main thread feeds each decoder its compressed bytes in pieces, and shard workers hand spent window buffers back for reuse), and PM2 and MongoDB logs are parsed while they decode: PM2 chunks go to shard workers as they arrive (one engine per shard holds many files, each with its own line carry, and cron events stay in upload order), a PM2 log of 32 MiB or more is spread chunk by chunk over every shard, and each MongoDB log keeps the shard plan it would get as a whole buffer, so a shard starts as soon as its bytes and lookahead have arrived. Nginx logs stream too: the Nginx coordinator cuts each chunk at its last newline and hands the complete lines to its four shard workers in turn, so every Nginx log of an import is parsed in parallel while it decodes. RAR and compressed TAR entries are classified from their first 8 MiB window and then streamed the same way as they decode; nested archives still come back whole, and each goes to a decoder as soon as it arrives instead of after the outer archive finishes. A nested `.gz` is skipped before inflating when its trailer matches a log already seen. Because decoded logs are not kept, appending to such an import decodes the earlier uploads again with the new files (Nginx-only appends do not); the result matches dropping all the files together. Native batch imports stream deflated ZIP entries of 32 MiB or more through the bounded chunk pipeline instead of inflating whole entries, and so do GZIP members of 32 MiB or more nested in an archive (a multi-member or damaged stream falls back to a whole-buffer decode); a non-solid RAR visits its nested archives first, so their decoders run while the rest of the archive decodes.
- **Browser Archive Decoders**: Rust Wasm replaces `libarchive-wasm` and `node-unrar-js`, with no npm decoder fallback. ZIP/Gzip workers are prewarmed, and so is one general archive worker. A deflated PM2 or Nginx log of 4 MB or more (ZIP entry or `.gz`) is decoded by up to eight workers at once: each finds a block start in its 512 KB chunks and leaves markers where it needs the 32 KiB before them, which the previous chunk then supplies (`wasm/inflate-core`, shared with the desktop app). MongoDB logs are split the same way when an import holds nothing else; next to other logs every entry keeps one decoder, because the import waits for the MongoDB parsers, which need the processor time. Plain TAR validates metadata in Rust and reads entry Blob slices directly. Gzip streams into final transferable buffers; Bzip2 and independent XZ blocks use up to four workers. Independent 7z LZMA2 reset ranges decode in parallel; other layouts use the Rust sequential decoder.
- **Browser RAR**: A separate Rust Wasm asset loads once the page is idle, and its worker decodes a small generated archive, so the first RAR already runs optimized code. The decoder reads headers through a 256 KiB buffer and RAR5 members through a 4 MiB stage, and streams decoded logs to the parsers in 8 MiB chunks, preserving solid archive dictionaries. The members of a non-solid archive are split over up to four decoder workers (largest-first grouping by packed size, nested archives first in each group); a solid archive decodes in one worker. When a decoder worker is left over and the archive holds no nested archives, a RAR5 member of 32 MiB or more in a non-solid archive gets one helper worker (`src/workers/rarSegments.ts`): RAR5 blocks start at byte boundaries and every block with Huffman tables can be read on its own, so the archive worker cuts the packed data at block headers into 256 KB segments, the helper turns them into compact operation tapes, and the archive worker applies the tapes in order to the dictionary and checks the member's CRC-32 or BLAKE2sp. A segment the helper has not taken yet, or one with a block over 128 KiB, is decoded in the archive worker itself, so nothing waits for the helper to start. The vendored `unrar-rs` is a reduced copy shared with the desktop app: it only opens, lists and streams single-volume archives; [patch provenance](wasm/vendor/unrar-rs/PATCH.md) records what was removed and changed.
- **Native Archive Decoders**: Native builds require Rust 1.93 or newer. Native imports cut a decoding log into small parts of whole lines, which the other threads parse at once while they are still in the CPU cache (`import/stream.rs`, `import/chunks.rs`). RAR5 members decode on all threads: each block becomes a tape of copy operations, and one thread applies the tapes to the dictionary, whose memory the parsers read directly. Bzip2, XZ, and supported 7z layouts use bounded decoder parallelism.
- **Archive Limits & Licenses**: Nested archives are materialized for recursive extraction (native GZIP members of 32 MiB or more stream instead). Encrypted and split-volume archives are unsupported; files that cannot be read are named in a message while the rest is imported; browser emitted entries are limited to 2 GiB. 7z entries and XZ files packed with filters for executables are not opened. The licenses of the RAR decoder, the icon shapes and the flag pictures ship in `public/licenses.txt` and `desktop/UNRAR-LICENSE.txt`.
- **Archive Performance**: See the [browser optimization measurements](docs/browser-archive-optimization.md), [subsequent Rust RAR migration](docs/browser-rar-rust-migration.md), and [earlier browser/desktop comparisons](docs/archive-performance.md). Reports include raw results, memory measurements, corpus limits, and reproduction commands.
- **Session Control**: Append additional logs to an active session or replace existing analysis.
- **Privacy First**: All parsing and aggregation executes locally. No log data or telemetry is ever transmitted over the network.
- **Excel Export**: Generate a workbook (`.xlsx`) for the PM2, MongoDB or Nginx report, or for one PM2 endpoint. It opens on a one-page overview (key figures with trends, native charts, ranked lists that link to their rows), followed by a filterable table per sheet: endpoints, errors, queries, missing indexes, clients, days, hours, day × hour, latency ranges and more.

### PM2 HTTP & Cron Analysis
- **Noise Filtering**: Automatically drops `OPTIONS` preflight requests (typically ~25.9% of corpus) and Socket.IO/websocket tracking frames (~10.8%) at parse time.
- **KPI Summary**: Total requests, matched HTTP lines, unmatched lines, error rate, p95 duration, slow call count, unique endpoints, and active cron jobs.
- **Dynamic Filtering**: Filter by HTTP method (`GET`, `POST`, `PUT`, `DELETE`, etc.), HTTP status family (`2xx`, `3xx`, `4xx`, `5xx`), minimum duration threshold, path search (substring/regex), and time ranges.
- **Path Normalization**: Three modes—`exact` (verbatim URL), `strip query` (removes query strings), or `collapse IDs` (replaces each path segment that holds a value, anywhere in the path, with `:id`: numbers, dates, codes such as `P202697642`, hashes, UUIDs, ObjectIds, random tokens and e-mail addresses, so `/api/download/123/file` and `/api/download/456/file` are one endpoint).
- **Virtualized API Table**: Sort by hits, avg duration, p50, p90, p95, p99, error count, and error rate. One-click copy for endpoint paths and status code breakdowns.
- **Latency Distribution Chart**: Logarithmic histogram powered by `RelHist` sketches with interactive bucket inspection and wide/side-by-side layout toggles.
- **Cron Job Monitor**: Tracks schedules, execution counts, completions, failures, run durations, and copy-as-TSV export.

### Nginx Access Analysis
- **Combined Access Logs**: Supports the standard Nginx combined layout and optional `rt=$request_time urt=$upstream_response_time` suffixes. Custom layouts and error logs are not supported.
- **Six Views**: Endpoints, Errors (each status per endpoint, with its share of that endpoint's requests), Traffic (5-minute, hourly and daily), Clients (addresses, countries and networks side by side), Referrers (pages and sites), and User agents (browsers, systems and types). All HTTP methods, including `OPTIONS`, are counted.
- **Detail Drawer**: Any row opens its own timeline, status codes, latency, endpoints, clients, referrers, user agents and single requests; rows inside the drawer open further, and one button filters the whole dashboard to what is open.
- **Timing Accuracy**: Seconds become milliseconds. Missing or invalid timings remain unavailable; valid zero timings count in averages and percentiles. Upstream values sum recorded numeric attempts. Measurement coverage is shown alongside latency.
- **Filtering**: Path search, method, status family or code, endpoint, client, referrer or user agent, logged date, normalization, timing metric, minimum duration, sort order, and Top N. Days and hours use log-local time rather than the computer timezone.
- **Bounded Reports**: Endpoint results respect Top N; client/referrer/user-agent tables show the exact top 100 with distinct totals. Excel exports the current report with filter metadata and unavailable timings as blank cells.
- **Shared Rust Core**: Compact retained rows, interned strings, sparse quantile buckets, and binary partial merging. Browser parsing uses up to four persistent shard workers that stream their part of a file (`src/utils/readRange.ts`) into Wasm; native parsing uses one shard per thread. Append parses incoming sources only and commits after successful aggregation.
- See [Nginx formats, architecture, and benchmarks](docs/nginx-analysis.md) for examples and reproduction commands.

### MongoDB Slow Query & Performance Diagnostics
- **Structured JSON Ingestion**: Supports MongoDB 4.4, 5.0, 6.0, and 7.0+ structured JSON logs (`mongod.log`).
- **Slow Query Detection**: Ingests operations flagged with `"msg":"Slow query"` and duration metrics.
- **Query Shapes**: Groups queries of one collection and operation by what they ask for, without the values, whichever plan served them.
- **7 Dedicated Views**:
  1. **Queries**: Every shape with runs, total time, p50/p95/max, documents read per result, and tags for what is wrong with it.
  2. **Slowest runs**: Single operations by duration, documents read, planning time or time of day.
  3. **Indexes**: Indexes that would serve queries now scanning, sorting in memory or reading far more than they return, and the indexes in use.
  4. **Collections**: Slow query time, unindexed share and storage read per collection.
  5. **Users**: First and last activity, slow queries, changes, denied commands and logins per user. Opening a user shows the collections they touched, the commands they were refused, the indexes and collections they changed, the tools and addresses they connected with, and an activity log of every step in time order.
  6. **Clients**: Addresses and drivers, with connections and logins.
  7. **Server events**: Warnings, errors and notable server messages, grouped and counted over time.
- **Issue Filters**: Collection scan, regex, wide scan, slow planning, memory sort, disk spill, replanned and failed queries.
- **Detail Drawer**: A row's timeline, duration distribution, plans, clients, slowest runs and the original log line.

---

## Tech Stack

| Layer | Technology | Details |
|---|---|---|
| **UI** | SolidJS 2, Tailwind CSS 4, small vanilla stores, hand-written SVG charts | Fine-grained signals (no virtual DOM), dark/light theme, virtualized data tables, worker bundles loaded as separate files; first load runs only the shell (each mode's dashboard, the upload pipeline and exports are lazy chunks, and parser workers start at idle, never at launch in the desktop app); self-hosted IBM Plex fonts; visited modes stay mounted, so switching back is instant |
| **App Shell** | TypeScript 7 (strict), Vite 8 | Fast build, scoped Tailwind styles, zero network dependencies |
| **Desktop Shell** | Rust, WebView2 | Win32 window and WebView2 calls without wrapper crates (`desktop/src/win32.rs`), embedded compressed frontend, native file dialogs and drops, background progress streaming, loopback payload server |
| **Tooling** | oxlint, oxfmt | High-speed linting, formatting, and browser benchmarks over the DevTools protocol (`scripts/bench/browser.mjs`) |
| **PM2 Engine** | Rust → Wasm / Native (`wasm/pm2-core`) | 16-byte `PackedEntry` columnar vectors, SIMD line templates (`wasm/simd-core`), cache-line endpoint accumulators whose inline histogram buckets grow into a dense `RelHist` when needed |
| **MongoDB Engine** | Rust → Wasm / Native (`wasm/mongo-core`) | SIMD JSON scanner that skips 64 bytes at a time, one forward walk per command, cascading forward metric cursors, string intern arenas, query shape normalizer |
| **Nginx Engine** | Rust → Wasm / Native (`wasm/nginx-core`) | SIMD index of every quote and newline that leads straight to a line's fields, interned fields, 16-byte retained rows, sparse quantile buckets, binary shard reports |
| **ZIP Engine** | Rust → Wasm (`wasm/zip-core`) / Native (`desktop/src/zip.rs`) | In-house deflate decoder (`wasm/inflate-core`): streaming windows, whole entries, and one log on several threads or workers |
| **TAR / 7z / Bzip2 / XZ** | Rust → Wasm / Native (`wasm/archive-core`) | In-house decoders for LZMA, LZMA2, PPMd and bzip2; bounded streaming and block parallelism |
| **Browser RAR** | Rust → Wasm (`wasm/rar-core`) | Reduced `unrar-rs` 0.11.0; separate Wasm asset loaded at idle, staged block reader, one helper worker, started at idle, decodes the blocks of a large RAR5 member |
| **Excel Export** | Rust → Wasm (`wasm/xlsx-core`) | In-house XLSX writer (`src/export/xlsx.ts`): sorted rows stream in 4,096-row batches to a short-lived worker, which writes sheet XML into a 256 KiB window and deflates it with a built-in encoder that takes match positions from the sheet layout |

### Dependencies

The Rust code uses no outside crates, except the reduced copy of `unrar-rs` in `wasm/vendor`. The app loads two npm packages at run time, `solid-js` and `@solidjs/web`. All others only build or check it: Vite and its Solid plugin, Tailwind CSS, TypeScript, oxlint and oxfmt.

December 23, 2026, against `a0835e8`. Browser: medians of five fresh headless Chromium runs per build, alternating on one machine, from choosing the file to the key figures; memory is the peak working set of all browser processes.

| Metric | Before | After |
|---|---|---|
| Outside crates in the desktop app | 82 | **0** |
| `app.exe` | 6.03 MB | **4.62 MB** |
| Web build | 5.79 MB in 133 files | **3.08 MB** in 59 files |
| `api-out.log.2.gz` (42 MB) | 322 ms, 450 MB | **299 ms**, 436 MB |
| `19-10-nginx.rar` (13 MB) | 449 ms, 576 MB | **421 ms**, 572 MB |
| `mongodb-sample.zip` (29 MB) | 396 ms, 391 MB | **361 ms**, 384 MB |
| `methaq-api&mongodb-07-09.zip` (81 MB) | 541 ms, 615 MB | **493 ms**, 604 MB |

---

## Benchmarks & Performance

Measured on the reference test system:
- **CPU**: Intel Core i5-12400F (6 cores / 12 threads)
- **RAM**: 16 GB DDR4
- **OS**: Windows 11 Pro (build 26200)
- **Runner**: Headless Chromium (Browser Wasm) & WebView2 CDP (Native Desktop)

December 23, 2026, against `e7c26cf`, the two builds alternating on this machine. Browser: medians of nine fresh headless Chromium runs, from choosing the file to the key figures. Native: parse and report without the window, medians of three processes with seven runs each. Reports are identical, apart from the order of endpoints that tie.

| Import | Browser before | Browser after | Native before | Native after |
|---|---|---|---|---|
| `api-out.log.1` (raw PM2) | 192 ms | **146 ms** | 33.5 ms | **30.1 ms** |
| `mongod.log.1` (raw MongoDB) | 279 ms | **229 ms** | 57.1 ms | **45.9 ms** |
| `21-09-api.zip` | 268 ms | **227 ms** | 73.5 ms | **59.6 ms** |
| `mongodb-sample.zip` | 333 ms | **266 ms** | 90.3 ms | **73.5 ms** |
| `methaq-api&mongodb-07-09.zip` | 444 ms | **379 ms** | 169.8 ms | **140.1 ms** |
| `monday-14-09.zip` | 477 ms | **410 ms** | 174.7 ms | **142.6 ms** |
| `api-out.log.2.gz` | 273 ms | **233 ms** | 77.1 ms | **62.6 ms** |
| `today-log-17-11.rar` | 311 ms | **238 ms** | 112.4 ms | **55.9 ms** |
| `19-10-nginx.rar` | 378 ms | **310 ms** | 164.2 ms | **86.6 ms** |
| `7-TO-11-DEC.rar` | 996 ms | **922 ms** | 537.8 ms | **415.1 ms** |
| 9 files at once | 1,008 ms | **905 ms** | 497.9 ms | **420.4 ms** |

This costs memory: the idle page takes about 80 MB more after its warm-up, a browser import up to 90 MB more (`mongodb-sample.zip`, now split over all decoders, 210 MB), and a native import up to 71 MB more.

The other native numbers below were measured before December 12, 2026, when the desktop window ran on Tauri; the parser is the same. Replacing Tauri with direct WebView2 left ingest times unchanged or slightly lower (medians of 15 runs):

| Desktop window | Tauri 2.11 | Direct WebView2 |
|---|---|---|
| Rust crates (Windows build) | 313 | **125** |
| Clean release build | 130 s | **50 s** |
| Executable | 14.7 MB | **10.7 MB** |
| Launch → first paint | 522 ms | **497 ms** |
| UI ready, `methaq-api&mongodb-07-09.zip` | 367 ms | **356 ms** |
| UI ready, `7-TO-11-DEC.rar` | 1,156 ms | **1,116 ms** |
| UI ready, `19-10-nginx.rar` | 289 ms | **284 ms** |

Sharing the reduced RAR decoder with the browser instead of using the published crate left ingest times unchanged (medians of 20 runs):

| Desktop build | Published `unrar-rs` | Reduced copy |
|---|---|---|
| Rust crates (Windows build) | 125 | **84** |
| Clean release build | 59 s | **40 s** |
| Executable | 10.8 MB | **5.7 MB** |
| UI ready, `7-TO-11-DEC.rar` | 1,094 ms | 1,091 ms |
| UI ready, `19-10-nginx.rar` | 276 ms | 280 ms |

### 1. PM2 Large-Scale Ingestion (5.22 GiB Stress Corpus)
Corpus: `test_data/api-out-5gb.log` (5,350 MiB, ~53.4M lines: 20.3M matched HTTP, 33.1M unmatched lines, 5,416 endpoints, 9 cron jobs).

| Metric | Browser Wasm (4 workers) | Native Desktop |
|---|---|---|
| **Parse Wall** | **4.23 s** | **~1.05 – 1.40 s** |
| **Upload → KPI Ready** | **4.25 s** | **1.52 s** |
| **Throughput** | **1,265.5 MB/s** | **3,400 – 3,600+ MB/s** |
| **Peak Working Set / RSS** | **~1.62 GiB** | **~1.8 – 2.4 GiB** |
| **Filter Reaggregation (Avg)** | **~96.5 ms** | **~18 – 35 ms** |
| **Committed Ingest Memory** | Bounded (4 × 32 MiB) | Zero-copy `mmap` |

*Historical context: Before workers and streaming (`ef58f1f`), ~50 MB files crashed the browser tab. On the earlier 535 MiB corpus, parse dropped from 12.2 s (JS baseline) → 0.98 s (Wasm) → 196 ms (Native).*

### 2. MongoDB Log Analysis (336 MiB `mongod.log`)
Corpus: `mongodb_logs_sample/methaq-mongod.log` (335.9 MiB, 56,872 slow queries, 9,656 `COLLSCAN`s, 395 query patterns, 51 collections).

| Metric | Browser Wasm (2 workers) | Native Desktop |
|---|---|---|
| **Parse Wall** | **348 ms** | **65 ms** (down to 57 ms) |
| **Upload → UI Ready** | **368 ms** | **147 ms** (down to 104 ms) |
| **Throughput** | **964.8 MB/s** | **5,168+ MB/s** (native wall) |
| **Peak Working Set / RSS** | **~337 MB** (post-parse reclaimed) | **~815 MB** |
| **Filter Reaggregation (Avg)** | **21.8 ms** | **17.3 ms** (down to 14 ms) |

### 3. ZIP Archive Ingestion (81.2 MiB Archive → 727 MiB Decompressed)
Corpus: `methaq-api&mongodb-07-09.zip` (contains mixed PM2 HTTP logs and MongoDB JSON logs).

| Metric | Browser Wasm | Native Desktop |
|---|---|---|
| **Extraction Wall** | **~0.44 s** (`sirocco` streaming inflate, parsed while decoding) | **~65 – 115 ms** per entry (parallel inflate; `libdeflater` took ~170 – 200 ms) |
| **Upload → UI Ready** | **585 ms** (1,001 ms on `6b5e5b3`) | **~447 – 610 ms** |
| **Archive Throughput** | **~1,650 MB/s** (uncompressed) | **>1,600 MB/s** (uncompressed) |
| **Peak Working Set / RSS** | **1,106 MB** (1,729 MB on `6b5e5b3`) | **~520 – 840 MB** |

Browser values (December 7, 2026): medians of five fresh headless Chromium runs alternating with `6b5e5b3`; UI ready is measured in the page from the file input's change event to the second animation frame after the KPI row appears, and RSS is the Chromium process tree sampled every ~100 ms. The same method on `21-09-api.zip` (40 MiB ZIP, 261 MiB PM2 log) gives 460 ms / 469 MB versus 869 ms / 901 MB. Reports, including filtered reaggregations, have the same values as `6b5e5b3`; API rows tied on the sort column can list in a different order, because large PM2 logs are now spread over the shards chunk by chunk. The shards' endpoint partials are merged into API columns in Rust (`merge_pm2_columns` in `wasm/pm2-core`), with quantile buckets mapped to values by the same `bucketValue` as before.

### 4. Multi-Archive Batch Import (9 Files / 247.6 MiB Compressed)
Corpus: 9 mixed archives and compressed files (`.zip`, `.gz`) yielding 3.72M PM2 requests and 81.8K Mongo slow queries.

| Metric | Browser Wasm | Native Desktop |
|---|---|---|
| **Upload → UI Ready** | **1,407 ms** (1,892 ms on `572633d`; 2,231 ms on `1d1419e`; 3,078 ms before) | **852 ms** (was 1,022 ms) |
| **Native Wall** | — | **612 ms** (was 769 ms) |
| **Peak Working Set / RSS** | **1,865 MiB** (2,675 MiB on `572633d`; 2,702 MiB on `1d1419e`; 3,914 MiB before) | **1,199 MiB** (was 2,922 MiB) |

Means of three fresh-process runs on November 17, 2026 (browser current values: November 18, after streamed decode and parse); raw sessions and ranges are in [batch benchmark history](scripts/bench/import_batch_history.json). Browser before/after uses the same CRC-deduplicated corpus: compact endpoint histograms, direct slot encoding, multipart shard transfers, and decoder worker retirement reduce UI-ready latency and sampled process-tree peak RSS. The native "was" values are the same corpus on `0b15e26`, where native parsed `api-out.log.2.gz` and its identical copy in `21-09-api.zip` twice (4.68M requests instead of 3.72M).

Both targets report 3,721,413 PM2 requests and 81,846 Mongo slow queries. The existing Mongo grouping difference remains (615 browser patterns versus 626 native); this optimization preserves those counts. Verification includes exact Wasm endpoint wires across 72 normalization/filter combinations, native decoded/wire parity across 36 combinations, full multipart reports and filtered reaggregations versus the combined-buffer path, and nested ZIP/7z reports versus raw inputs. PM2 histograms keep four buckets inline and promote on the fifth distinct bucket; the wire format and quantile buckets are unchanged.

### 4a. Combined ZIP With Nested Archives (Browser, 283.8 MiB)
Corpus: one ZIP (`test_data/combined/combined-all.zip`, built locally) holding the nine batch files above plus a 166 MiB Nginx access log, a 7z and a TAR.GZ. It yields 3,924,565 PM2 requests, 87,905 Mongo slow queries (638 patterns) and 1,048,576 Nginx requests.

| Input | `1d1419e` UI Ready / Peak RSS | `572633d` UI Ready / Peak RSS | Streamed decode + parse |
|---|---|---|---|
| Combined ZIP | Mongo parse fails ("file could not be read"); extraction alone 3.4 s | 2,400 ms / 3,197 MiB | **1,801 ms / 2,353 MiB** |
| Same 12 files dropped together | 2,961 ms / 4,165 MiB | 2,100 ms / 3,048 MiB | not re-measured (three inputs no longer on disk) |

Means of three fresh Chromium runs on November 18, 2026 (`pnpm bench:batch -- --target browser --expect all <files>`). Before this change, a lone ZIP always took the single-archive path: it expanded nested archives one after another and wrapped every decoded log in a Blob, which exhausted Blob storage on this 2.5 GB corpus. A ZIP whose central directory lists nested archives now uses the batch pipeline. Full PM2, MongoDB and Nginx views match the batch import of the same logs on `1d1419e` (minus the standalone `api-error.log.2.gz`: a top-level `.gz` error log is parsed, while the same file inside a ZIP is skipped by name), the 12-file drop matches `1d1419e` exactly, and the 9-file corpus keeps its 3,721,413 requests, 81,846 slow queries and 615 patterns. Since December 6, 2026, every single ZIP or Gzip upload uses the batch pipeline, nested archives or not.

Streamed decode and parse (November 18, 2026): PM2 and MongoDB results are identical to `572633d` on both corpora, including unmatched lines, cron jobs, p95, COLLSCAN count, collections and patterns. The MongoDB report is ready about 0.3 s earlier, and PM2 shards normalize paths and fold summaries as each file ends, so only the cross-shard reaggregate and result transfer remain after decoding.

### 4b. RAR With Nested GZIP Logs (213.8 MiB RAR → 1.72 GiB PM2)
Corpus: `7-TO-11-DEC.rar`, a non-solid RAR holding two plain PM2 logs (`api-out.log`, `api-out.log.1`), three stored `.gz` logs (`api-out.log.2.gz`–`.4.gz`) and five skipped `api-error` logs. It yields 7,837,216 PM2 requests, 131,554 endpoints and 52 cron jobs.

| Metric | Browser `ce7a7dd` → now | Native `ce7a7dd` → now |
|---|---|---|
| **UI Ready** | **3,780 → 1,536 ms** | **1,397 → 1,157 ms** |
| **Native Command** | — | **1,158 → 922 ms** |
| **Peak Memory** | 917 → 1,165 MB (process tree) | app **1,881 → 1,138 MB**; process tree **2,224 → 1,482 MB** |
| **Memory After Import** | 903 → 932 MB | app 344 → 368 MB |
| **Full-View Reaggregate** | ~160 ms on both | ~355 → ~370 ms |

December 12, 2026, the two builds alternating on one machine. Browser: medians of five fresh headless Chromium runs, UI ready measured in the page (file input change → second animation frame after the KPI row), process-tree RSS sampled every 100 ms; `bench:zip` gives 4.42 → 2.40 s upload→ready and 503 → 1,024 MB/s. Native: means of four `bench:native` runs of the release app.

- **Browser:** each new path reset the core's normalize-mode flags, so every `settle_streams` re-normalized every path seen so far. That was quadratic over the ~220 sub-streams a spread PM2 import settles, and it now runs incrementally (settle CPU on three of these logs: 1,347 → 204 ms). `settle_streams` also folds the default view's endpoints into persistent slots, which the first reaggregate after import starts from (shard finish ~110 → ~10 ms); any filter takes the full path. Nested archives go to their decoders as soon as they arrive. The RAR's members decode in two workers (`api-out.log.1` alone, the rest together), which costs the higher peak: one decoder measured ~2.2 s at ~1.0 GB.
- **Native:** nested `.gz` members of 32 MiB or more stream through the chunk parsers instead of inflating whole, so the three outputs (1.4 GB) are never resident at once, and the RAR visits its nested archives first. Streaming keeps more chunk engines (114 versus 64), hence the slightly higher memory after import and full-view reaggregate.

The browser's Excel export (every API row, the daily, cron and hourly sheets) is identical to `ce7a7dd`, as are its dashboards for four other ZIP and RAR corpora. The native payload matches `ce7a7dd` canonically except for the overall average, which differs in its 15th significant digit because more engines sum it. Rows tied on the sort column can list in a different order from run to run, as they already did natively, because two decoders now feed the shards. Natively, a nested multi-member `.gz` still yields only its first member, as before: it fails the streamed size check and falls back to the whole-buffer decoder.

### 4c. Excel Export (Browser)
The in-house writer (`wasm/xlsx-core` and `src/export/xlsx.ts`) against the ExcelJS 4.4.0 build of `077afc8`:

| Export | Click → File Ready | Added Memory (Process Tree) | Longest Main-Thread Task | File Size |
|---|---|---|---|---|
| **PM2**, 131,554 endpoints (`7-TO-11-DEC.rar`) | **4,424 → 171 ms** | **1,078 → 77 MB** | 2,171 ms → none over 50 ms | 7.0 → 8.0 MB |
| **PM2**, 27,805 endpoints (methaq ZIP) | **1,100 → 78 ms** | **271 → 43 MB** | 483 ms → none over 50 ms | 1.7 → 2.0 MB |
| **Nginx**, 16,136 endpoints (`19-10-nginx.rar`) | **780 → 115 ms** | **214 → 63 MB** | 494 ms → none over 50 ms | 0.75 → 0.71 MB |
| **MongoDB** (methaq ZIP) | **158 → 29 ms** | **33 → 10 MB** | 94 ms → none over 50 ms | 79 → 93 KB |

December 12, 2026: medians of five fresh headless Chromium runs per build on one machine, first export after import, RSS sampled every ~25 ms. `2b5f8f9`, the first in-house version, took 331, 124, 152 and 33 ms when alternated with this one; it used `sirocco` deflate. The desktop app's export of the first corpus went from 325 to 192 ms (medians of nine). Cell values, tables, filters, totals, conditional formatting and chart images match the ExcelJS files.

The redesigned reports (`src/export/`, December 22, 2026) hold more: the endpoint table has 14 columns instead of 9, and charts are native instead of images. Against `68102eb`, medians of three alternating headless Chromium runs, click to file ready:

| Export | Time | File Size |
|---|---|---|
| **PM2**, methaq ZIP, IDs collapsed (842 endpoints) | 48 → 44 ms | 414 → 124 KB |
| **PM2**, methaq ZIP, queries stripped (113,127 endpoints) | 157 → 178 ms | 6.6 → 7.5 MB |
| **PM2**, `7-TO-11-DEC.rar`, queries stripped | 627 → 777 ms | 36 → 43 MB |
| **Nginx**, `19-10-nginx.rar` | 56 → 68 ms | 195 → 220 KB |
| **MongoDB**, methaq ZIP | 28 → 40 ms | 169 → 266 KB |

### 4d. Split Log Decoding and RAR Warm-Up (Browser, December 14, 2026)

| Archive | UI-ready before → after | Peak memory before → after |
|---|---:|---:|
| ZIP, one PM2 log (42 MB) | 422 → 327 ms | 294 → 370 MB |
| GZIP, one PM2 log (44 MB) | 502 → 333 ms | 294 → 379 MB |
| ZIP, PM2 logs (40 MB) | 388 → 297 ms | 270 → 368 MB |
| RAR, PM2 (14 MB) | 645 → 490 ms | 278 → 282 MB |
| RAR, Nginx (13 MB) | 742 → 527 ms | 429 → 433 MB |
| RAR with nested GZIP logs (224 MB) | 1,702 → 1,535 ms | 871 → 825 MB |
| ZIP, PM2 and MongoDB (85 MB) | 515 → 504 ms | 728 → 733 MB |
| ZIP, PM2 and MongoDB (91 MB) | 535 → 531 ms | 730 → 746 MB |
| ZIP, MongoDB (30 MB) | 417 → 414 ms | 595 → 622 MB |

Medians of five fresh headless Chromium runs per build, alternating with `3c8340d` on one machine; memory is the page process's peak working set. The idle page grew from about 178 to 206 MB for the warm RAR decoder.

### 4e. RAR Blocks on a Helper Worker (Browser, December 15, 2026)

| Archive | UI-ready before → after | Peak memory before → after |
|---|---:|---:|
| RAR, PM2 (14 MB) | 457 → 339 ms | 257 → 278 MB |
| RAR, Nginx (13 MB) | 505 → 394 ms | 434 → 450 MB |
| RAR with nested GZIP logs (224 MB) | 1,503 → 1,380 ms | 837 → 815 MB |
| ZIP, one PM2 log (42 MB) | 310 → 307 ms | 375 → 370 MB |
| GZIP, one PM2 log (44 MB) | 323 → 315 ms | 384 → 378 MB |
| ZIP, PM2 and MongoDB (85 MB) | 502 → 498 ms | 734 → 749 MB |
| ZIP, MongoDB (30 MB) | 405 → 407 ms | 618 → 621 MB |

Medians of five (RAR) or three (others) fresh headless Chromium runs per build, alternating with `0aebbd1` on one machine; memory is the page process's peak working set, and every count is unchanged. Each single-log RAR used to decode on one worker while the parsers waited. Now one helper decodes its blocks into tapes and the archive worker applies them (dictionary copies, CRC-32, copying chunks out), which is the slower half, so a second or third helper measured no faster. The serial decoder also switched to the staged block reader (whole-member decode 269 → 225 ms in Node), and the RAR reader buffers 256 KiB instead of 8 MiB (each decoder's Wasm memory 45 → 38 MiB). The helper costs 16–21 MB of peak memory. The nested RAR gets no helper, because its parsers are the limit. The same logs uncompressed take 217 ms (PM2) and 322 ms (Nginx), and the ZIP's log 278 ms, so ZIP and GZIP imports are within about 10% of parsing alone. Damaged, garbled and truncated RARs give the same message and partial counts as before. The desktop app already decodes RAR5 blocks on every core and measured the same within noise (UI ready, medians of nine: 215 → 204, 240 → 242 and 888 → 870 ms).

### 4f. Faster RAR5 Dictionary Copies (December 15, 2026)

The RAR5 apply loop took techniques from [rarchive](https://github.com/gelenmedya/rarchive), which decoded the same archives 1.6–2.4x faster natively but cannot run in the browser: one dispatch per match, previous-lap matches on the fast path, 16-byte over-copies into a ring 64 bytes longer than the dictionary, and output flushed every 256 KiB instead of 4 MiB.

| Archive | Desktop UI ready | Browser upload → ready | Applying tapes (Wasm, Node) |
|---|---:|---:|---:|
| RAR, PM2 (14 MB) | 196 → 156 ms | 406 → 390 ms | 146 → 102 ms |
| RAR, Nginx (13 MB) | 234 → 209 ms | 368 → 354 ms | 146 → 113 ms |
| RAR with nested GZIP logs (224 MB) | 859 → 852 ms | 1,557 → 1,540 ms | 313 → 214 ms |

Desktop: fastest of four imports in each of three launches alternating with `9c1a3ba`, median of the three. Browser: medians of seven fresh headless Chromium runs per build, alternating, including the harness's waits; peak memory unchanged (387 → 383, 484 → 483, 894 → 898 MB). Request counts are unchanged. Natively the decoder alone went 126 → 87, 131 → 83 and 380 → 267 ms. In the browser the import gains less: applying tapes, copying chunks out and parsing set the pace there, and a second helper worker measured no faster (PM2 357 → 363 ms, Nginx 338 → 338 ms, although it took 17 of the PM2 log's 44 segments); the nested archive decodes serially there and did not change. Output was compared with the previous decoder on the three corpora and 34 generated archives (RAR 1.5 to 7, solid, stored, filters, PPMd, BLAKE2sp, dictionaries from 128 KB), in parallel, serial and segment mode; 2,700 damaged archives gave the same messages, and 15,000 damaged tapes only produced errors.

### 4g. RAR Helper Started at Idle (December 15, 2026)

The RAR helper worker used to start with each import and was ready about 60 ms in, after the archive worker had already decoded the first five segments of a log itself. The idle warm-up of the first archive worker now starts the helper too, so a large RAR5 member hands its segments to a ready helper from the start. An archive that needs no helper ends it, and so does the end of the import.

| Archive | Upload → ready (in page) |
|---|---:|
| RAR, PM2 (14 MB) | 339 → 320 ms |
| RAR, Nginx (13 MB) | 408 → 386 ms |
| RAR with nested GZIP logs (224 MB) | 1,396 → 1,389 ms |

Medians of nine fresh headless Chromium runs per build, alternating with `3c8d3b0`, timed from the file input's `change` to the result plus two frames. Counts and error messages are unchanged, including a RAR whose stored CRC-32 is wrong. The idle page uses 2 MB more (284 → 286 MB, medians of seven). The PM2 import's peak memory is unchanged (383 MB). The Nginx import's peak is unchanged in most runs (482 MB), but in 2 to 5 of every nine runs it was 40 MB higher (about 523 MB); the previous build never did in 18 runs. The nested archive gets no helper, so it did not change.

Moving the CRC-32 to the helper was measured and not kept. In that version the helper checksummed each 8 MiB window on its way to the parsers, and Rust skipped it. The archive worker spent the same time applying tapes (217 ms on the Nginx log), and the PM2 log's applying then waited 43 ms for tapes, because the helper was busy checksumming. Times were 328 ms (PM2) and 382 ms (Nginx), against 320 and 386 ms with the idle helper alone.

### 4h. Parsing While Decoding (December 18, 2026)

A large ZIP or GZIP log on the desktop used to be inflated into one buffer and then parsed. Each thread now parses a 40 KB chunk right after decoding it, so the decoded log never exists as a whole. The browser parses MongoDB logs from archives the same way, 8 MiB at a time, instead of collecting ranges of up to 100 MB first.

| Desktop app | Upload → ready | Peak memory |
|---|---:|---:|
| PM2 ZIP | 195 → 170 ms | 619 → 437 MB |
| MongoDB ZIP | 234 → 203 ms | 729 → 444 MB |
| PM2 + MongoDB ZIP | 345 → 304 ms | 1,128 → 563 MB |
| PM2 GZIP | 225 → 206 ms | 658 → 460 MB |
| RAR with nested GZIP logs | 726 → 680 ms | 1,092 → 977 MB |
| Batch of 9 archives | 532 → 503 ms | 860 → 717 MB |

| Browser | Upload → ready | Peak memory |
|---|---:|---:|
| MongoDB ZIP | 375 → 351 ms | 675 → 396 MB |
| PM2 + MongoDB ZIP | 512 → 506 ms | 756 → 558 MB |
| Batch of 9 archives | 847 → 854 ms | 1,335 → 1,063 MB |

Medians of three fresh runs per build, alternating with `3ca51bb` on one machine; memory is private memory, of the whole app on the desktop and of the page process in the browser. Raw logs and RAR files with one log stay within run-to-run noise on both targets. On the desktop, the nested RAR and the batch use more CPU time (3.6 → 5.3 s and 3.1 → 4.5 s), because large nested GZIP logs now decode on all cores too. Full reports match the previous build on 46 browser imports, 13 desktop samples and 85 generated archives (cut, damaged, joined, nested, lines of 5 MB), except which of the Nginx requests tied at the cut-off second the request list keeps.

### 4i. Streamed Reads and Faster Marker Resolving (December 22, 2026)

| Browser, upload → ready | Time before → after | Peak memory before → after |
|---|---:|---:|
| PM2 log (269 MB) | 251 → 201 ms | 303 → 214 MB |
| MongoDB log (459 MB) | 354 → 300 ms | 407 → 306 MB |
| Nginx log (393 MB) | 318 → 271 ms | 347 → 314 MB |
| PM2 log (2.7 GB) | 1,318 → 1,019 ms | 552 → 458 MB |
| MongoDB log (2.3 GB) | 1,234 → 966 ms | 784 → 569 MB |
| ZIP, MongoDB (30 MB) | 385 → 368 ms | 380 → 403 MB |

| Desktop, native import | Cached file | File not in the Windows cache | Peak working set |
|---|---:|---:|---:|
| PM2 log (269 MB) | 38.5 → 36.2 ms | 224 → 106 ms | 312 → 58 MB |
| MongoDB log (459 MB) | 63.3 → 63.1 ms | 375 → 207 ms | 471 → 43 MB |
| Nginx log (393 MB) | 69.9 → 64.6 ms | 379 → 199 ms | 464 → 101 MB |
| PM2 log (2.7 GB) | 327 → 294 ms | 2,036 → 840 ms | 2,898 → 337 MB |
| MongoDB log (2.3 GB) | 286 → 262 ms | 1,535 → 898 ms | 2,247 → 76 MB |
| GZIP, one PM2 log (44 MB) | 90 → 82 ms | | 136 → 136 MB |
| ZIP, one PM2 log (42 MB) | 86 → 78 ms | | 132 → 132 MB |
| ZIP, MongoDB (30 MB) | 104 → 95 ms | | 115 → 116 MB |
| ZIP, PM2 and MongoDB (85 MB) | 195 → 176 ms | | 238 → 238 MB |

Medians of three to nine runs per build, alternating with `847bde1` on one machine; the 2 GB logs are the smaller ones repeated. Browser memory is the page process's peak private memory. Desktop times are the import command without the window. The desktop's private memory did not change: the smaller working set is the mapped log, which Windows could already reclaim. RAR imports, a batch of nine archives and, in the browser, PM2 in ZIP or GZIP stayed within noise.

### 5. Browser Archive Optimization (October 17–18, 2026)

Each archive expands to the same 693.76 MiB of PM2 and MongoDB logs. Values are means of three fresh Chromium processes per format and phase, using production builds and warm OS file caches. UI-ready includes extraction, parsing, KPI DOM updates, and two animation frames.

The [first optimization pass](docs/browser-archive-optimization.md) compares against `c7d4625`:

| Format | UI-ready before → after | Change |
|---|---:|---:|
| 7z | 1,504 → 1,226 ms | -18.5% |
| TAR | 2,024 → 857 ms | -57.6% |
| TAR.GZ | 1,850 → 1,801 ms | -2.7% |
| TAR.BZ2 | 11,879 → 3,511 ms | -70.4% |
| TAR.XZ | 5,237 → 2,240 ms | -57.2% |
| ZIP regression check | 1,156 → 1,083 ms | -6.3% |

Plain TAR whole-import peak working set fell from 2,973 to 2,167 MiB. Gzip extraction-phase peak fell from 1,717 to 1,073 MiB, while whole-import memory was effectively unchanged. These are sampled process-tree peaks; the report includes ranges and sampling limitations.

The [subsequent RAR migration](docs/browser-rar-rust-migration.md) uses a different baseline: the already optimized npm decoder with a 16 MiB cache versus the final Rust decoder. Its timings include the first lazy Wasm load and compilation:

| RAR corpus | UI-ready before → after | Change |
|---|---:|---:|
| Stored | 1,635 → 1,690 ms | +3.4% |
| Compressed, non-solid | 1,757 → 1,671 ms | -4.9% |
| Compressed, solid | 1,760 → 1,653 ms | -6.1% |

RAR whole-import peak memory remained effectively unchanged. The final build's ZIP diagnostic averaged 1,160 ms versus 1,083 ms in the preceding pass (+7.2%); the measurements do not establish zero regression. See both reports for extraction timings, throughput, memory, output hashes, and every raw run. Desktop code was unchanged in these passes.

The separate RAR Wasm asset is 618,489 bytes (203,390 bytes with gzip level 9), and the RAR helper worker instantiates the same compiled module. Since December 14, 2026 it is fetched once the page is idle. The other cores are separate `.wasm` assets too, fetched by the workers that use them.

---

## Architecture & Engineering Highlights

```text
[ Browser / Web Target ]
File Drop / Pick (logs, archives, folders)
  → ZIP / Gzip: prewarmed Rust Wasm worker pool (streaming inflate)
       one large PM2 or Nginx log: split over up to 8 workers (inflate-core)
  → TAR / 7z / Bzip2 / XZ: bounded Rust Wasm archive workers
  → RAR: separate Rust Wasm asset, loaded and warmed up at idle
       large RAR5 member: cut at block headers, a helper worker decodes segments
       into tapes, the archive worker applies them in order
  → Decoded logs streamed in 8 MiB transferable chunks to parser workers while decoding
  → Nginx: 4 shard workers fed whole lines round-robin from each stream
  → PM2: 4 Persistent Shard Workers
       512 KB reusable Wasm ingest window (ingest_ptr + feed), file chunks freed after use
       16-byte PackedEntry struct vectors
       SIMD newline scan & first-byte dispatch to 16-byte line templates
       Early shards run ENSURE_MODE(collapseIds) while siblings feed
  → Mongo: Sharded Wasm Workers
       decoded chunks cut at newlines and parsed as they arrive, 32 MB per shard
       Cascading forward JSON metric cursors
       Compact binary wire format (encode_shard + merge_shard_bytes)
       Immediate post-parse worker termination (reclaims 50% RSS)
  → RelHist logarithmic histogram sketch merge
  → vanilla store → per-key Solid signals → SolidJS UI (virtualized tables)

[ Native Desktop Target (WebView2) ]
File Drop / Pick / Directory Picker
  → Command on its own thread (shell.rs dispatch)
  → Raw logs read in line-aligned ranges across the thread pool (log_bytes.rs)
  → Zero-copy slice parsing (feed_slice) with LINE_EXTEND lookahead
  → Large ZIP entries and GZIP files: inflated and parsed on all cores at once
       (par_inflate.rs + import/chunks.rs), checked by size and CRC-32
  → Smaller and other entries decoded on one thread each (zip.rs, gzip.rs, archive.rs)
  → Report of all shards (pm2/report.rs) with cache-partitioned hash merge
  → Result delivered over ephemeral 127.0.0.1 PayloadServer (300+ MB/s)
  → Detached background thread handles UnmapViewOfFile (zero UI freeze)
```

---

## Quick Start

### Prerequisites
- [Node.js](https://nodejs.org/) (v20+; the benchmarks and `check:classes` need v22.18+)
- [Rust toolchain](https://rustup.rs/) (for native desktop app or compiling Wasm)

### 1. Web Application (Browser SPA)

```bash
# Install dependencies
pnpm install

# Start local development server
pnpm dev

# Build production bundle
pnpm build

# Preview production build locally
pnpm preview
```

### 2. Desktop Application (Windows)

Needs the Visual Studio C++ Build Tools with a Windows SDK to build, and the Microsoft Edge WebView2 Runtime to run (part of Windows 11).

```bash
# Run desktop app in development mode (live reload, restarts on Rust changes)
pnpm desktop:dev

# Build standalone release executable (no installer bundle)
pnpm build:exe
# Executable generated at: desktop/target/release/app.exe
```

### 3. Checks

```bash
# Types and lint rules
pnpm lint

# Tests of the Rust crates
pnpm test:rust

# Imports made-up logs in a real browser and in the desktop's Rust code, and compares the reports
pnpm test:contract
```

### 4. Linting & Formatting

```bash
# Automatically apply safe lint fixes
pnpm lint:fix

# Format code with oxfmt and rustfmt
pnpm fmt

# Check formatting
pnpm fmt:check
```

### 5. Styles

`cn` (`src/utils/cn.ts`) joins class names and drops those that a later one replaces. It knows the kinds of Tailwind classes that this app uses. After adding a new kind, check it:

```bash
pnpm check:classes
```

### 6. Rebuild WebAssembly Modules (Optional)

Recompiles all six Rust cores and regenerates checked-in artifacts. Each core is a `.wasm` file in `src/wasm/` that its worker compiles while it downloads, next to a small file with its functions (`src/wasm/*Core.ts`). Calls between the two go through `wasm/js-core` and `src/wasm/core.ts`. Normal web builds use these checked-in artifacts without requiring Rust.

The bytes depend only on the sources and the versions of the tools, so `pnpm wasm:check` tells whether `src/wasm` fits the sources.

- Requires `wasm32-unknown-unknown` target.
- Requires `wasm-opt` from [Binaryen](https://github.com/WebAssembly/binaryen/releases) on your `PATH`.

```bash
pnpm wasm:build
```

Production hosting must serve `.wasm` files as `application/wasm` for RAR's `WebAssembly.compileStreaming`; Vite development and preview servers already do this.

---

## Benchmark Suite

Benchmark scripts in `scripts/bench/` drive a browser or the desktop app over the DevTools protocol. They take the headless Chromium that Playwright installs if there is one, else Edge or Chrome, or the browser that `BENCH_BROWSER` names:

```bash
# Benchmark PM2 parser in browser (defaults to test_data/api-out-5gb.log)
pnpm bench -- --runs 5 --note "pm2-browser"

# Benchmark MongoDB parser in browser
pnpm bench:mongo -- --runs 3

# Benchmark Nginx in browser (provide a representative access log)
pnpm bench:nginx -- /path/to/access.log --runs 3

# Benchmark ZIP extraction and parsing in browser
pnpm bench:zip -- /path/to/logs.zip

# Benchmark native desktop pipeline with a PM2 or Nginx log or an archive (requires pnpm build:exe first)
pnpm bench:native -- test_data/api-out-5gb.log --runs 3

# Benchmark MongoDB native desktop pipeline
pnpm bench:native:mongo

# Benchmark batch multi-archive import (browser & native comparison)
pnpm bench:batch
```

Benchmark histories and stage breakdowns are appended to `scripts/bench/*_history.json`.

---

## Project Structure

```text
├── src/
│   ├── components/        # SolidJS components (ApiTable, FilterBar, KpiRow, charts/ SVG kit)
│   │   ├── mongo/         # Mongo views, tables and detail drawer
│   │   ├── nginx/         # Nginx views, tables and detail drawer
│   │   └── ui/            # Shared table, drawer, KPI card, filter and form parts
│   ├── export/            # Excel reports: writer (xlsx.ts), native charts (chart.ts), shared design (report.ts), one file per report
│   ├── hooks/             # Worker and store bridge hooks
│   ├── mongo/             # MongoDB domain types and formatting
│   ├── nginx/             # Nginx report types and filters
│   ├── services/          # Desktop bridge (desktop.ts messages, nativeBridge.ts ingest)
│   ├── store/             # Vanilla stores (createStore) + reactive() Solid views (analysisStore, mongoStore, appModeStore)
│   ├── utils/             # Formatters, RelHist sketches, ZIP extractor (zipExtractor.ts)
│   ├── wasm/              # Wasm cores, their functions and the calls into them
│   └── workers/           # Web Workers (logParserWorker, mongoParserWorker, zipExtractWorker, rarSegmentWorker, xlsxWorker)
├── desktop/               # Native desktop application (Rust + WebView2)
│   ├── build.rs           # Embeds the icon, version info and compressed frontend
│   ├── src/
│   │   ├── import/        # Imports: lists files, skips copies, finds logs in archives, parses while unpacking
│   │   ├── pm2/ mongo.rs nginx.rs # Per kind of log: parsing, the loaded data, the commands of the page
│   │   ├── kind.rs        # Which kind of log a file is
│   │   ├── log_bytes.rs   # Reads line-aligned ranges of a raw log
│   │   ├── zip.rs gzip.rs archive.rs # Reading ZIP, GZIP, and RAR, 7z and TAR files
│   │   ├── par_inflate.rs # Multi-core decoding of one deflate stream (CRC-verified)
│   │   ├── payload.rs     # Ephemeral loopback HTTP payload server
│   │   ├── shell.rs       # WebView2 window, command dispatch, file dialogs and drops
│   │   ├── win32.rs       # Windows and WebView2 calls
│   │   └── lib.rs         # What is loaded, and the start of the app
├── wasm/
│   ├── pm2-core/          # Rust crate: PM2 parsing and aggregation
│   ├── mongo-core/        # Rust crate: MongoDB JSON parsing, query fingerprinting
│   ├── nginx-core/        # Rust crate: Nginx combined parsing and aggregation
│   ├── request-core/      # Rust crate: endpoint paths and latency histograms, for all kinds of logs
│   ├── simd-core/         # Rust crate: AVX2 / SSE2 / SIMD128 byte scanning, checksums, hash tables
│   ├── json-core/         # Rust crate: JSON reading and writing, number formatting
│   ├── wire-core/         # Rust crate: Rust values as bytes, from one Wasm worker to another
│   ├── pool-core/         # Rust crate: thread pool of the desktop app
│   ├── js-core/           # Rust crate: calls between the Wasm cores and JavaScript
│   ├── inflate-core/      # Rust crate: deflate and Gzip decoding, also from the middle of a stream
│   ├── archive-core/      # Rust crate: 7z, XZ, Bzip2, LZMA, PPMd and TAR decoding
│   ├── zip-core/          # Rust crate: the archive decoders for browser workers
│   ├── rar-core/          # Rust crate: bounded browser RAR extraction
│   ├── xlsx-core/         # Rust crate: streaming XLSX sheet writer
│   └── vendor/unrar-rs/   # Reduced RAR decoder shared by the browser and desktop apps
├── scripts/
│   ├── bench/             # Benchmark scripts & historical JSON logs
│   ├── desktop-dev.mjs    # Desktop development: Vite plus a restarting debug build
│   ├── pack-assets.mjs    # Compresses the frontend for the desktop app (called by desktop/build.rs)
│   ├── check-classes.mjs  # Checks that `cn` knows every Tailwind class the app uses
│   └── wasm-build.mjs     # Multi-crate Wasm compilation & wasm-opt optimizer script
└── test_data/             # Sample and stress corpus log files
```

---

## License

Private / Internal repository. All rights reserved.
