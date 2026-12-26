/** What `scripts/bench` uses of the page: it reads how the last import went. */

import type { LoadedLogs, Reports } from "../engine/engine";
import { LOG_KINDS, type LogKind } from "../logs/kind";

type Bench = {
  wallMs: number;
  /** What was loaded: nothing if the import failed. */
  loaded: { [Kind in LogKind]?: Record<string, number> };
  /** How long each report for other filters took since. */
  reportMs: number[];
};

declare global {
  interface Window {
    /** The last import, once it is done. */
    __BENCH__?: Bench;
    __nativeUpload?: (paths: string[]) => Promise<void>;
  }
}

const COUNTS: { [Kind in LogKind]: (report: Reports[Kind]) => Record<string, number> } = {
  pm2: ({ summary, api, cron }) => ({
    matched: summary.matched,
    unmatched: summary.unmatched,
    apiEndpoints: api.length,
    cronJobs: cron.length,
    p95Ms: summary.p95Ms,
  }),
  mongo: ({ summary, shapes, collections }) => ({
    slowQueryCount: summary.count,
    collscanCount: summary.collscans,
    patternsCount: shapes.length,
    collectionsCount: collections.length,
    p95DurationMs: summary.p95Ms,
  }),
  nginx: ({ summary, endpointCount }) => ({ requestCount: summary.count, endpointCount }),
};

function countsOf<Kind extends LogKind>(logs: LoadedLogs, kind: Kind) {
  const it: LoadedLogs[Kind] = logs[kind];
  if (!it) return undefined;
  const bytes = it.files.reduce((sum, { size }) => sum + size, 0);
  return { files: it.files.length, bytes, ...COUNTS[kind](it.report) };
}

export function recordImport(logs: LoadedLogs, wallMs: number): void {
  const loaded: Bench["loaded"] = {};
  for (const kind of LOG_KINDS) {
    const counts = countsOf(logs, kind);
    if (counts) loaded[kind] = counts;
  }
  window.__BENCH__ = { wallMs, loaded, reportMs: [] };
}

export function recordReport(wallMs: number): void {
  window.__BENCH__?.reportMs.push(wallMs);
}

/** Lets a script that asked for it import files, as it cannot drop them on the desktop window. */
export function offerUpload(upload: (paths: string[]) => Promise<void>): void {
  if (localStorage.getItem("pm2-native-bench") === "1") window.__nativeUpload = upload;
}
