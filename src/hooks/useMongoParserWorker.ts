import type { MongoWorkerMessage, MongoWorkerResponse } from "../workers/mongoParserWorker";
import MongoParserWorker from "../workers/mongoParserWorker.ts?worker";
import { mongoStore } from "../store/mongoStore";
import { formatNum } from "../utils/format";
import { isDesktop } from "../utils/platform";
import { createLatest } from "../utils/latest";
import {
  clearNative,
  isNativeMongoActive,
  mongoBenchCounts,
  mongoDetailNative,
  mongoLineNative,
  mongoUserLogNative,
  reaggregateMongoNative,
} from "../services/nativeBridge";
import type {
  MongoAggregationResult,
  MongoDetail,
  MongoDetailKind,
  MongoFilters,
  MongoLogLine,
  MongoLogQuery,
  MongoUserLog,
} from "../mongo/types";

export type MongoBench = {
  at: string;
  source: string;
  fileName?: string | undefined;
  fileBytes?: number | undefined;
  parseWallMs: number;
  slowQueryCount: number;
  collscanCount: number;
  patternsCount: number;
  collectionsCount: number;
  p95DurationMs: number;
  reaggTimes: number[];
  lastReaggMs?: number | undefined;
};

declare global {
  interface Window {
    __MONGO_BENCH__?: MongoBench;
  }
}

function ensureMongoBench(partial?: Partial<MongoBench>): MongoBench {
  const w = window;
  if (!w.__MONGO_BENCH__) {
    w.__MONGO_BENCH__ = {
      at: new Date().toISOString(),
      source: "unknown",
      parseWallMs: 0,
      slowQueryCount: 0,
      collscanCount: 0,
      patternsCount: 0,
      collectionsCount: 0,
      p95DurationMs: 0,
      reaggTimes: [],
    };
  }
  if (partial) Object.assign(w.__MONGO_BENCH__, partial);
  return w.__MONGO_BENCH__;
}

const { clearAnalysis, setError, setParsing, setProgress, setResult, setWorkerReady, showToast } =
  mongoStore.getState();

let worker: Worker | null = null;
let resolveFn: (() => void) | null = null;
let rejectFn: ((reason: Error) => void) | null = null;

/** Requests waiting for their answer from the worker, by id. */
const details = new Map<number, (detail: MongoDetail | null) => void>();
const lines = new Map<number, (line: MongoLogLine | null) => void>();
const userLogs = new Map<number, (log: MongoUserLog | null) => void>();
let nextRequestId = 0;

function handleResultMessage(payload: Extract<MongoWorkerResponse, { type: "RESULT" }>) {
  setResult(payload.payload);
  if (mongoStore.getState().isParsing) {
    setProgress({ stage: "complete", processed: 100, total: 100, percent: 100 });
    setParsing(false);
  }
  resolveFn?.();
  resolveFn = null;
  rejectFn = null;
}

function handleErrorMessage(payload: { message: string }) {
  setError(payload.message);
  setParsing(false);
  showToast(payload.message);
  rejectFn?.(new Error(payload.message));
  resolveFn = null;
  rejectFn = null;
}

export function getOrCreateMongoWorker(): Worker {
  if (worker) return worker;
  worker = new MongoParserWorker();

  worker.onmessage = (e: MessageEvent<MongoWorkerResponse>) => {
    const msg = e.data;
    if (msg.type === "PROGRESS") {
      setProgress(msg.payload);
    } else if (msg.type === "RESULT") {
      handleResultMessage(msg);
    } else if (msg.type === "DETAIL") {
      details.get(msg.payload.id)?.(msg.payload.detail);
      details.delete(msg.payload.id);
    } else if (msg.type === "LINE") {
      lines.get(msg.payload.id)?.(msg.payload.line);
      lines.delete(msg.payload.id);
    } else if (msg.type === "USER_LOG") {
      userLogs.get(msg.payload.id)?.(msg.payload.log);
      userLogs.delete(msg.payload.id);
    } else if (msg.type === "ERROR") {
      handleErrorMessage(msg.payload);
    }
  };

  worker.onerror = (err) => {
    const message = err.message || "MongoDB Worker error";
    setError(message);
    setParsing(false);
    showToast(message);
    rejectFn?.(new Error(message));
    resolveFn = null;
    rejectFn = null;
  };

  setWorkerReady(true);
  return worker;
}

export function runMongoParse(
  message: MongoWorkerMessage,
  transfer?: Transferable[],
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const w = getOrCreateMongoWorker();
    setParsing(true);
    setError(null);
    setProgress({ stage: "parsing", processed: 0, total: 100, percent: 0 });
    resolveFn = resolve;
    rejectFn = reject;
    if (transfer && transfer.length > 0) {
      w.postMessage(message, transfer);
    } else {
      w.postMessage(message);
    }
  });
}

export function runMongoReagg(message: MongoWorkerMessage): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const w = getOrCreateMongoWorker();
    setError(null);
    resolveFn = resolve;
    rejectFn = reject;
    w.postMessage(message);
  });
}

export async function parseMongoFile(file: File): Promise<void> {
  const filters = mongoStore.getState().filters;
  ensureMongoBench({
    at: new Date().toISOString(),
    source: "file",
    fileName: file.name,
    fileBytes: file.size,
    parseWallMs: 0,
    reaggTimes: [],
  });
  const t0 = performance.now();
  await runMongoParse({ type: "PARSE_FILE", payload: { file, filters } });
  const ms = Math.round(performance.now() - t0);
  const result = mongoStore.getState().result;
  const counts = mongoBenchCounts(result);
  ensureMongoBench({
    parseWallMs: ms,
    ...counts,
  });
  showToast(
    `Parsed ${formatNum(counts.slowQueryCount)} slow queries (${formatNum(counts.collscanCount)} COLLSCANs) in ${ms}ms`,
  );
}

export async function parseMongoFiles(files: File[]): Promise<void> {
  if (files.length === 0) return;
  if (files.length === 1) return parseMongoFile(files[0]!);
  const filters = mongoStore.getState().filters;
  const totalBytes = files.reduce((acc, f) => acc + f.size, 0);
  ensureMongoBench({
    at: new Date().toISOString(),
    source: "files",
    fileName: `${files.length} files`,
    fileBytes: totalBytes,
    parseWallMs: 0,
    reaggTimes: [],
  });
  const t0 = performance.now();
  await runMongoParse({ type: "PARSE_FILES", payload: { files, filters } });
  const ms = Math.round(performance.now() - t0);
  const result = mongoStore.getState().result;
  const counts = mongoBenchCounts(result);
  ensureMongoBench({
    parseWallMs: ms,
    ...counts,
  });
  showToast(
    `Parsed ${formatNum(counts.slowQueryCount)} slow queries across ${files.length} files in ${ms}ms`,
  );
}

let streamStartedAt = 0;

/** Open a streamed import; previous results stay visible until it finishes. */
export function startMongoStreams(): void {
  streamStartedAt = performance.now();
  ensureMongoBench({
    at: new Date().toISOString(),
    source: "stream",
    parseWallMs: 0,
    reaggTimes: [],
  });
  getOrCreateMongoWorker().postMessage({ type: "STREAMS_START" } satisfies MongoWorkerMessage);
}

export function openMongoSource(sourceId: number, order: number[], recycle?: MessagePort): void {
  getOrCreateMongoWorker().postMessage(
    {
      type: "SOURCE_OPEN",
      payload: { sourceId, order, recycle },
    } satisfies MongoWorkerMessage,
    recycle ? [recycle] : [],
  );
}

/** Transfers `buffer`, which holds the source's next bytes. */
export function pushMongoChunk(sourceId: number, buffer: ArrayBuffer): void {
  getOrCreateMongoWorker().postMessage(
    { type: "SOURCE_CHUNK", payload: { sourceId, buffer } } satisfies MongoWorkerMessage,
    [buffer],
  );
}

/** A log that `failed` to decode is left out of the result. */
export function closeMongoSource(sourceId: number, failed = false): void {
  getOrCreateMongoWorker().postMessage({
    type: "SOURCE_CLOSE",
    payload: { sourceId, failed },
  } satisfies MongoWorkerMessage);
}

export async function finishMongoStreams(fileCount: number, fileBytes: number): Promise<void> {
  const filters = mongoStore.getState().filters;
  ensureMongoBench({ fileName: `${fileCount} files`, fileBytes });
  await runMongoParse({ type: "STREAMS_FINISH", payload: { filters } });
  const ms = Math.round(performance.now() - streamStartedAt);
  const result = mongoStore.getState().result;
  const counts = mongoBenchCounts(result);
  ensureMongoBench({
    parseWallMs: ms,
    ...counts,
  });
  showToast(
    fileCount > 1
      ? `Parsed ${formatNum(counts.slowQueryCount)} slow queries across ${fileCount} files in ${ms}ms`
      : `Parsed ${formatNum(counts.slowQueryCount)} slow queries in ${ms}ms`,
  );
}

export async function parseMongoText(text: string): Promise<void> {
  const filters = mongoStore.getState().filters;
  ensureMongoBench({
    at: new Date().toISOString(),
    source: "paste",
    fileBytes: text.length,
    parseWallMs: 0,
    reaggTimes: [],
  });
  const t0 = performance.now();
  await runMongoParse({ type: "PARSE_TEXT", payload: { text, filters } });
  const ms = Math.round(performance.now() - t0);
  const result = mongoStore.getState().result;
  const counts = mongoBenchCounts(result);
  ensureMongoBench({
    parseWallMs: ms,
    ...counts,
  });
  showToast(`Parsed ${formatNum(counts.slowQueryCount)} slow queries in ${ms}ms`);
}

export async function reaggregateMongo(): Promise<void> {
  const t0 = performance.now();
  if (isDesktop() && isNativeMongoActive()) {
    await reaggregateMongoNative();
  } else {
    const filters = mongoStore.getState().filters;
    await runMongoReagg({ type: "REAGGREGATE", payload: { filters } });
  }
  const ms = Math.round(performance.now() - t0);
  const bench = ensureMongoBench();
  bench.lastReaggMs = ms;
  bench.reaggTimes = [...bench.reaggTimes, ms];
}

/** Changes filters and recomputes the report with them. */
export function filterMongo(patch: Partial<MongoFilters>): void {
  mongoStore.getState().setFilters(patch);
  void reaggregateMongo();
}

export function resetMongoFilters(): void {
  mongoStore.getState().resetFilters();
  void reaggregateMongo();
}

const latestDetail = createLatest<MongoDetail | null>();
const latestLine = createLatest<MongoLogLine | null>();
const latestUserLog = createLatest<MongoUserLog | null>();

/** One shape, collection, client, user or index under the current filters. */
export function fetchMongoDetail(kind: MongoDetailKind, key: string): Promise<MongoDetail | null> {
  return latestDetail(() => {
    if (isDesktop() && isNativeMongoActive()) return mongoDetailNative(kind, key);
    const id = ++nextRequestId;
    const { filters } = mongoStore.getState();
    return new Promise((resolve) => {
      details.set(id, resolve);
      getOrCreateMongoWorker().postMessage({
        type: "DETAIL",
        payload: { id, filters, kind, key },
      } satisfies MongoWorkerMessage);
    });
  });
}

/** The log line of an operation (`row`) or of an event (`index`). */
export function fetchMongoLine(
  kind: "query" | "event",
  index: number,
): Promise<MongoLogLine | null> {
  return latestLine(() => {
    if (isDesktop() && isNativeMongoActive()) return mongoLineNative(kind, index);
    const id = ++nextRequestId;
    return new Promise((resolve) => {
      lines.set(id, resolve);
      getOrCreateMongoWorker().postMessage({
        type: "LINE",
        payload: { id, kind, index },
      } satisfies MongoWorkerMessage);
    });
  });
}

/** A page of what one user did under the current filters. */
export function fetchMongoUserLog(query: MongoLogQuery): Promise<MongoUserLog | null> {
  return latestUserLog(() => {
    if (isDesktop() && isNativeMongoActive()) return mongoUserLogNative(query);
    const id = ++nextRequestId;
    const { filters } = mongoStore.getState();
    return new Promise((resolve) => {
      userLogs.set(id, resolve);
      getOrCreateMongoWorker().postMessage({
        type: "USER_LOG",
        payload: { id, filters, query },
      } satisfies MongoWorkerMessage);
    });
  });
}

export function cancelMongo(): void {
  worker?.postMessage({ type: "CANCEL" } satisfies MongoWorkerMessage);
  setParsing(false);
}

export function clearMongo(): void {
  if (isDesktop() && isNativeMongoActive()) {
    void clearNative();
  }
  worker?.postMessage({ type: "CLEAR" } satisfies MongoWorkerMessage);
  clearAnalysis();
}

/** Gets the parser ready for the first import, like `warmUpPm2`. */
export function warmUpMongo(): Promise<MongoAggregationResult> {
  const sampleOnly = isDesktop();
  const target = sampleOnly ? new MongoParserWorker() : getOrCreateMongoWorker();
  target.postMessage({ type: "WARM_UP", payload: { sampleOnly } } satisfies MongoWorkerMessage);
  return new Promise((resolve) => {
    target.addEventListener("message", ({ data }: MessageEvent<MongoWorkerResponse>) => {
      if (data.type !== "SAMPLE") return;
      resolve(data.payload);
      if (sampleOnly) target.terminate();
    });
  });
}
