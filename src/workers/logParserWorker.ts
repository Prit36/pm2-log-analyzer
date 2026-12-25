import {
  aggregateCron,
  EndpointDetailMerge,
  finalizeDailyStats,
  finalizeHourlyStats,
  mergeDailyPartials,
  mergeHourlyPartials,
  mergeTimelineBuckets,
  type AggregatedResult,
  type CronEventCompact,
  type DaySummary,
  type EndpointDetail,
  type EndpointTimeline,
  type LogSummary,
  type NormalizeMode,
  type ParseOptions,
  EMPTY_RESULT,
  METHODS,
} from "../parser";
import {
  decodeCronWire,
  decodeDailyWire,
  decodeDatesWire,
  decodeEndpointDetailWire,
  decodeHourlyWire,
  decodeTimelineWire,
  decodeUnmatchedWire,
  apiColumnsFromMerge,
  EMPTY_API_COLUMNS,
  mergePm2Summary,
  type ApiColumns,
  methodsFromMask,
  normalizeModeCode,
} from "../wasm/decodePartial";
import { pm2Core, type Pm2Core } from "../wasm/pm2Core";
import type {
  ShardError,
  ShardChunkDone,
  ShardModeReady,
  ShardParsed,
  ShardPartial,
  ShardReady,
  ShardRequest,
  ShardStreamEnded,
  ShardTimeline,
  ShardTiming,
} from "./shardParserWorker";
import ShardWorkerCtor from "./shardParserWorker.ts?worker";

export type {
  AggregatedEndpoint,
  AggregatedResult,
  CronAggregated,
  CronSummary,
  LogMethod,
  LogSummary,
  NormalizeMode,
  ParseOptions,
  StatusFamily,
} from "../parser";
import { FEED_BYTES, freeChunk } from "../utils/wasmFeed";
import { sampleLog, warmUp } from "./sampleLogs";
import { reportShard } from "./shardReport";

/** Parse pipeline stages (max across parallel shards where noted). */
export type ParsePerfStages = {
  kind: "parse";
  wasmCompileMs: number;
  shardPoolInitMs: number;
  readMs: number;
  copyIngestMs: number;
  feedMs: number;
  endShardMs: number;
  metaWireMs: number;
  shardWallMaxMs: number;
  mergeMetaMs: number;
  shardReaggMaxMs: number;
  decodePartialsMs: number;
  finishApiMs: number;
  firstReaggMs: number;
  totalParseMs: number;
  shardCount: number;
};

export type ReaggPerfStages = {
  kind: "reagg";
  shardReaggMaxMs: number;
  decodePartialsMs: number;
  finishApiMs: number;
  totalMs: number;
};

export type WorkerMessage =
  /**
   * Get ready for the first import, while there is none. Answered by a SAMPLE, unless one
   * arrives; with `sampleOnly`, that is all it is for.
   */
  | { type: "WARM_UP"; payload: { sampleOnly: boolean } }
  | { type: "PARSE_FILE"; payload: { file: File; options: ParseOptions } }
  | { type: "PARSE_FILES"; payload: { files: File[]; options: ParseOptions } }
  | { type: "PARSE_TEXT"; payload: { text: string; options: ParseOptions } }
  /** Create the shard pool ahead of a streamed import without touching parsed data. */
  | { type: "STREAMS_PREWARM" }
  /** Start a streamed import: files arrive as streams while archives are still decoding. */
  | { type: "STREAMS_START" }
  | {
      type: "STREAM_OPEN";
      payload: {
        streamId: number;
        /** Upload order of the stream's bytes; cron events and samples follow it. */
        order: number[];
        start: number;
        end: number;
        fileSize: number;
        /** Expected bytes, for balancing shards when `end` is unbounded. */
        sizeHint: number;
        /**
         * Spread the stream over every shard: each chunk becomes its own sub-stream, so a
         * single large log is parsed in parallel while it is still being decoded.
         */
        spread?: boolean;
        /** Where chunk buffers go back to their decoder once a shard has copied them. */
        recycle?: MessagePort | undefined;
      };
    }
  | { type: "STREAM_CHUNK"; payload: { streamId: number; offset: number; buffer: ArrayBuffer } }
  | { type: "STREAM_CLOSE"; payload: { streamId: number } }
  | { type: "STREAMS_FINISH"; payload: { options: ParseOptions } }
  | { type: "REAGGREGATE"; payload: { options: ParseOptions } }
  /** One endpoint's requests over time; answered by an `ENDPOINT_TIMELINE` response. */
  | {
      type: "ENDPOINT_TIMELINE";
      payload: { id: number; options: ParseOptions; method: string; path: string };
    }
  /** Everything stored about one endpoint; answered by an `ENDPOINT_DETAIL` response. */
  | {
      type: "ENDPOINT_DETAIL";
      payload: { id: number; options: ParseOptions; method: string; path: string };
    }
  | { type: "CLEAR" }
  | { type: "CANCEL" };

/** A result as posted: API rows travel as columns, see `apiFromColumns`. */
export type WorkerResult = Omit<AggregatedResult, "api"> & { apiColumns: ApiColumns };

const EMPTY_WORKER_RESULT: WorkerResult = (({ api: _api, ...rest }) => ({
  ...rest,
  apiColumns: EMPTY_API_COLUMNS,
}))(EMPTY_RESULT);

/** Post a result, transferring the API columns' buffers. */
function postResult(result: WorkerResult, type: "RESULT" | "SAMPLE" = "RESULT") {
  const { methods, numbers, bins } = result.apiColumns;
  const transfer = methods.byteLength > 0 ? [methods.buffer, numbers.buffer, bins.buffer] : [];
  self.postMessage({ type, payload: result } satisfies WorkerResponse, { transfer });
}

export type WorkerResponse =
  | {
      type: "PROGRESS";
      payload: {
        stage: "reading" | "parsing" | "aggregating";
        processed: number;
        total: number;
        percent: number;
      };
    }
  | { type: "RESULT"; payload: WorkerResult }
  /** The report of a made-up log. */
  | { type: "SAMPLE"; payload: WorkerResult }
  | { type: "PERF"; payload: ParsePerfStages | ReaggPerfStages }
  | { type: "ERROR"; payload: { message: string } }
  | {
      type: "ENDPOINT_TIMELINE";
      payload: { id: number; timeline: EndpointTimeline | null; error?: string };
    }
  | {
      type: "ENDPOINT_DETAIL";
      payload: { id: number; detail: EndpointDetail | null; error?: string };
    }
  | {
      type: "DONE";
      /** Debug probe: total Wasm linear memory across shard workers (MB). */
      payload?: { workerWasmHeapMB?: number };
    };

let cancelled = false;
let epoch = 0;
let shardPool: Worker[] = [];
let wasmModule: WebAssembly.Module | null = null;
/** This thread's own instance, which merges the shard partials. */
let pm2: Pm2Core;
/** Whether an import used the whole pool, whose workers keep the Wasm memory it grew. */
let poolGrown = false;
/** Settles once the latest pool start has. */
let poolStart: Promise<unknown> = Promise.resolve();

let unmatchedCount = 0;
let unmatchedSample: string[] = [];
let cronEvents: CronEventCompact[] = [];
let methods: string[] = [];
let dates: string[] = [];
let dailyStats: DaySummary[] = [];
let activeShardCount = 0;
let hourlyStats = finalizeHourlyStats(mergeHourlyPartials([]));
let cachedSummary: { summary: LogSummary; methods: string[] } | null = null;

let lastParsePartial:
  | (Omit<
      ParsePerfStages,
      | "kind"
      | "firstReaggMs"
      | "shardReaggMaxMs"
      | "decodePartialsMs"
      | "finishApiMs"
      | "totalParseMs"
    > & { workerWasmHeapMB?: number; paths?: number })
  | null = null;
let parseWallOrigin = 0;

/** What an import shows first. */
const firstOptions = (normalizeMode: NormalizeMode): ParseOptions => ({
  normalizeMode,
  statusFamily: "all",
  minMs: 0,
  methodFilter: null,
  cronQuery: "",
  cronMinMs: 0,
  cronShowFailedOnly: false,
  dateFilter: null,
});

function poolSize(): number {
  const hc = globalThis.navigator?.hardwareConcurrency ?? 4;
  return Math.max(2, Math.min(4, hc));
}

function shardCountFor(fileSize: number): number {
  if (fileSize < 8 * 1024 * 1024) return 1;
  return poolSize();
}

function resetMeta() {
  unmatchedCount = 0;
  unmatchedSample = [];
  cronEvents = [];
  methods = [];
  dates = [];
  dailyStats = [];
  activeShardCount = 0;
  hourlyStats = finalizeHourlyStats(mergeHourlyPartials([]));
  cachedSummary = null;
}

function waitReady(worker: Worker): Promise<void> {
  return new Promise((resolve, reject) => {
    const onMsg = (e: MessageEvent<ShardReady | ShardError>) => {
      worker.removeEventListener("message", onMsg);
      if (e.data.type === "SHARD_ERROR") {
        reject(new Error(e.data.message));
        return;
      }
      if (e.data.type === "SHARD_READY") resolve();
    };
    worker.addEventListener("message", onMsg);
  });
}

type PoolStart = { wasmCompileMs: number; shardPoolInitMs: number };

/** One start at a time: a file can be dropped while the start at idle is still running. */
function ensureShardPool(n: number): Promise<PoolStart> {
  const started = poolStart.then(() => startShardPool(n));
  poolStart = started.catch(() => {});
  return started;
}

async function startShardPool(n: number): Promise<PoolStart> {
  let wasmCompileMs = 0;
  let shardPoolInitMs = 0;

  if (!wasmModule) {
    const t0 = performance.now();
    wasmModule = await pm2Core.compile();
    pm2 = await pm2Core.open();
    wasmCompileMs = performance.now() - t0;
  }
  // A small log runs on part of an unused pool; after a large import, a new worker frees memory.
  if (shardPool.length > n && poolGrown) {
    for (const w of shardPool) w.terminate();
    shardPool = [];
    poolGrown = false;
  }
  if (shardPool.length >= n) return { wasmCompileMs, shardPoolInitMs: 0 };

  // The workers there are stay, because one of them may be parsing a small log.
  const t1 = performance.now();
  const added = Array.from({ length: n - shardPool.length }, () => new ShardWorkerCtor());
  try {
    await Promise.all(
      added.map(async (w) => {
        const ready = waitReady(w);
        w.postMessage({ type: "INIT", module: wasmModule! } satisfies ShardRequest);
        await ready;
      }),
    );
  } catch (error) {
    for (const w of added) w.terminate();
    throw error;
  }
  shardPool.push(...added);
  shardPoolInitMs = performance.now() - t1;
  return { wasmCompileMs, shardPoolInitMs };
}

function clearShards(ep: number) {
  for (const w of shardPool) {
    w.postMessage({ type: "CLEAR", epoch: ep } satisfies ShardRequest);
  }
}

function runShardParsed(
  worker: Worker,
  req: Extract<ShardRequest, { type: "PARSE_SHARD" | "PARSE_BYTES" }>,
): Promise<ShardParsed> {
  return new Promise((resolve, reject) => {
    const onMsg = (e: MessageEvent<ShardParsed | ShardError>) => {
      const data = e.data;
      if (data.type !== "SHARD_PARSED" && data.type !== "SHARD_ERROR") return;
      worker.removeEventListener("message", onMsg);
      if (data.type === "SHARD_ERROR") {
        reject(new Error(data.message));
        return;
      }
      resolve(data);
    };
    worker.addEventListener("message", onMsg);
    if (req.type === "PARSE_BYTES") {
      worker.postMessage(req, [req.buf]);
    } else {
      worker.postMessage(req);
    }
  });
}

function runShardPartial(
  worker: Worker,
  req: Extract<ShardRequest, { type: "REAGGREGATE" }>,
): Promise<ShardPartial> {
  return new Promise((resolve, reject) => {
    const onMsg = (e: MessageEvent<ShardPartial | ShardError>) => {
      const data = e.data;
      if (data.type !== "SHARD_PARTIAL" && data.type !== "SHARD_ERROR") return;
      worker.removeEventListener("message", onMsg);
      if (data.type === "SHARD_ERROR") {
        reject(new Error(data.message));
        return;
      }
      resolve(data);
    };
    worker.addEventListener("message", onMsg);
    worker.postMessage(req);
  });
}

function runShardTimeline(
  worker: Worker,
  req: Extract<ShardRequest, { type: "ENDPOINT_TIMELINE" }>,
): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    const onMsg = (e: MessageEvent<ShardTimeline | ShardError>) => {
      const data = e.data;
      if (data.type === "SHARD_TIMELINE" && data.requestId !== req.requestId) return;
      if (data.type !== "SHARD_TIMELINE" && data.type !== "SHARD_ERROR") return;
      worker.removeEventListener("message", onMsg);
      if (data.type === "SHARD_ERROR") {
        reject(new Error(data.message));
        return;
      }
      resolve(data.wire);
    };
    worker.addEventListener("message", onMsg);
    worker.postMessage(req);
  });
}

let timelineRequestId = 0;

/** Every shard's days and hours for one endpoint, merged like the dashboard's. */
async function endpointTimeline(
  options: ParseOptions,
  method: string,
  path: string,
): Promise<EndpointTimeline> {
  const wires = await endpointWires(options, method, path, false);
  return mergeTimelineBuckets(wires.flatMap((wire) => decodeTimelineWire(new Uint8Array(wire))));
}

/** Every shard's buckets, statuses and paths for one endpoint, merged. */
async function endpointDetail(
  options: ParseOptions,
  method: string,
  path: string,
): Promise<EndpointDetail> {
  const wires = await endpointWires(options, method, path, true);
  const merge = new EndpointDetailMerge();
  for (const wire of wires) decodeEndpointDetailWire(new Uint8Array(wire), merge);
  return merge.finish();
}

/** Each shard's answer to one endpoint query (`detail`: `store::encode_detail`). */
async function endpointWires(
  options: ParseOptions,
  method: string,
  path: string,
  detail: boolean,
): Promise<ArrayBuffer[]> {
  const requestId = ++timelineRequestId;
  const methodIndex = METHODS.findIndex((m) => m === method);
  if (methodIndex < 0) throw new Error(`Unknown method ${method}`);
  return Promise.all(
    shardPool.slice(0, activeShardCount).map((worker, shardIndex) =>
      runShardTimeline(worker, {
        type: "ENDPOINT_TIMELINE",
        epoch,
        shardIndex,
        requestId,
        normalizeMode: options.normalizeMode,
        statusFamily: options.statusFamily,
        minMs: options.minMs,
        dateFilter: options.dateFilter,
        method: methodIndex,
        path,
        detail,
      }),
    ),
  );
}

/** Prewarm normalize map; overlaps sibling shard feeds when kicked per SHARD_PARSED. */
function runShardEnsureMode(worker: Worker, epoch: number, mode: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const onMsg = (e: MessageEvent<ShardModeReady | ShardError>) => {
      const data = e.data;
      if (data.type !== "SHARD_MODE_READY" && data.type !== "SHARD_ERROR") return;
      worker.removeEventListener("message", onMsg);
      if (data.type === "SHARD_ERROR") {
        reject(new Error(data.message));
        return;
      }
      resolve();
    };
    worker.addEventListener("message", onMsg);
    worker.postMessage({ type: "ENSURE_MODE", epoch, mode } satisfies ShardRequest);
  });
}

function absorbMeta(shards: ShardParsed[]) {
  unmatchedCount = 0;
  unmatchedSample = [];
  cronEvents = [];
  let mask = 0;
  const hourlyPartials = [];
  const allDates: string[] = [];
  const dailyPartials = [];
  for (const s of shards) {
    unmatchedCount += s.unmatchedCount;
    mask |= s.methodsMask;
    hourlyPartials.push(decodeHourlyWire(new Uint8Array(s.hourlyWire)));
    cronEvents.push(...decodeCronWire(new Uint8Array(s.cronWire)));
    if (s.datesWire) {
      allDates.push(...decodeDatesWire(new Uint8Array(s.datesWire)));
    }
    if (s.dailyWire) {
      dailyPartials.push(decodeDailyWire(new Uint8Array(s.dailyWire)));
    }
    for (const line of decodeUnmatchedWire(new Uint8Array(s.unmatchedWire))) {
      if (unmatchedSample.length >= 40) break;
      unmatchedSample.push(line);
    }
  }
  hourlyStats = finalizeHourlyStats(mergeHourlyPartials(hourlyPartials));
  methods = methodsFromMask(mask);
  dates = Array.from(new Set(allDates)).sort();
  dailyStats = finalizeDailyStats(mergeDailyPartials(dailyPartials));
  // Summary comes from first reagg (needSummary=true); warm reaggs reuse cache.
  cachedSummary = null;
}

function maxTiming(shards: ShardParsed[]): ShardTiming {
  const z: ShardTiming = {
    readMs: 0,
    copyIngestMs: 0,
    feedMs: 0,
    endShardMs: 0,
    metaWireMs: 0,
    shardWallMs: 0,
  };
  for (const s of shards) {
    const t = s.timing;
    z.readMs = Math.max(z.readMs, t.readMs);
    z.copyIngestMs = Math.max(z.copyIngestMs, t.copyIngestMs);
    z.feedMs = Math.max(z.feedMs, t.feedMs);
    z.endShardMs = Math.max(z.endShardMs, t.endShardMs);
    z.metaWireMs = Math.max(z.metaWireMs, t.metaWireMs);
    z.shardWallMs = Math.max(z.shardWallMs, t.shardWallMs);
  }
  return z;
}

type ReaggTiming = {
  shardReaggMaxMs: number;
  decodePartialsMs: number;
  finishApiMs: number;
  totalMs: number;
};

let prekickedPartials: {
  epoch: number;
  options: ParseOptions;
  tasks: Promise<ShardPartial>[];
} | null = null;

/** Endpoint rows of every shard partial, merged by pm2-core into API columns. */
function mergeApiColumns(partials: Uint8Array[]): Uint8Array {
  const lengths = Uint32Array.from(partials, (partial) => partial.byteLength);
  const all = new Uint8Array(lengths.reduce((total, length) => total + length, 0));
  let offset = 0;
  for (const partial of partials) {
    all.set(partial, offset);
    offset += partial.byteLength;
  }
  return pm2.merge_pm2_columns(all, lengths, METHODS.length, METHODS.indexOf("GET"));
}

async function reaggregateShards(
  options: ParseOptions,
): Promise<{ result: WorkerResult; timing: ReaggTiming }> {
  const isDateFiltered = !!options.dateFilter && options.dateFilter !== "all";
  // Summary is filter-independent unless date-filtered; first reagg builds it, later runs reuse cache.
  const needSummary = !cachedSummary?.summary || isDateFiltered;
  if (activeShardCount === 0) {
    return {
      result: EMPTY_WORKER_RESULT,
      timing: { shardReaggMaxMs: 0, decodePartialsMs: 0, finishApiMs: 0, totalMs: 0 },
    };
  }

  const t0 = performance.now();
  let tasks: Promise<ShardPartial>[];
  if (
    prekickedPartials &&
    prekickedPartials.epoch === epoch &&
    prekickedPartials.options.normalizeMode === options.normalizeMode &&
    prekickedPartials.options.statusFamily === options.statusFamily &&
    prekickedPartials.options.minMs === options.minMs &&
    prekickedPartials.options.dateFilter === options.dateFilter
  ) {
    tasks = prekickedPartials.tasks;
    prekickedPartials = null;
  } else {
    tasks = [];
    for (let i = 0; i < activeShardCount; i++) {
      tasks.push(
        runShardPartial(shardPool[i]!, {
          type: "REAGGREGATE",
          epoch,
          shardIndex: i,
          normalizeMode: options.normalizeMode,
          statusFamily: options.statusFamily,
          minMs: options.minMs,
          dateFilter: options.dateFilter,
          needSummary,
        }),
      );
    }
  }
  const wires = await Promise.all(tasks);
  wires.sort((a, b) => a.shardIndex - b.shardIndex);
  let shardReaggMaxMs = 0;
  for (const w of wires) shardReaggMaxMs = Math.max(shardReaggMaxMs, w.reaggMs);

  const tFinish = performance.now();
  const partials = wires.map((w) => new Uint8Array(w.partial));
  const api = apiColumnsFromMerge(mergeApiColumns(partials));
  const built = mergePm2Summary(partials, needSummary);
  // Decoding and merging are one pass now; the stage is kept for bench history.
  const decodePartialsMs = 0;
  const cron = aggregateCron(cronEvents, options);
  const summary = (isDateFiltered ? built : cachedSummary?.summary) ?? built!;
  const methodList = cachedSummary?.methods ?? methods;

  let starts = 0;
  let dones = 0;
  let fails = 0;
  const dateFilter = isDateFiltered ? options.dateFilter! : null;
  for (const e of cronEvents) {
    if (dateFilter && e.ts && !e.ts.startsWith(dateFilter)) continue;
    if (e.event === "start") starts++;
    else if (e.event === "done") dones++;
    else fails++;
  }

  const activeHourlyStats = isDateFiltered
    ? (dailyStats.find((d) => d.date === options.dateFilter)?.hourlyStats ?? hourlyStats)
    : hourlyStats;

  const result: WorkerResult = {
    apiColumns: api,
    cron,
    summary,
    cronSummary: {
      starts,
      dones,
      fails,
      jobs: cron.length,
      slowestRun: cron.reduce((m, r) => Math.max(m, r.maxMs), 0),
    },
    hourlyStats: activeHourlyStats,
    methods: methodList,
    unmatchedSample,
    unmatchedCount,
    dates,
    dailyStats,
  };
  const finishApiMs = performance.now() - tFinish;
  const totalMs = performance.now() - t0;

  if (!isDateFiltered) {
    cachedSummary = { summary: result.summary, methods: result.methods };
  }
  return {
    result,
    timing: { shardReaggMaxMs, decodePartialsMs, finishApiMs, totalMs },
  };
}

async function parseFilesSharded(input: File | File[], normalizeMode: NormalizeMode) {
  const files = Array.isArray(input) ? input : [input];
  // SAFETY: Blob satisfies the Blob/File slice and size interface consumed by parseBlobChunked.
  const compositeFile = files.length === 1 ? files[0]! : (new Blob(files) as File);
  epoch++;
  const ep = epoch;
  resetMeta();
  parseWallOrigin = performance.now();
  const n = shardCountFor(compositeFile.size);
  const { wasmCompileMs, shardPoolInitMs } = await ensureShardPool(n);
  poolGrown ||= n > 1;
  clearShards(ep);

  const total = compositeFile.size || 1;
  const lastProgress = { t: 0 };
  const PROGRESS_MS = 150;

  const postProgress = (processed: number, force: boolean) => {
    const now = performance.now();
    if (!force && now - lastProgress.t < PROGRESS_MS) return;
    lastProgress.t = now;
    self.postMessage({
      type: "PROGRESS",
      payload: {
        stage: "parsing",
        processed,
        total,
        percent: Math.min(force ? 100 : 99, Math.round((processed / total) * 100)),
      },
    } satisfies WorkerResponse);
  };

  const ranges: { start: number; end: number }[] = [];
  if (n === 1) {
    ranges.push({ start: 0, end: compositeFile.size });
  } else {
    const chunk = Math.ceil(compositeFile.size / n);
    for (let i = 0; i < n; i++) {
      const start = i * chunk;
      const end = i === n - 1 ? compositeFile.size : Math.min(compositeFile.size, (i + 1) * chunk);
      if (start >= compositeFile.size) break;
      ranges.push({ start, end });
    }
  }

  let completedBytes = 0;
  const progressTimer = setInterval(() => {
    postProgress(Math.min(total - 1, completedBytes), false);
  }, PROGRESS_MS);

  try {
    if (cancelled) throw new Error("Cancelled");
    const prekickedTasks: Promise<ShardPartial>[] = Array.from({ length: ranges.length });
    prekickedPartials = {
      epoch: ep,
      options: firstOptions(normalizeMode),
      tasks: prekickedTasks,
    };

    const results = await Promise.all(
      ranges.map(async (r, i) => {
        const parsed = await runShardParsed(shardPool[i]!, {
          type: "PARSE_SHARD",
          epoch: ep,
          file: compositeFile,
          start: r.start,
          end: r.end,
          shardIndex: i,
          normalizeMode,
        });
        completedBytes += r.end - r.start;
        if (parsed.partialWire) {
          prekickedTasks[i] = Promise.resolve({
            type: "SHARD_PARTIAL",
            shardIndex: i,
            epoch: ep,
            partial: parsed.partialWire,
            reaggMs: 0,
          });
        }
        return parsed;
      }),
    );
    if (ep !== epoch) throw new Error("Cancelled");
    results.sort((a, b) => a.shardIndex - b.shardIndex);
    const mt = maxTiming(results);
    absorbMeta(results);
    activeShardCount = results.length;
    const wasmHeapMB = results.reduce((s, r) => s + (r.wasmHeapBytes ?? 0), 0) / (1024 * 1024);
    const perShardEntryMB = results.reduce((s, r) => s + (r.hitCount * 12) / (1024 * 1024), 0);
    self.postMessage({
      type: "PROGRESS",
      payload: { stage: "parsing", processed: total, total, percent: 100 },
    } satisfies WorkerResponse);
    const pathCount = results.reduce((s, r) => s + (r.pathCount ?? 0), 0);
    console.info(
      `[memprobe] shards=${results.length} wasmTotal=${wasmHeapMB.toFixed(1)}MB entriesMB=${perShardEntryMB.toFixed(1)} paths=${pathCount}`,
    );
    lastParsePartial = {
      wasmCompileMs,
      shardPoolInitMs,
      readMs: mt.readMs,
      copyIngestMs: mt.copyIngestMs,
      feedMs: mt.feedMs,
      endShardMs: mt.endShardMs,
      metaWireMs: mt.metaWireMs,
      shardWallMaxMs: mt.shardWallMs,
      mergeMetaMs: 0,
      shardCount: results.length,
      workerWasmHeapMB: wasmHeapMB,
      paths: pathCount,
    };
  } finally {
    clearInterval(progressTimer);
  }
}

async function parseText(text: string, normalizeMode: NormalizeMode) {
  epoch++;
  const ep = epoch;
  resetMeta();
  parseWallOrigin = performance.now();
  const { wasmCompileMs, shardPoolInitMs } = await ensureShardPool(1);
  clearShards(ep);
  const buf = new TextEncoder().encode(text).buffer;
  const shard = await runShardParsed(shardPool[0]!, {
    type: "PARSE_BYTES",
    epoch: ep,
    buf,
    shardIndex: 0,
  });
  await runShardEnsureMode(shardPool[0]!, ep, normalizeModeCode(normalizeMode));
  const tM = performance.now();
  absorbMeta([shard]);
  activeShardCount = 1;
  const mergeMetaMs = performance.now() - tM;
  const mt = shard.timing;
  lastParsePartial = {
    wasmCompileMs,
    shardPoolInitMs,
    readMs: mt.readMs,
    copyIngestMs: mt.copyIngestMs,
    feedMs: mt.feedMs,
    endShardMs: mt.endShardMs,
    metaWireMs: mt.metaWireMs,
    shardWallMaxMs: mt.shardWallMs,
    mergeMetaMs,
    shardCount: 1,
  };
}

type StreamState = {
  order: number[];
  shard: number;
  ended: Promise<ShardStreamEnded>;
  recycle: MessagePort | undefined;
};

/** A stream whose chunks are parsed as sub-streams on whichever shard has the least bytes. */
type SpreadState = {
  order: number[];
  fileSize: number;
  /** Sub-streams whose last line continues into the next chunk. */
  waiting: number[];
  /** Last byte of the previous chunk (a newline before the first chunk). */
  lastByte: number;
  recycle: MessagePort | undefined;
};

type StreamSession = {
  epoch: number;
  streams: Map<number, StreamState>;
  spreads: Map<number, SpreadState>;
  active: number[];
  bytes: number[];
  used: number;
  pending: Map<number, (ended: ShardStreamEnded) => void>;
  listeners: ((e: MessageEvent<ShardStreamEnded | ShardChunkDone | ShardError>) => void)[];
};

/** Open streamed import, if any. Streams are spread over the shards as they open. */
let streamSession: StreamSession | null = null;

/** Sub-stream ids, kept apart from the ids the main thread assigns. */
let nextSubStreamId = 0x40000000;
const NEWLINE = 10;

async function startStreams() {
  epoch++;
  const ep = epoch;
  resetMeta();
  parseWallOrigin = performance.now();
  prekickedPartials = null;
  const n = poolSize();
  const { wasmCompileMs, shardPoolInitMs } = await ensureShardPool(n);
  poolGrown = true;
  const pending = new Map<number, (ended: ShardStreamEnded) => void>();
  const listeners = shardPool.map((worker) => {
    const listener = (e: MessageEvent<ShardStreamEnded | ShardChunkDone | ShardError>) => {
      if (e.data.type === "STREAM_CHUNK_DONE") {
        const recycle = streamSession?.streams.get(e.data.streamId)?.recycle;
        if (e.data.epoch === ep && recycle) recycle.postMessage(e.data.buf, [e.data.buf]);
        else freeChunk(new Uint8Array(e.data.buf));
        return;
      }
      if (e.data.type !== "STREAM_ENDED" || e.data.epoch !== ep) return;
      pending.get(e.data.streamId)?.(e.data);
      pending.delete(e.data.streamId);
    };
    worker.addEventListener("message", listener);
    return listener;
  });
  streamSession = {
    epoch: ep,
    streams: new Map(),
    spreads: new Map(),
    active: Array.from({ length: n }, () => 0),
    bytes: Array.from({ length: n }, () => 0),
    used: 0,
    pending,
    listeners,
  };
  lastParsePartial = {
    wasmCompileMs,
    shardPoolInitMs,
    readMs: 0,
    copyIngestMs: 0,
    feedMs: 0,
    endShardMs: 0,
    metaWireMs: 0,
    shardWallMaxMs: 0,
    mergeMetaMs: 0,
    shardCount: 0,
  };
}

function openStream(payload: Extract<WorkerMessage, { type: "STREAM_OPEN" }>["payload"]) {
  const session = streamSession!;
  if (payload.spread && session.active.length > 1) {
    session.spreads.set(payload.streamId, {
      order: payload.order,
      fileSize: payload.fileSize,
      waiting: [],
      lastByte: NEWLINE,
      recycle: payload.recycle,
    });
    return;
  }
  // Least busy shard; ties go to the lowest index so the used shards stay a prefix.
  let shard = 0;
  for (let i = 1; i < session.active.length; i++) {
    if (
      session.active[i]! < session.active[shard]! ||
      (session.active[i] === session.active[shard] && session.bytes[i]! < session.bytes[shard]!)
    ) {
      shard = i;
    }
  }
  beginShardStream(
    session,
    shard,
    payload.streamId,
    payload.order,
    payload.sizeHint,
    { start: payload.start, end: payload.end, fileSize: payload.fileSize },
    payload.recycle,
  );
}

function beginShardStream(
  session: StreamSession,
  shard: number,
  streamId: number,
  order: number[],
  sizeHint: number,
  range: { start: number; end: number; fileSize: number },
  recycle: MessagePort | undefined,
) {
  session.active[shard]!++;
  session.bytes[shard]! += sizeHint;
  session.used = Math.max(session.used, shard + 1);
  const ended = new Promise<ShardStreamEnded>((resolve) => session.pending.set(streamId, resolve));
  session.streams.set(streamId, { order, shard, ended, recycle });
  shardPool[shard]!.postMessage({
    type: "STREAM_BEGIN",
    epoch: session.epoch,
    streamId,
    ...range,
  } satisfies ShardRequest);
}

function pushShardChunk(
  session: StreamSession,
  streamId: number,
  offset: number,
  buffer: ArrayBuffer,
) {
  const stream = session.streams.get(streamId)!;
  shardPool[stream.shard]!.postMessage(
    {
      type: "STREAM_CHUNK",
      epoch: session.epoch,
      streamId,
      offset,
      buf: buffer,
    } satisfies ShardRequest,
    [buffer],
  );
}

function endShardStream(session: StreamSession, streamId: number) {
  const stream = session.streams.get(streamId)!;
  session.active[stream.shard]!--;
  shardPool[stream.shard]!.postMessage({
    type: "STREAM_END",
    epoch: session.epoch,
    streamId,
  } satisfies ShardRequest);
}

/**
 * Parse one chunk of a spread stream as its own sub-stream, owning the lines that start in
 * the chunk. The sub-stream begins at the chunk's first line start, so the shard skips the
 * line the previous chunk began; that line's tail is copied to the previous sub-stream.
 */
function spreadChunk(
  session: StreamSession,
  spread: SpreadState,
  offset: number,
  buffer: ArrayBuffer,
) {
  const bytes = new Uint8Array(buffer);
  const length = bytes.length;
  if (length === 0) return;
  const newline = bytes.indexOf(NEWLINE);
  const lastByte = bytes[length - 1]!;
  // Relative index of the first line that starts in this chunk, or -1 when none does.
  let firstLine: number;
  if (spread.lastByte === NEWLINE) {
    for (const id of spread.waiting) endShardStream(session, id);
    spread.waiting = [];
    firstLine = 0;
  } else {
    const head = newline < 0 ? length : newline + 1;
    for (const id of spread.waiting) pushShardChunk(session, id, offset, buffer.slice(0, head));
    if (newline >= 0) {
      for (const id of spread.waiting) endShardStream(session, id);
      spread.waiting = [];
    }
    firstLine = newline >= 0 && head < length ? head : -1;
  }
  spread.lastByte = lastByte;
  if (firstLine < 0) return;

  let shard = 0;
  for (let i = 1; i < session.bytes.length; i++) {
    if (session.bytes[i]! < session.bytes[shard]!) shard = i;
  }
  const start = offset + firstLine;
  const id = nextSubStreamId++;
  beginShardStream(
    session,
    shard,
    id,
    [...spread.order, start],
    length - firstLine,
    { start, end: offset + length, fileSize: spread.fileSize },
    spread.recycle,
  );
  // A stream starting past 0 drops bytes up to its first newline. Starting at a line
  // boundary, it is given the newline before it; otherwise it skips the cut line itself.
  if (firstLine === 0 && offset > 0) {
    pushShardChunk(session, id, offset - 1, new Uint8Array([NEWLINE]).buffer);
  }
  pushShardChunk(session, id, offset, buffer);
  spread.waiting.push(id);
}

function compareOrder(a: number[], b: number[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] !== b[i]) return a[i]! - b[i]!;
  }
  return a.length - b.length;
}

function runShardStreamFinish(
  worker: Worker,
  ep: number,
  shardIndex: number,
  normalizeMode: NormalizeMode,
): Promise<ShardParsed> {
  return new Promise((resolve, reject) => {
    const onMsg = (e: MessageEvent<ShardParsed | ShardError>) => {
      const data = e.data;
      if (data.type !== "SHARD_PARSED" && data.type !== "SHARD_ERROR") return;
      worker.removeEventListener("message", onMsg);
      if (data.type === "SHARD_ERROR") {
        reject(new Error(data.message));
        return;
      }
      resolve(data);
    };
    worker.addEventListener("message", onMsg);
    worker.postMessage({
      type: "STREAM_FINISH",
      epoch: ep,
      shardIndex,
      normalizeMode,
    } satisfies ShardRequest);
  });
}

async function finishStreams(normalizeMode: NormalizeMode) {
  const session = streamSession!;
  const ep = session.epoch;
  const streams = [...session.streams.values()];
  const ended = await Promise.all(streams.map((stream) => stream.ended));
  const results = await Promise.all(
    Array.from({ length: Math.max(1, session.used) }, (_, shardIndex) =>
      runShardStreamFinish(shardPool[shardIndex]!, ep, shardIndex, normalizeMode),
    ),
  );
  for (const [index, worker] of shardPool.entries()) {
    worker.removeEventListener("message", session.listeners[index]!);
  }
  for (const stream of streams) stream.recycle?.close();
  streamSession = null;
  if (ep !== epoch) throw new Error("Cancelled");

  results.sort((a, b) => a.shardIndex - b.shardIndex);
  absorbMeta(results);
  // Cron pairing and the unmatched sample follow file order, not shard order.
  const ordered = streams
    .map((stream, index) => ({ order: stream.order, ended: ended[index]! }))
    .sort((a, b) => compareOrder(a.order, b.order));
  cronEvents = ordered.flatMap(({ ended }) => decodeCronWire(new Uint8Array(ended.cronWire)));
  unmatchedSample = ordered
    .flatMap(({ ended }) => decodeUnmatchedWire(new Uint8Array(ended.unmatchedWire)))
    .slice(0, 40);
  activeShardCount = results.length;
  prekickedPartials = {
    epoch: ep,
    options: firstOptions(normalizeMode),
    tasks: results.map((parsed) =>
      Promise.resolve<ShardPartial>({
        type: "SHARD_PARTIAL",
        shardIndex: parsed.shardIndex,
        epoch: ep,
        partial: parsed.partialWire!,
        reaggMs: 0,
      }),
    ),
  };

  const mt = maxTiming(results);
  const wasmHeapMB = results.reduce((s, r) => s + (r.wasmHeapBytes ?? 0), 0) / (1024 * 1024);
  const pathCount = results.reduce((s, r) => s + (r.pathCount ?? 0), 0);
  console.info(
    `[memprobe] shards=${results.length} streams=${streams.length} wasmTotal=${wasmHeapMB.toFixed(1)}MB paths=${pathCount}`,
  );
  lastParsePartial = {
    ...lastParsePartial!,
    copyIngestMs: mt.copyIngestMs,
    feedMs: mt.feedMs,
    endShardMs: mt.endShardMs,
    metaWireMs: mt.metaWireMs,
    shardWallMaxMs: mt.shardWallMs,
    shardCount: results.length,
    workerWasmHeapMB: wasmHeapMB,
    paths: pathCount,
  };
}

function buildParsePerf(reagg: ReaggTiming): ParsePerfStages {
  const base = lastParsePartial!;
  return {
    kind: "parse",
    ...base,
    shardReaggMaxMs: reagg.shardReaggMaxMs,
    decodePartialsMs: reagg.decodePartialsMs,
    finishApiMs: reagg.finishApiMs,
    firstReaggMs: reagg.totalMs,
    totalParseMs: performance.now() - parseWallOrigin,
  };
}

/** Whether an import arrived, which a warm-up makes way for. */
let importArrived = false;

/** Starts the shards, and runs their code and this worker's on a made-up log. */
async function warmUpParser(sampleOnly: boolean): Promise<void> {
  if (sampleOnly) pm2 = await pm2Core.open();
  else await ensureShardPool(poolSize());
  if (importArrived) return;
  const log = sampleLog("pm2");
  const mode = normalizeModeCode("collapseIds");
  const engine = new pm2.Pm2Engine();
  const feed = (call: (length: number, offset: number) => void) => {
    for (let offset = 0; offset < log.length; offset += FEED_BYTES) {
      const part = log.subarray(offset, offset + FEED_BYTES);
      const pointer = engine.ingest_ptr(part.length);
      new Uint8Array(pm2.memory.buffer).set(part, pointer);
      call(part.length, offset);
    }
  };
  let shard: ShardParsed | undefined;
  const pass = () => {
    // As a log of an archive, and as a file.
    engine.clear();
    engine.begin_stream(1, 0, log.length, log.length);
    feed((length, offset) => engine.feed_stream(1, length, offset));
    engine.end_stream(1);
    engine.settle_streams(mode);
    engine.finish_streams();
    engine.clear();
    engine.begin_shard(0, log.length, log.length);
    feed((length, offset) => engine.feed(length, offset));
    engine.end_shard();
    const timing = { readMs: 0, copyIngestMs: 0, feedMs: 0, endShardMs: 0 };
    [shard] = reportShard(engine, pm2.memory, { shardIndex: 0, epoch }, timing, mode);
  };
  if (sampleOnly) pass();
  else await warmUp(pass, () => importArrived);
  engine.free();
  if (importArrived || !shard) return;

  // Nothing here waits for a message, so no import can come in between.
  absorbMeta([shard]);
  activeShardCount = 1;
  const options = firstOptions("collapseIds");
  prekickedPartials = {
    epoch,
    options,
    tasks: [
      Promise.resolve({
        type: "SHARD_PARTIAL",
        shardIndex: 0,
        epoch,
        partial: shard.partialWire!,
        reaggMs: 0,
      }),
    ],
  };
  const { result } = await reaggregateShards(options);
  resetMeta();
  postResult(result, "SAMPLE");
}

type StreamMessage = Extract<
  WorkerMessage,
  {
    type:
      | "STREAMS_PREWARM"
      | "STREAMS_START"
      | "STREAM_OPEN"
      | "STREAM_CHUNK"
      | "STREAM_CLOSE"
      | "STREAMS_FINISH";
  }
>;

async function handleStreamMessage(msg: StreamMessage): Promise<void> {
  if (msg.type === "STREAMS_PREWARM") {
    // The import that needs the pool reports a failure.
    if (!streamSession) await ensureShardPool(poolSize()).catch(() => {});
    return;
  }
  if (msg.type === "STREAMS_START") {
    cancelled = false;
    await startStreams();
    return;
  }
  if (msg.type === "STREAM_OPEN") {
    if (streamSession) openStream(msg.payload);
    return;
  }
  if (msg.type === "STREAM_CHUNK") {
    if (!streamSession) return;
    const { buffer, offset, streamId } = msg.payload;
    const spread = streamSession.spreads.get(streamId);
    if (spread) spreadChunk(streamSession, spread, offset, buffer);
    else if (streamSession.streams.has(streamId))
      pushShardChunk(streamSession, streamId, offset, buffer);
    return;
  }
  if (msg.type === "STREAM_CLOSE") {
    if (!streamSession) return;
    const { streamId } = msg.payload;
    const spread = streamSession.spreads.get(streamId);
    if (spread) {
      for (const id of spread.waiting) endShardStream(streamSession, id);
      streamSession.spreads.delete(streamId);
    } else if (streamSession.streams.has(streamId)) endShardStream(streamSession, streamId);
    return;
  }
  if (msg.type === "STREAMS_FINISH") {
    if (!streamSession) throw new Error("No streamed import is open");
    await finishStreams(msg.payload.options.normalizeMode);
    if (cancelled) throw new Error("Cancelled");
    const { result, timing } = await reaggregateShards(msg.payload.options);
    self.postMessage({ type: "PERF", payload: buildParsePerf(timing) } satisfies WorkerResponse);
    postResult(result);
    const heapMB = lastParsePartial?.workerWasmHeapMB;
    self.postMessage(
      heapMB != null ? { type: "DONE", payload: { workerWasmHeapMB: heapMB } } : { type: "DONE" },
    );
    return;
  }
}

/** Stream messages run in arrival order even while an earlier one awaits the shard pool. */
let streamChain = Promise.resolve();

self.onmessage = async (e: MessageEvent<WorkerMessage>) => {
  const msg = e.data;
  if (msg.type === "WARM_UP") {
    // An import that needs something which failed to start reports it.
    await warmUpParser(msg.payload.sampleOnly).catch(() => {});
    return;
  }
  importArrived = true;
  if (
    msg.type === "STREAMS_PREWARM" ||
    msg.type === "STREAMS_START" ||
    msg.type === "STREAM_OPEN" ||
    msg.type === "STREAM_CHUNK" ||
    msg.type === "STREAM_CLOSE" ||
    msg.type === "STREAMS_FINISH"
  ) {
    streamChain = streamChain
      .then(() => handleStreamMessage(msg))
      .catch((err: Error) => {
        self.postMessage({
          type: "ERROR",
          payload: { message: err instanceof Error ? err.message : String(err) },
        } satisfies WorkerResponse);
      });
    return;
  }
  if (msg.type === "ENDPOINT_TIMELINE") {
    const { id, options, method, path } = msg.payload;
    try {
      const timeline =
        activeShardCount === 0
          ? { dailyStats: [], hourlyStats: [] }
          : await endpointTimeline(options, method, path);
      self.postMessage({
        type: "ENDPOINT_TIMELINE",
        payload: { id, timeline },
      } satisfies WorkerResponse);
    } catch (err) {
      self.postMessage({
        type: "ENDPOINT_TIMELINE",
        payload: { id, timeline: null, error: err instanceof Error ? err.message : String(err) },
      } satisfies WorkerResponse);
    }
    return;
  }
  if (msg.type === "ENDPOINT_DETAIL") {
    const { id, options, method, path } = msg.payload;
    try {
      const detail = await endpointDetail(options, method, path);
      const transfer = Object.values(detail.paths).flatMap((column: unknown) =>
        ArrayBuffer.isView(column) ? [column.buffer] : [],
      );
      self.postMessage(
        { type: "ENDPOINT_DETAIL", payload: { id, detail } } satisfies WorkerResponse,
        { transfer },
      );
    } catch (err) {
      self.postMessage({
        type: "ENDPOINT_DETAIL",
        payload: { id, detail: null, error: err instanceof Error ? err.message : String(err) },
      } satisfies WorkerResponse);
    }
    return;
  }
  try {
    if (msg.type === "CANCEL") {
      cancelled = true;
      epoch++;
      return;
    }
    if (msg.type === "CLEAR") {
      epoch++;
      resetMeta();
      clearShards(epoch);
      self.postMessage({ type: "DONE" } satisfies WorkerResponse);
      return;
    }

    cancelled = false;

    if (msg.type === "PARSE_FILE" || msg.type === "PARSE_FILES") {
      const files = "files" in msg.payload ? msg.payload.files : [msg.payload.file];
      await parseFilesSharded(files, msg.payload.options.normalizeMode);
      if (cancelled) throw new Error("Cancelled");
      const { result, timing } = await reaggregateShards(msg.payload.options);
      if (lastParsePartial) {
        self.postMessage({
          type: "PERF",
          payload: buildParsePerf(timing),
        } satisfies WorkerResponse);
      }
      postResult(result);
      const heapMB = lastParsePartial?.workerWasmHeapMB;
      const doneResponse: WorkerResponse =
        heapMB != null ? { type: "DONE", payload: { workerWasmHeapMB: heapMB } } : { type: "DONE" };
      self.postMessage(doneResponse);
      return;
    }

    if (msg.type === "PARSE_TEXT") {
      await parseText(msg.payload.text, msg.payload.options.normalizeMode);
      const { result, timing } = await reaggregateShards(msg.payload.options);
      if (lastParsePartial) {
        self.postMessage({
          type: "PERF",
          payload: buildParsePerf(timing),
        } satisfies WorkerResponse);
      }
      postResult(result);
      self.postMessage({ type: "DONE" } satisfies WorkerResponse);
      return;
    }

    if (msg.type === "REAGGREGATE") {
      if (activeShardCount === 0) {
        postResult(EMPTY_WORKER_RESULT);
        return;
      }
      const { result, timing } = await reaggregateShards(msg.payload.options);
      self.postMessage({
        type: "PERF",
        payload: { kind: "reagg", ...timing },
      } satisfies WorkerResponse);
      postResult(result);
      self.postMessage({ type: "DONE" } satisfies WorkerResponse);
    }
  } catch (err) {
    self.postMessage({
      type: "ERROR",
      payload: { message: err instanceof Error ? err.message : String(err) },
    } satisfies WorkerResponse);
  }
};
