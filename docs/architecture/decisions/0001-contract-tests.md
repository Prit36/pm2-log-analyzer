# 1. Contract tests of whole imports are the safety net

There were no tests of the interface, the workers or the desktop's import code, and most of that
code is about to move. Unit tests of today's modules would only hold it in place.

`tests/contract` imports made-up logs the way a user does, through the page in a real browser, with
the workers of the browser and with the desktop's Rust code. It records what comes out: every number
of the three reports, filtered views, details and Excel files, as short digests in `golden/`. It says
nothing about how the code is organized.

- `parity.mjs` also compares both targets, so a rule that changes on one side only is found.
- `--update` records an intended change, which then shows in the diff of the commit.
- `--dump <folder>` with own files writes full reports, to compare real logs before and after a
  change. Those stay out of the repository.
- The desktop part shows the same page, whose messages go to the desktop's commands without its
  window, in `desktop/examples/headless.rs`.
