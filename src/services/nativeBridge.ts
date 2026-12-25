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
import type { LogKind } from "../logs/kind";

/**
 * Large results travel through the Rust loopback payload server instead of the
 * `invoke` reply, whose JSON the window's thread has to copy and deliver.
 */
type NativePayload = {
  url: string;
};

/** `Request` in `desktop/src/import.rs`. */
type ImportRequest = {
  paths: string[];
  /** Keep what is loaded. */
  append: boolean;
  pm2: ParseOptions;
  mongo: MongoFilters;
  nginx: NginxFilters;
};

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

let nativePm2Active = false;
let nativeMongoActive = false;
let nativeNginxActive = false;

// Ingest and reaggregate now run off the webview thread, so a slow request can
// finish after a newer one. Tag requests per store and let only the newest
// write its result, otherwise a stale reaggregate overwrites a fresh ingest.
let pm2RequestSeq = 0;
let mongoRequestSeq = 0;
let nginxRequestSeq = 0;

const {
  setParsing: setNginxParsing,
  setProgress: setNginxProgress,
  setResult: setNginxResult,
  setError: setNginxError,
  showToast: showNginxToast,
  appendLoadedFiles: appendNginxFiles,
  setLoadedFiles: setNginxFiles,
  setSourcePaste: setNginxSourcePaste,
  clearAnalysis: clearNginxAnalysis,
} = nginxStore.getState();

export function isNativePm2Active(): boolean {
  return nativePm2Active;
}

export function isNativeMongoActive(): boolean {
  return nativeMongoActive;
}

export function isNativeNginxActive(): boolean {
  return nativeNginxActive;
}

export async function parseNginxTextNative(text: string): Promise<void> {
  if (!text.trim()) return;
  const seq = ++nginxRequestSeq;
  const started = performance.now();
  nativeNginxActive = false;
  clearNginxAnalysis();
  setNginxParsing(true);
  setNginxProgress({ stage: "parsing", processed: 0, total: 100, percent: 0 });
  const unlisten = listenProgress((progress) => {
    if (seq !== nginxRequestSeq) return;
    setNginxProgress({ stage: "parsing", ...progress });
  });
  try {
    const report = await invoke<ImportReport>("ingest_nginx_text", {
      text,
      options: nginxStore.getState().filters,
    });
    if (seq !== nginxRequestSeq) return;
    const result = await readPayload<NginxResult>(report.nginx);
    if (seq !== nginxRequestSeq) return;
    nativeNginxActive = true;
    setNginxResult(result);
    setNginxSourcePaste();
    setNginxParsing(false);
    setNginxProgress({ stage: "complete", processed: 100, total: 100, percent: 100 });
    appModeStore.getState().setMode("nginx");
    await waitForFirstPaint('[data-testid="nginx-kpi-row"]');
    if (seq !== nginxRequestSeq) return;
    const readyMs = performance.now() - started;
    window.__NGINX_BENCH__ = {
      at: new Date().toISOString(),
      source: "native-paste",
      fileName: "Pasted Nginx logs",
      fileBytes: new TextEncoder().encode(text).byteLength,
      parseWallMs: report.wallMs,
      requestCount: result?.summary.count ?? 0,
      endpointCount: result?.endpointCount ?? 0,
      reaggTimes: [],
    };
    showNginxToast(
      `UI ready in ${sec(readyMs)} · ${formatNum(result?.summary.count ?? 0)} Nginx requests`,
    );
  } catch (error) {
    if (seq !== nginxRequestSeq) return;
    setNginxParsing(false);
    setNginxError(error instanceof Error ? error.message : String(error));
    throw error;
  } finally {
    unlisten();
  }
}

export async function reaggregateNginxNative(): Promise<void> {
  const seq = ++nginxRequestSeq;
  try {
    const ref = await invoke<NativePayload>("reaggregate_nginx", {
      options: nginxStore.getState().filters,
    });
    if (seq !== nginxRequestSeq) return;
    const result = await readPayload<NginxResult>(ref);
    if (seq !== nginxRequestSeq) return;
    setNginxResult(result);
  } catch (err) {
    if (seq !== nginxRequestSeq) return;
    setNginxError(err instanceof Error ? err.message : String(err));
    throw err;
  }
}

export async function queryNginxNative(options: NginxQuery): Promise<NginxResult | null> {
  const seq = nginxRequestSeq;
  const ref = await invoke<NativePayload>("reaggregate_nginx", { options });
  const result = await readPayload<NginxResult>(ref);
  return seq === nginxRequestSeq ? result : null;
}

export async function clearNginxNative(): Promise<void> {
  ++nginxRequestSeq;
  nativeNginxActive = false;
  if (isDesktop()) await invoke("clear_nginx");
}

export async function cancelNginxNative(): Promise<void> {
  const hadNativeData = nativeNginxActive;
  const seq = ++nginxRequestSeq;
  setNginxParsing(false);
  setNginxProgress(null);
  if (isDesktop()) {
    const active = await invoke<boolean>("cancel_nginx");
    if (seq !== nginxRequestSeq) return;
    nativeNginxActive = active;
    if (hadNativeData && !active) setNginxResult(null);
  }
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
  const seq = ++pm2RequestSeq;

  try {
    const ref = await invoke<NativePayload>("reaggregate_pm2", { options });
    const result = await readPayload<AggregatedResult>(ref);
    if (seq !== pm2RequestSeq) return;
    setResult(restoreApiKeys(result));
  } catch (err) {
    if (seq !== pm2RequestSeq) return;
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
  const seq = ++mongoRequestSeq;

  try {
    const ref = await invoke<NativePayload>("reaggregate_mongo", { options: filters });
    if (seq !== mongoRequestSeq) return;
    setResult(finishMongoReport(await readPayload<MongoReport>(ref)));
  } catch (err) {
    if (seq !== mongoRequestSeq) return;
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

export async function clearNative(): Promise<void> {
  nativePm2Active = false;
  nativeMongoActive = false;
  if (!isDesktop()) return;
  await invoke("clear_engine");
}

export async function handleNativePathsUpload(
  paths: string[],
  uploadMode: "replace" | "append" = "replace",
): Promise<void> {
  const startedAt = performance.now();
  const filters = analysisStore.getState().filters;
  // A day chosen in the previous log would empty the one that replaces it.
  const pm2Options = workerParseOptions(
    uploadMode === "append" ? filters : { ...filters, dateFilter: "all" },
  );

  const {
    setParsing: setPm2Parsing,
    setProgress: setPm2Progress,
    setResult: setPm2Result,
    setError: setPm2Error,
    showToast: showPm2Toast,
    appendLoadedFiles: appendPm2Files,
    setLoadedFiles: setPm2Files,
    setDateFilter,
  } = analysisStore.getState();

  const {
    setParsing: setMongoParsing,
    setProgress: setMongoProgress,
    setResult: setMongoResult,
    setError: setMongoError,
    showToast: showMongoToast,
    appendLoadedFiles: appendMongoFiles,
    setLoadedFiles: setMongoFiles,
  } = mongoStore.getState();

  const { setMode } = appModeStore.getState();

  const pm2Seq = ++pm2RequestSeq;
  const mongoSeq = ++mongoRequestSeq;
  const nginxSeq = ++nginxRequestSeq;

  // Set visual progress on active store
  setPm2Parsing(true);
  setPm2Progress({ stage: "reading", processed: 0, total: 100, percent: 0 });
  setMongoParsing(true);
  setMongoProgress({ stage: "reading", processed: 0, total: 100, percent: 0 });
  setNginxParsing(true);
  setNginxError(null);
  setNginxProgress({ stage: "reading", processed: 0, total: 100, percent: 0 });

  const unlisten = listenProgress((progress) => {
    const parsing = { stage: "parsing", ...progress } as const;
    setPm2Progress(parsing);
    setMongoProgress(parsing);
    if (nginxSeq === nginxRequestSeq) setNginxProgress(parsing);
  });
  try {
    const t0 = performance.now();
    const request: ImportRequest = {
      paths,
      append: uploadMode === "append",
      pm2: pm2Options,
      mongo: mongoStore.getState().filters,
      nginx: nginxStore.getState().filters,
    };
    const res = await invoke<ImportReport>("import_files", { request });
    const invokeMs = performance.now() - t0;

    const t1 = performance.now();
    let pm2Matched = 0;
    let mongoTotalLines = 0;
    let mongoSlowQueries = 0;

    const pm2Files: File[] = [];
    const mongoFiles: File[] = [];
    const nginxFiles: File[] = [];

    for (const f of res.files) {
      const fileObj = new File([], f.name);
      Object.defineProperty(fileObj, "size", { value: f.size, writable: false });
      if (f.kind === "mongo") {
        mongoFiles.push(fileObj);
      } else if (f.kind === "nginx") {
        nginxFiles.push(fileObj);
      } else {
        pm2Files.push(fileObj);
      }
    }

    // Both payloads travel over the loopback server, so fetch them together.
    const [pm2Result, mongoReport, nginxResult] = await Promise.all([
      readPayload<AggregatedResult>(res.pm2),
      readPayload<MongoReport>(res.mongo),
      readPayload<NginxResult>(res.nginx),
    ]);

    if (nginxSeq === nginxRequestSeq) {
      if (nginxResult) {
        nativeNginxActive = true;
        setNginxResult(nginxResult);
        if (uploadMode === "append") appendNginxFiles(nginxFiles);
        else setNginxFiles(nginxFiles);
        setNginxProgress({ stage: "complete", processed: 100, total: 100, percent: 100 });
        window.__NGINX_BENCH__ = {
          at: new Date().toISOString(),
          source: "native",
          fileName: nginxFiles.map((file) => file.name).join(", "),
          fileBytes: nginxFiles.reduce((sum, file) => sum + file.size, 0),
          parseWallMs: res.wallMs,
          requestCount: nginxResult.summary.count,
          endpointCount: nginxResult.endpointCount,
          reaggTimes: [],
        };
      }
      setNginxParsing(false);
    }

    if (pm2Result) {
      nativePm2Active = true;
      const result = restoreApiKeys(pm2Result);
      pm2Matched = result.summary.matched;
      if (pm2Seq === pm2RequestSeq) {
        if (uploadMode === "replace") setDateFilter("all");
        setPm2Result(result);
        if (uploadMode === "append") appendPm2Files(pm2Files);
        else setPm2Files(pm2Files);
      }
      setPm2Progress({ stage: "complete", processed: 100, total: 100, percent: 100 });
      setPm2Parsing(false);
    } else {
      setPm2Parsing(false);
    }

    if (mongoReport) {
      nativeMongoActive = true;
      const parsed = finishMongoReport(mongoReport);
      mongoTotalLines = parsed.totalLines;
      mongoSlowQueries = parsed.summary.count;
      if (mongoSeq === mongoRequestSeq) {
        setMongoResult(parsed);
        if (uploadMode === "append") appendMongoFiles(mongoFiles);
        else setMongoFiles(mongoFiles);
      }
      const w = window;
      if (!w.__MONGO_BENCH__) {
        w.__MONGO_BENCH__ = {
          at: new Date().toISOString(),
          source: "native",
          parseWallMs: 0,
          ...mongoBenchCounts(null),
          reaggTimes: [],
        };
      }
      Object.assign(w.__MONGO_BENCH__, {
        parseWallMs: res.wallMs,
        ...mongoBenchCounts(parsed),
      });
      setMongoProgress({ stage: "complete", processed: 100, total: 100, percent: 100 });
      setMongoParsing(false);
    } else {
      setMongoParsing(false);
    }

    const assembleMs = performance.now() - t1;

    // Tab switching
    const populatedModes = [
      res.pm2 ? "pm2" : null,
      res.mongo ? "mongo" : null,
      res.nginx ? "nginx" : null,
    ].filter(Boolean);
    if (populatedModes.length > 1) {
      if (!populatedModes.includes(appModeStore.getState().mode)) {
        setMode(res.nginx ? "nginx" : res.mongo ? "mongo" : "pm2");
      }
    } else if (res.nginx && nginxSeq === nginxRequestSeq) {
      setMode("nginx");
    } else if (res.mongo) {
      setMode("mongo");
    } else if (res.pm2) {
      setMode("pm2");
    }

    const mode = appModeStore.getState().mode;
    await waitForFirstPaint(
      mode === "nginx"
        ? '[data-testid="nginx-kpi-row"]'
        : mode === "mongo"
          ? '[data-testid="mongo-kpi-row"]'
          : '[data-testid="kpi-row"]',
    );
    const readyMs = performance.now() - startedAt;
    const nativeMs = res.wallMs;
    if (nginxResult && nginxSeq === nginxRequestSeq) {
      showNginxToast(
        `UI ready in ${sec(readyMs)} · ${formatNum(nginxResult.summary.count)} Nginx requests (native ${sec(nativeMs)})`,
      );
    }

    console.info(
      `[native] ui ready in ${readyMs.toFixed(0)}ms (invoke ${invokeMs.toFixed(0)}ms, assemble ${assembleMs.toFixed(0)}ms, native ${nativeMs.toFixed(0)}ms)`,
    );

    if (res.pm2 && res.mongo) {
      const msg = `UI ready in ${sec(readyMs)} · ${formatNum(pm2Matched)} requests + ${formatNum(mongoTotalLines)} MongoDB lines (both tabs populated)`;
      showPm2Toast(msg);
      showMongoToast(msg);
    } else if (res.mongo) {
      showMongoToast(
        `UI ready in ${sec(readyMs)} · ${formatNum(mongoTotalLines)} lines (${formatNum(mongoSlowQueries)} slow, native ${sec(nativeMs)})`,
      );
    } else if (res.pm2) {
      showPm2Toast(
        `UI ready in ${sec(readyMs)} · ${formatNum(pm2Matched)} requests (native ${sec(nativeMs)})`,
      );
    }
    if (res.unread.length > 0) {
      const message = unreadMessage(res.unread);
      showPm2Toast(message);
      showMongoToast(message);
      showNginxToast(message);
    }
  } catch (err) {
    setPm2Parsing(false);
    setMongoParsing(false);
    if (nginxSeq !== nginxRequestSeq) return;
    if (nginxSeq === nginxRequestSeq) setNginxParsing(false);
    const message = err instanceof Error ? err.message : String(err);
    if (uploadMode === "replace") {
      const active = await invoke<boolean>("nginx_engine_active");
      if (nginxSeq !== nginxRequestSeq) return;
      nativeNginxActive = active;
      if (!active) setNginxResult(null);
    }
    setPm2Error(message);
    setMongoError(message);
    if (nginxSeq === nginxRequestSeq) setNginxError(message);
    showPm2Toast(message);
    throw err;
  } finally {
    unlisten();
  }
}

if (isDesktop()) {
  onPathsDropped((paths) => {
    if (paths.length > 0) void handleNativePathsUpload(paths, "replace");
  });
}

// Automation hook for scripts/bench/bench_native.mjs. It is inert unless the
// benchmark harness opts in via localStorage, so normal runs never see it.
if (isDesktop() && localStorage.getItem("pm2-native-bench") === "1") {
  window.__nativeUpload = (paths: string[]) => handleNativePathsUpload(paths, "replace");
}
