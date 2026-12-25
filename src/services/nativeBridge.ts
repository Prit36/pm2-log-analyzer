import { ARCHIVE_EXTENSIONS } from "../logs/archives";
import { invoke, listenProgress, onPathsDropped } from "./desktop";
import { isDesktop } from "../utils/platform";
import { formatNum, unreadMessage } from "../utils/format";
import { LATENCY_BIN_COUNT } from "../utils/latencyBins";
import type {
  AggregatedResult,
  EndpointDetail,
  EndpointTimeline,
  ParseOptions,
} from "../parser/types";
import { analysisStore, workerParseOptions } from "../store/analysisStore";
import { mongoStore } from "../store/mongoStore";
import { appModeStore } from "../store/appModeStore";
import {
  mongoResult as finishMongoReport,
  type MongoDetail,
  type MongoDetailKind,
  type MongoFilters,
  type MongoAggregationResult,
  type MongoLogLine,
  type MongoLogQuery,
  type MongoReport,
  type MongoUserLog,
} from "../mongo/types";
import { nginxStore } from "../store/nginxStore";
import type { NginxFilters, NginxQuery, NginxResult } from "../nginx/types";
import { LOG_KINDS, type LogKind } from "../logs/kind";

/**
 * Large results travel through the Rust loopback payload server instead of the
 * `invoke` reply, whose JSON the window's thread has to copy and deliver.
 */
type NativePayload = {
  url: string;
};

/** `Filters` in `desktop/src/import.rs`. */
type ImportFilters = { pm2: ParseOptions; mongo: MongoFilters; nginx: NginxFilters };

/** `CANCELLED` in `desktop/src/import.rs`. */
const CANCELLED = "The import was cancelled";

/** `Report` in `desktop/src/import.rs`. */
type ImportReport = {
  pm2: NativePayload | null;
  mongo: NativePayload | null;
  nginx: NativePayload | null;
  files: { name: string; size: number; kind: LogKind }[];
  /** Names of the files that could not be read. */
  unread: string[];
  wallMs: number;
};

/**
 * Native results omit the per-row `key` (it is always `method + " " + path`);
 * rebuilding it here keeps the payload smaller without changing the
 * `AggregatedResult` contract the UI consumes.
 */
function restoreApiKeys(result: AggregatedResult): AggregatedResult {
  // Rust sends each row's latency bins as `[first bin, counts…]`; expand them into one
  // shared buffer so every row reads all bins.
  const bins = new Uint32Array(result.api.length * LATENCY_BIN_COUNT);
  result.api.forEach((row, index) => {
    if (!row.key) row.key = `${row.method} ${row.path}`;
    const own = bins.subarray(index * LATENCY_BIN_COUNT, (index + 1) * LATENCY_BIN_COUNT);
    const trimmed = row.latencyBins;
    for (let i = 1; i < trimmed.length; i++) own[trimmed[0]! + i - 1] = trimmed[i]!;
    row.latencyBins = own;
  });
  return result;
}

/** Fetch and parse one loopback payload. */
async function readPayload<T>(ref: NativePayload): Promise<T>;
async function readPayload<T>(ref: NativePayload | null): Promise<T | null>;
async function readPayload<T>(ref: NativePayload | null): Promise<T | null> {
  if (!ref) return null;
  const response = await fetch(ref.url);
  if (!response.ok) throw new Error(`payload fetch failed: HTTP ${response.status}`);
  // SAFETY: the URL is served by the Rust payload server, which only publishes
  // the JSON this module's result types describe.
  return (await response.json()) as T;
}

function sec(ms: number): string {
  return `${(ms / 1000).toFixed(2)}s`;
}

/**
 * Resolve after the first frame in which `selector` is present on screen.
 * rAF polling is enough: React flushes store updates in a microtask, and two
 * nested frames guarantee the browser has painted the committed DOM.
 */
function waitForFirstPaint(selector: string): Promise<void> {
  return new Promise((resolve) => {
    const deadline = performance.now() + 3000;
    const poll = () => {
      if (document.querySelector(selector) !== null || performance.now() > deadline) {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        return;
      }
      requestAnimationFrame(poll);
    };
    requestAnimationFrame(poll);
  });
}

// Ingest and reaggregate now run off the webview thread, so a slow request can
// finish after a newer one. Tag requests per store and let only the newest
// write its result, otherwise a stale reaggregate overwrites a fresh ingest.
const requestSeq: Record<LogKind, number> = { pm2: 0, mongo: 0, nginx: 0 };
/** The newest import, and how many cancels and clears came since. */
let importSeq = 0;

const { setResult: setNginxResult, setError: setNginxError } = nginxStore.getState();

export async function reaggregateNginxNative(): Promise<void> {
  const seq = ++requestSeq.nginx;
  try {
    const ref = await invoke<NativePayload>("reaggregate_nginx", {
      options: nginxStore.getState().filters,
    });
    if (seq !== requestSeq.nginx) return;
    const result = await readPayload<NginxResult>(ref);
    if (seq !== requestSeq.nginx) return;
    setNginxResult(result);
  } catch (err) {
    if (seq !== requestSeq.nginx) return;
    setNginxError(err instanceof Error ? err.message : String(err));
    throw err;
  }
}

export async function queryNginxNative(options: NginxQuery): Promise<NginxResult | null> {
  const seq = requestSeq.nginx;
  const ref = await invoke<NativePayload>("reaggregate_nginx", { options });
  const result = await readPayload<NginxResult>(ref);
  return seq === requestSeq.nginx ? result : null;
}

export async function pickNativeFiles(): Promise<string[] | null> {
  if (!isDesktop()) return null;
  return invoke<string[] | null>("pick_paths", {
    directory: false,
    extensions: ["log", "txt", "json", ...ARCHIVE_EXTENSIONS, "bz2", "xz"],
  });
}

export async function pickNativeDirectory(): Promise<string | null> {
  if (!isDesktop()) return null;
  const selected = await invoke<string[] | null>("pick_paths", { directory: true, extensions: [] });
  return selected?.[0] ?? null;
}

export async function reaggregatePm2Native(): Promise<void> {
  const { setResult, setError } = analysisStore.getState();
  const options = workerParseOptions(analysisStore.getState().filters);
  const seq = ++requestSeq.pm2;

  try {
    const ref = await invoke<NativePayload>("reaggregate_pm2", { options });
    const result = await readPayload<AggregatedResult>(ref);
    if (seq !== requestSeq.pm2) return;
    setResult(restoreApiKeys(result));
  } catch (err) {
    if (seq !== requestSeq.pm2) return;
    const message = err instanceof Error ? err.message : String(err);
    setError(message);
    throw err;
  }
}

/** One endpoint's requests over time, from the native shard engines. */
export function endpointTimelineNative(method: string, path: string): Promise<EndpointTimeline> {
  const options = workerParseOptions(analysisStore.getState().filters);
  return invoke<EndpointTimeline>("pm2_endpoint_timeline", { options, method, path });
}

/** Everything the native shard engines store about one endpoint. */
export async function endpointDetailNative(method: string, path: string): Promise<EndpointDetail> {
  const options = workerParseOptions(analysisStore.getState().filters);
  const ref = await invoke<NativePayload>("pm2_endpoint_detail", { options, method, path });
  return readPayload<EndpointDetail>(ref);
}

/** The bench fields read from a MongoDB result. */
export function mongoBenchCounts(result: MongoAggregationResult | null) {
  return {
    slowQueryCount: result?.summary.count ?? 0,
    collscanCount: result?.summary.collscans ?? 0,
    patternsCount: result?.shapes.length ?? 0,
    collectionsCount: result?.collections.length ?? 0,
    p95DurationMs: result?.summary.p95Ms ?? 0,
  };
}

export async function reaggregateMongoNative(): Promise<void> {
  const { setResult, setError, filters } = mongoStore.getState();
  const seq = ++requestSeq.mongo;

  try {
    const ref = await invoke<NativePayload>("reaggregate_mongo", { options: filters });
    if (seq !== requestSeq.mongo) return;
    setResult(finishMongoReport(await readPayload<MongoReport>(ref)));
  } catch (err) {
    if (seq !== requestSeq.mongo) return;
    const message = err instanceof Error ? err.message : String(err);
    setError(message);
    throw err;
  }
}

export async function mongoDetailNative(
  kind: MongoDetailKind,
  key: string,
): Promise<MongoDetail | null> {
  const options = mongoStore.getState().filters;
  return JSON.parse(await invoke<string>("mongo_detail", { options, kind, key }));
}

export async function mongoLineNative(
  kind: "query" | "event",
  index: number,
): Promise<MongoLogLine | null> {
  return JSON.parse(await invoke<string>("mongo_log_line", { kind, index }));
}

export async function mongoUserLogNative(query: MongoLogQuery): Promise<MongoUserLog | null> {
  const options = mongoStore.getState().filters;
  return JSON.parse(await invoke<string>("mongo_user_log", { options, query }));
}

/** Stops the running import, which then changes nothing. */
export function cancelNative(): void {
  importSeq++;
  setParsing(false);
  void invoke("cancel_import");
}

/** Forgets the logs of one kind, and stops the running import, which may add some. */
export function clearNative(kind: LogKind): void {
  importSeq++;
  requestSeq[kind]++;
  setParsing(false);
  void invoke("clear", { kind });
}

/** Shows on every dashboard whether an import runs: until it ends, each may get logs from it. */
function setParsing(isParsing: boolean): void {
  for (const store of [analysisStore, mongoStore, nginxStore]) {
    const { setParsing, setProgress, setError } = store.getState();
    if (isParsing) setError(null);
    setParsing(isParsing);
    setProgress(isParsing ? { stage: "reading", processed: 0, total: 100, percent: 0 } : null);
  }
}

/** Parses pasted text, in place of the loaded logs of its kind. */
export function parseTextNative(kind: LogKind, text: string): Promise<void> {
  const filters = importFilters(false);
  return importNative("replace", true, () =>
    invoke<ImportReport>("import_text", { kind, text, filters }),
  );
}

export function handleNativePathsUpload(
  paths: string[],
  uploadMode: "replace" | "append" = "replace",
): Promise<void> {
  const append = uploadMode === "append";
  const filters = importFilters(append);
  return importNative(uploadMode, false, () =>
    invoke<ImportReport>("import_files", { paths, append, filters }),
  );
}

function importFilters(append: boolean): ImportFilters {
  const { filters } = analysisStore.getState();
  return {
    // A day chosen in the previous log would empty the one that replaces it.
    pm2: workerParseOptions(append ? filters : { ...filters, dateFilter: "all" }),
    mongo: mongoStore.getState().filters,
    nginx: nginxStore.getState().filters,
  };
}

async function importNative(
  uploadMode: "replace" | "append",
  isPaste: boolean,
  run: () => Promise<ImportReport>,
): Promise<void> {
  const startedAt = performance.now();
  const seq = ++importSeq;
  // Answers to earlier filters are about the logs before.
  const [pm2Seq, mongoSeq, nginxSeq] = [++requestSeq.pm2, ++requestSeq.mongo, ++requestSeq.nginx];
  const pm2 = analysisStore.getState();
  const mongo = mongoStore.getState();
  const nginx = nginxStore.getState();
  const { setMode } = appModeStore.getState();

  setParsing(true);
  const unlisten = listenProgress((progress) => {
    if (seq !== importSeq) return;
    for (const { setProgress } of [pm2, mongo, nginx]) {
      setProgress({ stage: "parsing", ...progress });
    }
  });
  try {
    const res = await run();
    const invokeMs = performance.now() - startedAt;

    const t1 = performance.now();
    const filesOf = (kind: LogKind) =>
      res.files
        .filter((file) => file.kind === kind)
        .map(({ name, size }) =>
          Object.defineProperty(new File([], name), "size", { value: size }),
        );
    // The payloads travel over the loopback server, so fetch them together.
    const [pm2Report, mongoReport, nginxResult] = await Promise.all([
      readPayload<AggregatedResult>(res.pm2),
      readPayload<MongoReport>(res.mongo),
      readPayload<NginxResult>(res.nginx),
    ]);
    const pm2Result = pm2Report && restoreApiKeys(pm2Report);
    const mongoResult = mongoReport && finishMongoReport(mongoReport);
    // Loaded, even if it was cancelled in the last moment: a newer import shows its own.
    if (pm2Result && pm2Seq === requestSeq.pm2) {
      if (uploadMode === "replace") pm2.setDateFilter("all");
      pm2.setResult(pm2Result);
      if (isPaste) pm2.setSourcePaste();
      else if (uploadMode === "append") pm2.appendLoadedFiles(filesOf("pm2"));
      else pm2.setLoadedFiles(filesOf("pm2"));
    }
    if (mongoResult && mongoSeq === requestSeq.mongo) {
      mongo.setResult(mongoResult);
      if (isPaste) mongo.setSourcePaste();
      else if (uploadMode === "append") mongo.appendLoadedFiles(filesOf("mongo"));
      else mongo.setLoadedFiles(filesOf("mongo"));
      window.__MONGO_BENCH__ = {
        at: new Date().toISOString(),
        source: "native",
        parseWallMs: res.wallMs,
        ...mongoBenchCounts(mongoResult),
        reaggTimes: [],
      };
    }
    if (nginxResult && nginxSeq === requestSeq.nginx) {
      const files = filesOf("nginx");
      nginx.setResult(nginxResult);
      if (isPaste) nginx.setSourcePaste();
      else if (uploadMode === "append") nginx.appendLoadedFiles(files);
      else nginx.setLoadedFiles(files);
      window.__NGINX_BENCH__ = {
        at: new Date().toISOString(),
        source: "native",
        fileName: files.map((file) => file.name).join(", "),
        fileBytes: files.reduce((sum, file) => sum + file.size, 0),
        parseWallMs: res.wallMs,
        requestCount: nginxResult.summary.count,
        endpointCount: nginxResult.endpointCount,
        reaggTimes: [],
      };
    }
    if (seq !== importSeq) return;
    setParsing(false);
    const assembleMs = performance.now() - t1;

    const kinds = LOG_KINDS.filter((kind) => res[kind]);
    if (kinds.length === 1 || !kinds.includes(appModeStore.getState().mode)) {
      setMode(kinds.at(-1)!);
    }
    const { mode } = appModeStore.getState();
    await waitForFirstPaint(`[data-testid="${mode === "pm2" ? "" : `${mode}-`}kpi-row"]`);
    const readyMs = performance.now() - startedAt;
    const nativeMs = res.wallMs;
    console.info(
      `[native] ui ready in ${readyMs.toFixed(0)}ms (invoke ${invokeMs.toFixed(0)}ms, assemble ${assembleMs.toFixed(0)}ms, native ${nativeMs.toFixed(0)}ms)`,
    );

    if (nginxResult) {
      nginx.showToast(
        `UI ready in ${sec(readyMs)} · ${formatNum(nginxResult.summary.count)} Nginx requests (native ${sec(nativeMs)})`,
      );
    }
    if (pm2Result && mongoResult) {
      const message = `UI ready in ${sec(readyMs)} · ${formatNum(pm2Result.summary.matched)} requests + ${formatNum(mongoResult.totalLines)} MongoDB lines (both tabs populated)`;
      pm2.showToast(message);
      mongo.showToast(message);
    } else if (mongoResult) {
      mongo.showToast(
        `UI ready in ${sec(readyMs)} · ${formatNum(mongoResult.totalLines)} lines (${formatNum(mongoResult.summary.count)} slow, native ${sec(nativeMs)})`,
      );
    } else if (pm2Result) {
      pm2.showToast(
        `UI ready in ${sec(readyMs)} · ${formatNum(pm2Result.summary.matched)} requests (native ${sec(nativeMs)})`,
      );
    }
    if (res.unread.length > 0) {
      const message = unreadMessage(res.unread);
      for (const { showToast } of [pm2, mongo, nginx]) showToast(message);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (seq !== importSeq || message === CANCELLED) return;
    setParsing(false);
    for (const { setError, showToast } of [pm2, mongo, nginx]) {
      setError(message);
      showToast(message);
    }
    throw err;
  } finally {
    unlisten();
  }
}

if (isDesktop()) {
  onPathsDropped((paths) => {
    if (paths.length > 0) void handleNativePathsUpload(paths, "replace").catch(() => {});
  });
}

// Automation hook for scripts/bench/bench_native.mjs. It is inert unless the
// benchmark harness opts in via localStorage, so normal runs never see it.
if (isDesktop() && localStorage.getItem("pm2-native-bench") === "1") {
  window.__nativeUpload = (paths: string[]) => handleNativePathsUpload(paths, "replace");
}
