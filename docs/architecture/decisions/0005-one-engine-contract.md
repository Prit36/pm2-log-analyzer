# 5. One contract for both engines

Accepted, December 2026.

## Context

The page asked in 14 places whether it runs in the desktop app, and spoke another language to each
of six parsers: three hooks for the browser's workers, three functions of a desktop bridge. What one
side did right, the other did not. Cancel stopped all kinds on the desktop and only the open
dashboard's in the browser. A cancelled import lost the loaded PM2 logs in the browser. Two requests
that overlapped left the first one waiting forever.

The PM2 report was put together twice, in Rust for the desktop and in TypeScript for the browser.

## Decision

- `LogEngine` in `src/engine/engine.ts` is all that the page can ask of an engine: import, cancel,
  clear, report, and the details that drawers show. Its comments are the contract.
- `BrowserEngine` and `DesktopEngine` implement it. `src/session/engine.ts` chooses one, once.
- Rust makes every report. A TypeScript module for each kind reads its bytes, for both engines.
- The browser has one parser (`src/workers/parsers/logParser.ts`) for all kinds. What differs
  between the kinds is a `Shard` for the lines and a reporter for the result.
- An import is one thing, whatever kinds of logs are in it: one progress, one cancel, one message.
- Workers are called by method (`src/workers/rpc.ts`). Their classes are the protocol, so the
  compiler checks both sides, and a worker that dies fails the calls that wait for it.

## Consequences

A feature that needs the engines starts with a method of `LogEngine`, and does not compile until
both have it. `pnpm test:contract` runs the same imports on both and compares them.
