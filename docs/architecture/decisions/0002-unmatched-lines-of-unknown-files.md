# 2. Lines of unrecognized files count as unmatched in the browser only

**Status: waits for a decision.**

An archive can hold a file that is no known log, such as `readme.txt`. The browser streams it to
the PM2 parser, which counts its lines as unmatched. The desktop classifies the file first and
skips it, so its unmatched count is lower. No other number differs.

Both are defensible: the browser shows that something was not understood, the desktop shows only
what was not understood in PM2 logs. `parity.mjs` therefore accepts this one difference. Making them
equal changes a number that users see, so it needs an owner's choice.
