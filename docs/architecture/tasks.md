# Task pool

Ordered by value. Move finished ones to [progress.md](progress.md).

## Rust

- [ ] `desktop/src/lib.rs` (2,500 lines) holds three import pipelines. Delete the one nothing calls,
      split the rest by task, and join the two that are left if imports stay as fast.
- [ ] PM2, Mongo, Nginx and Xlsx cores have no tests of their own.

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
- [ ] Unused: `parseNginxBuffer`, about 60 exports.

## Tooling

- [ ] The import directions are not checked, and nothing runs the checks on a push.

## Waits for a decision

- An archive with "error" in its name, such as `error-logs.zip`: the browser imports it, the
  desktop ignores it like an error log.
- [ADR 2](decisions/0002-unmatched-lines-of-unknown-files.md): should lines of unrecognized files
  count as unmatched?
