import NginxParserWorker from "../workers/nginxParserWorker.ts?worker";
import type {
  NginxInput,
  NginxWorkerMessage,
  NginxWorkerResponse,
} from "../workers/nginxParserWorker";
import type { NginxFilters, NginxQuery, NginxResult } from "../nginx/types";
import type { NginxSelection, NginxSource } from "../store/nginxStore";
import { nginxStore } from "../store/nginxStore";
import { formatNum } from "../utils/format";
import { isDesktop } from "../utils/platform";
import { createLatest } from "../utils/latest";
import {
  cancelNginxNative,
  clearNginxNative,
  isNativeNginxActive,
  parseNginxTextNative,
  reaggregateNginxNative,
  queryNginxNative,
} from "../services/nativeBridge";

export type NginxBench = {
  at: string;
  source: string;
  fileName: string;
  fileBytes: number;
  parseWallMs: number;
  requestCount: number;
  endpointCount: number;
  reaggTimes: number[];
  lastReaggMs?: number;
};

declare global {
  interface Window {
    __NGINX_BENCH__?: NginxBench;
  }
}

const {
  setWorkerReady,
  setParsing,
  setProgress,
  setResult,
  setError,
  showToast,
  clearAnalysis,
  setSourceFiles,
  appendSourceFiles,
  setSourcePaste,
  setFilters,
  resetFilters,
  select,
} = nginxStore.getState();
const pending = new Map<
  number,
  { resolve: (result: NginxResult | null) => void; reject: (error: Error) => void }
>();
let worker: Worker | null = null;
let sequence = 0;
let uploadGeneration = 0;
let querySequence = 0;

export function getNginxUploadGeneration(): number {
  return uploadGeneration;
}

function getWorker(): Worker {
  if (worker) return worker;
  worker = new NginxParserWorker();
  worker.onmessage = ({ data }: MessageEvent<NginxWorkerResponse>) => {
    if (data.type === "READY") {
      setWorkerReady(true);
      return;
    }
    if (data.type === "SAMPLE") return;
    const operation = pending.get(data.id);
    if (data.id < 0) {
      if (data.type === "ERROR") operation?.reject(new Error(data.message));
      else operation?.resolve(data.type === "RESULT" ? data.payload : null);
      pending.delete(data.id);
      return;
    }
    if (data.id !== sequence) {
      if (data.type !== "PROGRESS") {
        operation?.resolve(null);
        pending.delete(data.id);
      }
      return;
    }
    if (data.type === "PROGRESS") setProgress(data.payload);
    else if (data.type === "RESULT") {
      setResult(data.payload);
      setParsing(false);
      setProgress({ stage: "complete", processed: 100, total: 100, percent: 100 });
      operation?.resolve(data.payload);
      pending.delete(data.id);
    } else if (data.type === "ERROR") {
      setError(data.message);
      setParsing(false);
      showToast(data.message);
      operation?.reject(new Error(data.message));
      pending.delete(data.id);
    } else {
      operation?.resolve(null);
      pending.delete(data.id);
    }
  };
  worker.onerror = (error) => {
    const message = error.message || "Nginx worker failed";
    setParsing(false);
    setError(message);
    showToast(message);
    for (const operation of pending.values()) operation.reject(new Error(message));
    pending.clear();
    worker?.terminate();
    worker = null;
    setWorkerReady(false);
  };
  return worker;
}

function run(
  message: Exclude<NginxWorkerMessage, { type: "WARM_UP" }>,
  transfer: Transferable[] = [],
): Promise<NginxResult | null> {
  return new Promise((resolve, reject) => {
    pending.set(message.id, { resolve, reject });
    getWorker().postMessage(message, transfer);
  });
}

async function parseInputs(
  inputs: NginxInput[],
  sources: NginxSource[],
  mode: "replace" | "append",
  source: string,
): Promise<void> {
  if (!inputs.length) return;
  const id = ++sequence;
  const t0 = performance.now();
  if (isDesktop() && isNativeNginxActive()) await clearNginxNative();
  if (id !== sequence) return;
  if (mode === "replace") clearAnalysis();
  setParsing(true);
  setError(null);
  setProgress({ stage: "parsing", processed: 0, total: 100, percent: 0 });
  const filters = nginxStore.getState().filters;
  const result = await run(
    { type: "PARSE", id, inputs, filters, append: mode === "append" },
    inputs.flatMap((input) => (input.kind === "buffer" ? [input.buffer] : [])),
  );
  await completeImport(id, result, sources, mode, source, t0, filters);
}

async function completeImport(
  id: number,
  result: NginxResult | null,
  sources: NginxSource[],
  mode: "replace" | "append",
  source: string,
  t0: number,
  filters: NginxFilters,
): Promise<void> {
  if (!result || id !== sequence) return;
  if (source === "paste") setSourcePaste();
  else if (mode === "append") appendSourceFiles(sources);
  else setSourceFiles(sources);
  const ms = Math.round(performance.now() - t0);
  window.__NGINX_BENCH__ = {
    at: new Date().toISOString(),
    source,
    fileName: sources.length === 1 ? sources[0]!.name : `${sources.length} files`,
    fileBytes: sources.reduce((sum, item) => sum + item.size, 0),
    parseWallMs: ms,
    requestCount: result.summary.count,
    endpointCount: result.endpointCount,
    reaggTimes: [],
  };
  showToast(`Parsed ${formatNum(result.summary.count)} Nginx requests in ${ms}ms`);
  if (JSON.stringify(filters) !== JSON.stringify(nginxStore.getState().filters))
    await reaggregateNginx();
}

export function parseNginxFiles(
  files: File[],
  uploadMode: "replace" | "append" = "replace",
): Promise<void> {
  return parseInputs(
    files.map((file) => ({ kind: "file", file })),
    files.map((file) => ({ name: file.name, size: file.size })),
    uploadMode,
    "files",
  );
}

export function parseNginxBuffer(
  buffer: ArrayBuffer,
  name: string,
  bytes: number,
  uploadMode: "replace" | "append" = "replace",
): Promise<void> {
  return parseNginxBuffers([{ buffer, name, size: bytes }], uploadMode);
}

export function parseNginxBuffers(
  buffers: { buffer: ArrayBuffer; name: string; size: number }[],
  uploadMode: "replace" | "append" = "replace",
): Promise<void> {
  return parseInputs(
    buffers.map((item) => ({ kind: "buffer", ...item })),
    buffers.map((item) => ({ name: item.name, size: item.size })),
    uploadMode,
    "buffer",
  );
}

export function parseNginxText(text: string): Promise<void> {
  if (isDesktop()) return parseNginxTextNative(text);
  const bytes = new TextEncoder().encode(text);
  return parseInputs(
    [{ kind: "buffer", buffer: bytes.buffer, name: "Pasted Nginx logs", size: bytes.byteLength }],
    [{ name: "Pasted Nginx logs", size: bytes.byteLength }],
    "replace",
    "paste",
  );
}

let streamSession: {
  id: number;
  t0: number;
  mode: "replace" | "append";
  sources: NginxSource[];
} | null = null;

/**
 * Opens a streamed import: logs are parsed chunk by chunk while they decode. Messages
 * are posted synchronously so the worker sees them in call order.
 */
export function startNginxStreams(mode: "replace" | "append"): void {
  const id = ++sequence;
  if (isDesktop() && isNativeNginxActive()) void clearNginxNative();
  if (mode === "replace") clearAnalysis();
  setParsing(true);
  setError(null);
  setProgress({ stage: "parsing", processed: 0, total: 100, percent: 0 });
  streamSession = { id, t0: performance.now(), mode, sources: [] };
  getWorker().postMessage({
    type: "STREAMS_START",
    id,
    append: mode === "append",
  } satisfies NginxWorkerMessage);
}

/** `source.size` may be a hint; the caller corrects it before closing the stream. */
export function openNginxStream(streamId: number, source: NginxSource): void {
  if (!streamSession) return;
  streamSession.sources.push(source);
  getWorker().postMessage({
    type: "STREAM_OPEN",
    id: streamSession.id,
    streamId,
    size: source.size,
  } satisfies NginxWorkerMessage);
}

/** Transfers `buffer`, the stream's next bytes in order. */
export function pushNginxChunk(streamId: number, buffer: ArrayBuffer): void {
  if (!streamSession) return;
  getWorker().postMessage(
    { type: "STREAM_CHUNK", id: streamSession.id, streamId, buffer } satisfies NginxWorkerMessage,
    [buffer],
  );
}

export function closeNginxStream(streamId: number): void {
  if (!streamSession) return;
  getWorker().postMessage({
    type: "STREAM_CLOSE",
    id: streamSession.id,
    streamId,
  } satisfies NginxWorkerMessage);
}

export async function finishNginxStreams(): Promise<void> {
  const session = streamSession;
  if (!session) return;
  streamSession = null;
  const filters = nginxStore.getState().filters;
  const result = await run({ type: "STREAMS_FINISH", id: session.id, filters });
  await completeImport(
    session.id,
    result,
    session.sources,
    session.mode,
    "stream",
    session.t0,
    filters,
  );
}

export async function reaggregateNginx(): Promise<void> {
  if (nginxStore.getState().isParsing || !nginxStore.getState().hasData) return;
  const id = ++sequence;
  const t0 = performance.now();
  setError(null);
  if (isDesktop() && isNativeNginxActive()) await reaggregateNginxNative();
  else await run({ type: "REAGGREGATE", id, filters: nginxStore.getState().filters });
  if (id !== sequence) return;
  const ms = Math.round(performance.now() - t0);
  const bench = window.__NGINX_BENCH__;
  if (bench) {
    bench.lastReaggMs = ms;
    bench.reaggTimes.push(ms);
  }
}

export function filterNginx(patch: Partial<NginxFilters>): void {
  // Endpoints have other names under another grouping.
  if (patch.normalizeMode) {
    select(null);
    patch = {
      ...patch,
      focus: nginxStore.getState().filters.focus.filter(({ field }) => field !== "endpoint"),
    };
  }
  setFilters(patch);
  void reaggregateNginx();
}

export function resetNginxFilters(): void {
  resetFilters();
  void reaggregateNginx();
}

/** A report beside the dashboard's own, or null when a newer import or filter overtook it. */
export async function queryNginx(query: NginxQuery): Promise<NginxResult | null> {
  if (isDesktop() && isNativeNginxActive()) return queryNginxNative(query);
  return run({ type: "QUERY", id: --querySequence, query });
}

const latestDetail = createLatest<NginxResult | null>();

/** The requests of one endpoint, client, status and so on, within the dashboard's filters. */
export function fetchNginxDetail(
  { focus, status }: NginxSelection,
  requestSort: "time" | "duration",
): Promise<NginxResult | null> {
  return latestDetail(() => {
    const { filters, result } = nginxStore.getState();
    return queryNginx({
      ...filters,
      ...(status === undefined ? {} : { statusCode: status, statusFamily: "all" }),
      focus: focus ? [...filters.focus, focus] : filters.focus,
      sortKey: "count",
      sortDir: "desc",
      topN: 50,
      sourceSort: "count",
      requests: 50,
      requestSort,
      fineMinutes: result?.fineMinutes ?? 0,
    });
  });
}

export function cancelNginx(): void {
  uploadGeneration++;
  const id = ++sequence;
  worker?.postMessage({ type: "CANCEL", id } satisfies NginxWorkerMessage);
  for (const operation of pending.values()) operation.resolve(null);
  pending.clear();
  if (isDesktop()) cancelNginxNative();
  setParsing(false);
  setProgress(null);
}

export function clearNginx(): void {
  cancelNginx();
  worker?.postMessage({ type: "CLEAR", id: ++sequence } satisfies NginxWorkerMessage);
  if (isDesktop()) void clearNginxNative();
  clearAnalysis();
}

/** Gets the parser ready for the first import, like `warmUpPm2`. */
export function warmUpNginx(): Promise<NginxResult> {
  const sampleOnly = isDesktop();
  const target = sampleOnly ? new NginxParserWorker() : getWorker();
  const { filters } = nginxStore.getState();
  target.postMessage({ type: "WARM_UP", filters, sampleOnly } satisfies NginxWorkerMessage);
  return new Promise((resolve) => {
    target.addEventListener("message", ({ data }: MessageEvent<NginxWorkerResponse>) => {
      if (data.type !== "SAMPLE") return;
      resolve(data.payload);
      if (sampleOnly) target.terminate();
    });
  });
}
