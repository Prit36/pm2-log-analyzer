# Task pool

Ordered by value. Move finished ones to [progress.md](progress.md).

## Rust

- [ ] One log classifier. Today there are four: `src/utils/zipExtractor.ts`, two functions in
      `wasm/zip-core/src/lib.rs` and `desktop/src/classifier.rs`, with different rules for names
      that fit two kinds.
- [ ] `desktop/src/lib.rs` (2,500 lines) holds three import pipelines. Delete the one nothing calls,
      split the rest by task, and join the two that are left if imports stay as fast.
- [ ] `zip-core` and `rar-core` do not compile natively, so they cannot be tested.
- [ ] `mongo-core`'s `search_bench` example does not compile.
- [ ] PM2, Mongo, Nginx and Xlsx cores have no tests of their own.
- [ ] One Cargo workspace instead of 13 lock files and build folders.
- [ ] Wasm builds contain paths of the machine, so nobody can check that `src/wasm` fits the source.

## Frontend

- [ ] `src/utils/zipExtractor.ts` (1,678 lines) is the whole browser import: archives, types,
      scheduling, routing, state and messages.
- [ ] Three stores repeat the session state: files, progress, errors, results.
- [ ] Three worker clients repeat requests, warm-up and benchmarks, and are named hooks. An
      overlapping PM2 or Mongo request is never answered.
- [ ] The shell chooses between the three kinds in 5 files. A kind should describe itself once.
- [ ] `src/services/nativeBridge.ts` mixes messages, state and toasts.
- [ ] `logParserWorker.ts` has five copies of one request to its shards.
- [ ] `parser/aggregate.ts` merges hourly, daily and timeline statistics in three copies.
- [ ] Layers: `utils` imports stores and workers, `export` imports components, `components/ui`
      imports the shell, stores and `nginx` import each other.
- [ ] Unused: `workers/tarExtractor.ts`, `parseNginxBuffer`, about 60 exports.

## Tooling

- [ ] The import directions are not checked, and nothing runs the checks on a push.
- [ ] Package name, duplicate scripts, paths of one computer in the benchmarks, outdated README.
- [ ] `cargo fmt` is not applied in `desktop` and `pm2-core`.

## Waits for a decision

- [ADR 2](decisions/0002-unmatched-lines-of-unknown-files.md): should lines of unrecognized files
  count as unmatched?
