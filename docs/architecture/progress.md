# Progress

Newest first. Every entry is one or more commits, checked with `pnpm lint`, `pnpm build`, the crate
tests and `pnpm test:contract`, and names what was found on the way.

## 1. Safety net

- Contract tests of both targets ([ADR 1](decisions/0001-contract-tests.md)).
- Found and fixed: a small PM2 log could hang forever. It parses on one worker, which the page's
  warm-up ended when it started the full pool.
- Found and fixed: "Exact paths" collapsed ids on the desktop. The page said `exact`, the desktop
  only knew `raw`.
- Found: the unmatched count differs between the targets
  ([ADR 2](decisions/0002-unmatched-lines-of-unknown-files.md)).
