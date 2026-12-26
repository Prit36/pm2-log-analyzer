/** What the contract tests import and look at, the same in the browser and on the desktop. */

const LARGE = ["large/api-out.log", "large/mongod.log", "large/access.log"];

/**
 * Each import is a list of steps, and each step the files dropped together. `append` adds them
 * to what is loaded; the other steps replace it. `beforeWarmUp` steps start before the parsers got
 * ready, and `cancel` ones end as soon as their progress shows. `paste` puts the text of a file into
 * the box of a dashboard, and `clear` empties one.
 */
export const IMPORTS = {
  "tied pm2 endpoints": [{ files: ["api-ties.log"] }],
  "pm2 log": [{ files: ["api-out.log"] }],
  "mongo log": [{ files: ["mongod.log"] }],
  "nginx log": [{ files: ["access.log"] }],
  "log of an unknown type": [{ files: ["notes.txt"] }],
  "all kinds at once": [{ files: ["api-out.log", "mongod.log", "access.log", "api-error.log"] }],
  "names that say nothing": [{ files: ["one.txt", "two.txt", "three.txt"] }],
  "log before the warm-up": [{ files: ["api-out.log"], beforeWarmUp: true }],
  "large logs": [{ files: LARGE }],
  "gzip log": [{ files: ["api-out.log.1.gz"] }],
  "error in the archive name": [{ files: ["error-logs.zip"] }],
  "error in a nested archive name": [{ files: ["nested-errors.zip"] }],
  "error in a compressed tar name": [{ files: ["error-log-archive.tar.gz"] }],
  "a misleading rar prefix in text": [{ files: ["api-out-prefix.log"] }],
  "a document inside a zip": [{ files: ["notes.zip"] }],
  "unknown file in mongo": [{ files: ["notes.txt"], mode: "mongo" }],
  "unknown file in nginx": [{ files: ["notes.txt"], mode: "nginx" }],
  "tar by content": [{ files: ["logs-without-extension.txt"] }],
  "stored zip entry": [{ files: ["stored.zip"] }],
  "zip64 directory and entry": [{ files: ["zip64.zip"] }],
  "zip of all kinds": [{ files: ["logs.zip"] }],
  "zip in a zip": [{ files: ["nested.zip"] }],
  "zip with large logs": [{ files: ["large.zip"] }],
  "zip with a damaged log": [{ files: ["damaged.zip"] }],
  "zip with a damaged access log": [{ files: ["damaged-access.zip"] }],
  "good sibling of a damaged pm2 log": [{ files: ["damaged-pair.zip"] }],
  "append after damaged pm2 log": [
    { files: ["api-2-out.log"] },
    { files: ["damaged-only.zip"], append: true },
    { files: ["api-out.log"], append: true },
  ],
  "append after damaged access log": [
    { files: ["damaged-access.zip"] },
    { files: ["access.log"], append: true },
  ],
  "a damaged archive followed by a good copy": [
    { files: ["cut.tar.gz"] },
    { files: ["api-2-out.log"], append: true },
  ],
  "zip with only a damaged log": [{ files: ["damaged-only.zip"] }],
  "a log beside a damaged access log": [{ files: ["mongod.log", "damaged-access.zip"] }],
  // Of files with the same bytes the first is read, and the next one only if that fails.
  "a good copy of a damaged log": [{ files: ["damaged.zip", "logs.zip"] }],
  "a good copy in a tar": [{ files: ["damaged.zip", "logs.tar.gz"] }],
  "a good copy in the same zip": [{ files: ["damaged-first.zip"] }],
  "good copies beside a cut tar": [{ files: ["cut.tar.gz", "copy.zip"] }],
  "a good copy of a damaged log appended": [
    { files: ["api-2-out.log"] },
    { files: ["damaged.zip", "logs.zip"], append: true },
  ],
  "a good copy of a damaged access log": [{ files: ["damaged-access.zip", "logs.zip"] }],
  "cut zip": [{ files: ["cut.zip"] }],
  "a log beside a cut zip": [{ files: ["api-out.log", "cut.zip"] }],
  "cut gzip": [{ files: ["cut.log.gz"] }],
  "a log beside a cut gzip": [{ files: ["api-out.log", "cut.log.gz"] }],
  "an access log beside a cut gzip": [{ files: ["access.log", "cut.log.gz"] }],
  "only a log that is ignored": [{ files: ["api-error.log"] }],
  tar: [{ files: ["logs.tar"] }],
  "gzip tar": [{ files: ["logs.tar.gz"] }],
  "bzip2 tar": [{ files: ["samples/gnu.tar.bz2"] }],
  "xz tar": [{ files: ["samples/pax.tar.xz"] }],
  "7z": [{ files: ["samples/lzma2.7z"] }],
  "the same log twice": [{ files: ["api-out.log", "copy/api-out.log", "api-out.log.1.gz"] }],
  "more logs appended": [{ files: ["api-out.log"] }, { files: ["logs-2.zip"], append: true }],
  "a loaded log appended": [{ files: ["logs.zip"] }, { files: ["api-out.log"], append: true }],
  "pasted pm2 log": [{ paste: "pm2", file: "api-out.log" }],
  "pasted mongo log": [{ paste: "mongo", file: "mongod.log" }],
  "pasted nginx log": [{ paste: "nginx", file: "access.log" }],
  "pastes after an import": [
    { files: ["logs.zip"] },
    { paste: "pm2", file: "api-2-out.log" },
    { paste: "mongo", file: "mongod-2.log" },
    { paste: "nginx", file: "few.log" },
  ],
  "a log appended to a paste": [
    { paste: "nginx", file: "access.log" },
    { files: ["logs-2.zip"], append: true },
  ],
  "a cleared dashboard": [{ files: ["logs.zip"] }, { clear: "mongo" }],
  "a log appended after a clear": [
    { files: ["logs.zip"] },
    { clear: "pm2" },
    { files: ["logs-2.zip"], append: true },
  ],
  "a second import replaces the first": [{ files: ["logs.zip"] }, { files: ["api-2-out.log"] }],
  "a cancelled import": [{ files: ["logs.zip"] }, { files: LARGE, cancel: true }],
  "a cancelled append": [{ files: ["logs.zip"] }, { files: LARGE, append: true, cancel: true }],
  "a cancelled zip": [{ files: ["logs.zip"] }, { files: ["large.zip"], cancel: true }],
  "an import after a cancelled one": [{ files: LARGE, cancel: true }, { files: ["logs.zip"] }],
};

/** Filters that differ from the defaults; each is looked at after the import of `VIEWED`. */
export const VIEWED = "zip of all kinds";
export const VIEWS = {
  pm2: {
    "exact paths": { normalizeMode: "exact" },
    "paths without query": { normalizeMode: "stripQuery" },
    "server errors": { statusFamily: "5xx" },
    "slow requests": { minMs: 700 },
    "one day": { dateFilter: "2026-01-06" },
    "one cron job": { cronQuery: "mail", cronMinMs: 1000 },
    "failed cron jobs": { cronShowFailedOnly: true },
  },
  mongo: {
    collscans: { issue: "collscan" },
    "slow queries": { minDurationMs: 2000 },
    "one collection": { collection: "shop.orders", order: "docs" },
    "one operation": { operation: "aggregate", order: "time" },
    "one day": { date: "2026-01-06" },
    search: { search: "status" },
    "one client": { client: "192.0.2.3" },
  },
  nginx: {
    "exact urls": { normalizeMode: "exact" },
    "client errors": { statusFamily: "4xx" },
    "one status": { statusCode: 404 },
    "one day": { dateFilter: "2026-01-06" },
    search: { query: "orders", sortKey: "p95Ms" },
    "one method": { methods: ["POST"], sortKey: "path", sortDir: "asc" },
    "one client": { focus: [{ field: "client", values: ["192.0.2.7"], label: "192.0.2.7" }] },
    "slow requests": { minMs: 500, topN: 10 },
  },
};
