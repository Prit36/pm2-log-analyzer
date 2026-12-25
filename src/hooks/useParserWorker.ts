import type {
  ParsePerfStages,
  ReaggPerfStages,
  WorkerMessage,
  WorkerResponse,
} from "../workers/logParserWorker";
import LogParserWorker from "../workers/logParserWorker.ts?worker";
import { analysisStore, workerParseOptions } from "../store/analysisStore";
import { formatNum } from "../utils/format";
import { isDesktop } from "../utils/platform";
import { createLatest } from "../utils/latest";
import { apiFromColumns } from "../wasm/decodePartial";
import type { AggregatedResult, EndpointDetail, EndpointTimeline } from "../parser";
import {
  cancelNative,
  clearNative,
  endpointDetailNative,
  endpointTimelineNative,
  parseTextNative,
  reaggregatePm2Native,
} from "../services/nativeBridge";

type Pm2Bench = {
  at: string;
  source: string;
  fileName?: string;
  fileBytes?: number;
  parseWallMs?: number;
  matched?: number;
  unmatched?: number;
  apiEndpoints?: number;
  cronJobs?: number;
  p95Ms?: number;
  crossOriginIsolated?: boolean;
  workerWasmHeapMB?: number;
  stages?: ParsePerfStages;
  reaggTimes: number[];
  reaggStages: ReaggPerfStages[];
  lastReaggMs?: number;
};

declare global {
  interface Window {
    __PM2_BENCH__?: Pm2Bench;
  }
}

function ensureBench(partial?: Partial<Pm2Bench>): Pm2Bench {
  const w = window;
  if (!w.__PM2_BENCH__) {
    w.__PM2_BENCH__ = {
      at: new Date().toISOString(),
      source: "unknown",
      reaggTimes: [],
      reaggStages: [],
    };
  }
  if (partial) Object.assign(w.__PM2_BENCH__, partial);
  return w.__PM2_BENCH__;
}

function createBenchForParse(source: Pm2Bench["source"], fileName?: string, fileBytes?: number) {
  const partial: Partial<Pm2Bench> = {
    at: new Date().toISOString(),
    source,
    crossOriginIsolated: window.crossOriginIsolated,
    reaggTimes: [],
    reaggStages: [],
    parseWallMs: 0,
    workerWasmHeapMB: 0,
  };
  if (fileName !== undefined) partial.fileName = fileName;
  if (fileBytes !== undefined) partial.fileBytes = fileBytes;
  ensureBench(partial);
}

function finalizeBench(parseWallMs: number) {
  const result = analysisStore.getState().result;
  ensureBench({
    parseWallMs,
    matched: result?.summary.matched ?? 0,
    unmatched: result?.summary.unmatched ?? 0,
    apiEndpoints: result?.api.length ?? 0,
    cronJobs: result?.cron.length ?? 0,
    p95Ms: result?.summary.p95Ms ?? 0,
  });
  return result;
}

const { clearAnalysis, setError, setParsing, setProgress, setResult, setWorkerReady, showToast } =
  analysisStore.getState();

let worker: Worker | null = null;
let resolveFn: (() => void) | null = null;
let rejectFn: ((reason: Error) => void) | null = null;

/** Endpoint timeline requests in flight, by request id. */
const timelineRequests = new Map<
  number,
  { resolve: (timeline: EndpointTimeline) => void; reject: (reason: Error) => void }
>();
let nextTimelineId = 0;
/** Endpoint detail requests in flight, by request id. */
const detailRequests = new Map<
  number,
  { resolve: (detail: EndpointDetail) => void; reject: (reason: Error) => void }
>();
let nextDetailId = 0;

function handlePerfMessage(payload: ParsePerfStages | ReaggPerfStages) {
  const b = ensureBench();
  if (payload.kind === "reagg") b.reaggStages = [...(b.reaggStages ?? []), payload];
  else b.stages = payload;
}

function handleResultMessage(payload: WorkerResponse & { type: "RESULT" }) {
  const { apiColumns, ...rest } = payload.payload;
  setResult({ ...rest, api: apiFromColumns(apiColumns) });
  if (analysisStore.getState().isParsing) {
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

const workerHandlers = {
  PROGRESS: (msg: WorkerResponse) => {
    // SAFETY: handler invoked only for matching type
    setProgress((msg as Extract<WorkerResponse, { type: "PROGRESS" }>).payload);
  },
  PERF: (msg: WorkerResponse) => {
    // SAFETY: payload kind checked inside handlePerfMessage
    handlePerfMessage((msg as Extract<WorkerResponse, { type: "PERF" }>).payload);
  },
  RESULT: (msg: WorkerResponse) => {
    // SAFETY: RESULT payload is AggregatedResult
    handleResultMessage(msg as Extract<WorkerResponse, { type: "RESULT" }>);
  },
  ERROR: (msg: WorkerResponse) => {
    // SAFETY: ERROR payload always has message
    handleErrorMessage((msg as Extract<WorkerResponse, { type: "ERROR" }>).payload);
  },
  ENDPOINT_TIMELINE: (msg: WorkerResponse) => {
    // SAFETY: handler invoked only for matching type
    const { id, timeline, error } = (msg as Extract<WorkerResponse, { type: "ENDPOINT_TIMELINE" }>)
      .payload;
    const request = timelineRequests.get(id);
    timelineRequests.delete(id);
    if (timeline) request?.resolve(timeline);
    else request?.reject(new Error(error ?? "Timeline unavailable"));
  },
  ENDPOINT_DETAIL: (msg: WorkerResponse) => {
    // SAFETY: handler invoked only for matching type
    const { id, detail, error } = (msg as Extract<WorkerResponse, { type: "ENDPOINT_DETAIL" }>)
      .payload;
    const request = detailRequests.get(id);
    detailRequests.delete(id);
    if (detail) request?.resolve(detail);
    else request?.reject(new Error(error ?? "Endpoint detail unavailable"));
  },
  DONE: (msg: WorkerResponse) => {
    // SAFETY: DONE payload optional workerWasmHeapMB
    const p = (msg as Extract<WorkerResponse, { type: "DONE" }>).payload;
    if (p?.workerWasmHeapMB != null) ensureBench({ workerWasmHeapMB: p.workerWasmHeapMB });
  },
} satisfies Record<Exclude<WorkerResponse["type"], "SAMPLE">, (msg: WorkerResponse) => void>;

export function getOrCreateWorker(): Worker {
  if (worker) return worker;
  worker = new LogParserWorker();

  worker.onmessage = (e: MessageEvent<WorkerResponse>) => {
    const msg = e.data;
    // SAFETY: msg.type is a valid WorkerResponse discriminator — handler map is exhaustive
    const handler = workerHandlers[msg.type as keyof typeof workerHandlers];
    if (handler) {
      // SAFETY: handler signature matches WorkerResponse union
      const typedHandler = handler as (m: WorkerResponse) => void;
      typedHandler(msg);
    }
  };

  worker.onerror = (err) => {
    const message = err.message || "Worker error";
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

export function runParse(message: WorkerMessage, transfer?: Transferable[]): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const w = getOrCreateWorker();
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

export function runReagg(message: WorkerMessage): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const w = getOrCreateWorker();
    setError(null);
    resolveFn = resolve;
    rejectFn = reject;
    w.postMessage(message);
  });
}

/** Spin up the shard pool before an import needs it. */
export function prewarmPm2Streams(): void {
  getOrCreateWorker().postMessage({ type: "STREAMS_PREWARM" } satisfies WorkerMessage);
}

let streamStartedAt = 0;

/** Open a streamed import; previous results stay visible until it finishes. */
export function startPm2Streams(): void {
  createBenchForParse("stream");
  streamStartedAt = performance.now();
  getOrCreateWorker().postMessage({ type: "STREAMS_START" } satisfies WorkerMessage);
}

/**
 * Lines starting in `[start, end)` of a `fileSize`-byte file; `order` sorts files by upload
 * order and `sizeHint` is the expected byte count, used to balance shards. A `spread`
 * stream (pushed from offset 0 in order) has its chunks parsed across all shards.
 */
export function openPm2Stream(
  streamId: number,
  order: number[],
  start: number,
  end: number,
  fileSize: number,
  sizeHint = end - start,
  spread = false,
  recycle?: MessagePort,
): void {
  getOrCreateWorker().postMessage(
    {
      type: "STREAM_OPEN",
      payload: { streamId, order, start, end, fileSize, sizeHint, spread, recycle },
    } satisfies WorkerMessage,
    recycle ? [recycle] : [],
  );
}

/** Transfers `buffer`, which holds the stream's bytes from file offset `offset`. */
export function pushPm2Chunk(streamId: number, offset: number, buffer: ArrayBuffer): void {
  getOrCreateWorker().postMessage(
    { type: "STREAM_CHUNK", payload: { streamId, offset, buffer } } satisfies WorkerMessage,
    [buffer],
  );
}

export function closePm2Stream(streamId: number): void {
  getOrCreateWorker().postMessage({
    type: "STREAM_CLOSE",
    payload: { streamId },
  } satisfies WorkerMessage);
}

export async function finishPm2Streams(
  fileName: string,
  fileBytes: number,
  fileCount: number,
): Promise<void> {
  ensureBench({ fileName, fileBytes });
  const options = workerParseOptions(analysisStore.getState().filters);
  await runParse({ type: "STREAMS_FINISH", payload: { options } });
  const ms = Math.round(performance.now() - streamStartedAt);
  const result = finalizeBench(ms);
  showToast(
    fileCount > 1
      ? `Parsed ${formatNum(result?.summary.matched ?? 0)} requests across ${fileCount} files in ${ms}ms`
      : `Parsed ${formatNum(result?.summary.matched ?? 0)} requests in ${ms}ms`,
  );
}

export async function parseFile(file: File): Promise<void> {
  const options = workerParseOptions(analysisStore.getState().filters);
  createBenchForParse("file", file.name, file.size);
  const t0 = performance.now();
  await runParse({ type: "PARSE_FILE", payload: { file, options } });
  const ms = Math.round(performance.now() - t0);
  const result = finalizeBench(ms);
  showToast(`Parsed ${formatNum(result?.summary.matched ?? 0)} requests in ${ms}ms`);
}

export async function parseFiles(files: File[]): Promise<void> {
  if (files.length === 0) return;
  if (files.length === 1) return parseFile(files[0]!);
  const totalBytes = files.reduce((acc, f) => acc + f.size, 0);
  const options = workerParseOptions(analysisStore.getState().filters);
  createBenchForParse("files", `${files.length} files`, totalBytes);
  const t0 = performance.now();
  await runParse({ type: "PARSE_FILES", payload: { files, options } });
  const ms = Math.round(performance.now() - t0);
  const result = finalizeBench(ms);
  showToast(
    `Parsed ${formatNum(result?.summary.matched ?? 0)} requests across ${files.length} files in ${ms}ms`,
  );
}

export async function parseText(text: string): Promise<void> {
  if (isDesktop()) return parseTextNative("pm2", text);
  const options = workerParseOptions(analysisStore.getState().filters);
  createBenchForParse("text");
  const t0 = performance.now();
  await runParse({ type: "PARSE_TEXT", payload: { text, options } });
  const ms = Math.round(performance.now() - t0);
  const result = finalizeBench(ms);
  showToast(`Parsed ${formatNum(result?.summary.matched ?? 0)} requests in ${ms}ms`);
}

export async function reaggregate(): Promise<void> {
  const t0 = performance.now();
  if (isDesktop()) {
    await reaggregatePm2Native();
  } else {
    const options = workerParseOptions(analysisStore.getState().filters);
    await runReagg({ type: "REAGGREGATE", payload: { options } });
  }
  const ms = Math.round(performance.now() - t0);
  const b = ensureBench();
  b.lastReaggMs = ms;
  b.reaggTimes = [...(b.reaggTimes ?? []), ms];
}

/** One endpoint's requests over time, under the current filters. */
function requestTimeline(method: string, path: string): Promise<EndpointTimeline> {
  if (isDesktop()) return endpointTimelineNative(method, path);
  const options = workerParseOptions(analysisStore.getState().filters);
  const id = ++nextTimelineId;
  return new Promise((resolve, reject) => {
    timelineRequests.set(id, { resolve, reject });
    getOrCreateWorker().postMessage({
      type: "ENDPOINT_TIMELINE",
      payload: { id, options, method, path },
    } satisfies WorkerMessage);
  });
}

const latestTimeline = createLatest<EndpointTimeline>();

/** One endpoint's days and hours under the current filters; null when a newer request took over. */
export function fetchEndpointTimeline(
  method: string,
  path: string,
): Promise<EndpointTimeline | null> {
  return latestTimeline(() => requestTimeline(method, path));
}

/** Everything stored about one endpoint under the current filters, for its export. */
export function fetchEndpointDetail(method: string, path: string): Promise<EndpointDetail> {
  if (isDesktop()) return endpointDetailNative(method, path);
  const options = workerParseOptions(analysisStore.getState().filters);
  const id = ++nextDetailId;
  return new Promise((resolve, reject) => {
    detailRequests.set(id, { resolve, reject });
    getOrCreateWorker().postMessage({
      type: "ENDPOINT_DETAIL",
      payload: { id, options, method, path },
    } satisfies WorkerMessage);
  });
}

export async function resetPm2Filters(): Promise<void> {
  analysisStore.getState().resetFilters();
  await reaggregate();
}

export function cancel(): void {
  if (isDesktop()) return cancelNative();
  worker?.postMessage({ type: "CANCEL" } satisfies WorkerMessage);
  setParsing(false);
}

export function clear(): void {
  if (isDesktop()) clearNative("pm2");
  worker?.postMessage({ type: "CLEAR" } satisfies WorkerMessage);
  clearAnalysis();
}

/**
 * Gets the parser ready for the first import. Gives the report of a made-up log, unless an
 * import arrives before it is there. The desktop app parses natively and needs only the report.
 */
export function warmUpPm2(): Promise<AggregatedResult> {
  const sampleOnly = isDesktop();
  const target = sampleOnly ? new LogParserWorker() : getOrCreateWorker();
  target.postMessage({ type: "WARM_UP", payload: { sampleOnly } } satisfies WorkerMessage);
  return new Promise((resolve) => {
    target.addEventListener("message", ({ data }: MessageEvent<WorkerResponse>) => {
      if (data.type !== "SAMPLE") return;
      const { apiColumns, ...rest } = data.payload;
      resolve({ ...rest, api: apiFromColumns(apiColumns) });
      if (sampleOnly) target.terminate();
    });
  });
}
