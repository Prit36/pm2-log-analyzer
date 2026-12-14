import { FEED_BYTES, freeChunk } from "../utils/wasmFeed";
import { compileMongoCoreModule } from "../wasm/loadMongoCore";
import init, { MongoEngine } from "../wasm/pkg_mongo/mongo_core.js";
import {
  DEFAULT_MONGO_FILTERS,
  mongoResult,
  type MongoAggregationResult,
  type MongoDetail,
  type MongoDetailKind,
  type MongoFilters,
  type MongoLogLine,
  type MongoLogQuery,
  type MongoUserLog,
} from "../mongo/types";
import MongoShardWorkerCtor from "./mongoShardWorker.ts?worker";
import type { MongoShardParsed, MongoShardRequest, MongoShardResponse } from "./mongoShardWorker";

export type MongoWorkerMessage =
  | { type: "PARSE_FILE"; payload: { file: File; filters: MongoFilters } }
  | { type: "PARSE_FILES"; payload: { files: File[]; filters: MongoFilters } }
  | { type: "PARSE_TEXT"; payload: { text: string; filters: MongoFilters } }
  /** Start a streamed import: logs arrive in chunks while archives are still decoding. */
  | { type: "STREAMS_START" }
  | {
      type: "SOURCE_OPEN";
      payload: {
        sourceId: number;
        /** Upload order; sources are merged in this order, as whole buffers were. */
        order: number[];
        size: number;
        /** False when `size` is only a hint (gzip trailers); the source is then buffered whole. */
        exactSize: boolean;
        /** Where chunk buffers go back to their decoder once copied into shard ranges. */
        recycle?: MessagePort | undefined;
      };
    }
  | { type: "SOURCE_CHUNK"; payload: { sourceId: number; offset: number; buffer: ArrayBuffer } }
  | { type: "SOURCE_CLOSE"; payload: { sourceId: number; size: number } }
  | { type: "STREAMS_FINISH"; payload: { filters: MongoFilters } }
  | { type: "REAGGREGATE"; payload: { filters: MongoFilters } }
  /** Answered by a DETAIL with the same id. */
  | {
      type: "DETAIL";
      payload: { id: number; filters: MongoFilters; kind: MongoDetailKind; key: string };
    }
  /** Answered by a LINE with the same id. */
  | { type: "LINE"; payload: { id: number; kind: "query" | "event"; index: number } }
  /** Answered by a USER_LOG with the same id. */
  | { type: "USER_LOG"; payload: { id: number; filters: MongoFilters; query: MongoLogQuery } }
  | { type: "CLEAR" }
  | { type: "CANCEL" };

export type MongoWorkerResponse =
  | {
      type: "PROGRESS";
      payload: {
        stage: "reading" | "parsing" | "aggregating";
        processed: number;
        total: number;
        percent: number;
      };
    }
  | { type: "RESULT"; payload: MongoAggregationResult }
  | { type: "DETAIL"; payload: { id: number; detail: MongoDetail | null } }
  | { type: "LINE"; payload: { id: number; line: MongoLogLine | null } }
  | { type: "USER_LOG"; payload: { id: number; log: MongoUserLog | null } }
  | { type: "PERF"; payload: { kind: "parse" | "reagg"; totalMs: number } }
  | { type: "ERROR"; payload: { message: string } };

let isCancelled = false;
let engine: MongoEngine | null = null;
let wasmMemory: WebAssembly.Memory | null = null;
let wasmModule: WebAssembly.Module | null = null;
let isReady = false;
let currentFilters: MongoFilters = { ...DEFAULT_MONGO_FILTERS };

let shardPool: Worker[] = [];
let shardsReady = false;
let epoch = 0;

function poolSize(): number {
  const hc = globalThis.navigator?.hardwareConcurrency ?? 4;
  return Math.max(2, Math.min(4, hc));
}

/** Worker cap for whole-file shards, which stream their range in 8 MiB reads. */
const FILE_SHARD_WORKERS = Math.max(2, Math.min(8, globalThis.navigator?.hardwareConcurrency ?? 4));

function shardCountFor(fileSize: number): number {
  if (fileSize <= 8 * 1024 * 1024) return 1;
  if (fileSize > 256 * 1024 * 1024) return Math.min(2, poolSize());
  return poolSize();
}

function waitShardReady(worker: Worker): Promise<void> {
  return new Promise((resolve, reject) => {
    const onMsg = (e: MessageEvent<MongoShardResponse>) => {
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

async function ensureShardPool(n: number): Promise<void> {
  if (!wasmModule) {
    wasmModule = await compileMongoCoreModule();
  }
  if (shardPool.length === n && shardsReady) {
    return;
  }
  for (const w of shardPool) w.terminate();
  shardPool = [];
  shardsReady = false;

  const workers: Worker[] = [];
  for (let i = 0; i < n; i++) workers.push(new MongoShardWorkerCtor());
  await Promise.all(
    workers.map(async (w) => {
      const readyPromise = waitShardReady(w);
      w.postMessage({ type: "INIT", module: wasmModule! } satisfies MongoShardRequest);
      await readyPromise;
    }),
  );
  shardPool = workers;
  shardsReady = true;
}

function terminateShardPool() {
  for (const w of shardPool) w.terminate();
  shardPool = [];
  shardsReady = false;
}

function runShardParsed(
  worker: Worker,
  req: Extract<MongoShardRequest, { type: "PARSE_SHARD" | "PARSE_SHARD_BUFFER" }>,
  transfer?: Transferable[],
): Promise<MongoShardParsed> {
  return new Promise((resolve, reject) => {
    const onMsg = (e: MessageEvent<MongoShardResponse>) => {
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
    if (transfer && transfer.length > 0) {
      worker.postMessage(req, transfer);
    } else {
      worker.postMessage(req);
    }
  });
}

async function ensureEngine(): Promise<MongoEngine> {
  if (isReady && engine) return engine;
  const module = await compileMongoCoreModule();
  const exports = await init({ module_or_path: module });
  wasmMemory = exports.memory;
  engine = new MongoEngine();
  isReady = true;
  return engine;
}

/** Imports fill an engine of their own, so a failed or cancelled one keeps the loaded data. */
async function newEngine(): Promise<MongoEngine> {
  await ensureEngine();
  return new MongoEngine();
}

function commitEngine(next: MongoEngine) {
  engine?.free();
  engine = next;
}

let cachedWasmU8: Uint8Array | null = null;

function feed(eng: MongoEngine, bytes: Uint8Array) {
  for (let offset = 0; offset < bytes.length; offset += FEED_BYTES) {
    const part = bytes.subarray(offset, offset + FEED_BYTES);
    const ptr = eng.ingest_ptr(part.length);
    if (!cachedWasmU8 || cachedWasmU8.buffer !== wasmMemory!.buffer) {
      cachedWasmU8 = new Uint8Array(wasmMemory!.buffer);
    }
    cachedWasmU8.set(part, ptr);
    eng.feed(part.length, 0);
  }
}

function runReaggregate(eng: MongoEngine, f: MongoFilters): MongoAggregationResult {
  const json = eng.reaggregate(
    f.operation,
    f.issue,
    f.minDurationMs,
    f.collection,
    f.search,
    f.user,
    f.client,
    f.date,
    f.order,
  );
  return mongoResult(JSON.parse(json));
}

async function streamParseFile(
  file: File,
  eng: MongoEngine,
  bytesOffset: number,
  totalAllBytes: number,
) {
  const CHUNK_SIZE = 16 * 1024 * 1024; // 16MB streaming chunks
  const QUEUE_DEPTH = 3;
  const pendingReads: Promise<Uint8Array<ArrayBuffer>>[] = [];

  const enqueue = (chunkOff: number) => {
    if (chunkOff >= file.size) return;
    const take = Math.min(CHUNK_SIZE, file.size - chunkOff);
    const slice = file.slice(chunkOff, chunkOff + take);
    pendingReads.push(slice.arrayBuffer().then((buf) => new Uint8Array(buf)));
  };

  let readNextOff = 0;
  for (let q = 0; q < QUEUE_DEPTH && readNextOff < file.size; q++) {
    enqueue(readNextOff);
    readNextOff += Math.min(CHUNK_SIZE, file.size - readNextOff);
  }

  let offset = 0;
  let lastProgressTime = 0;

  while (offset < file.size) {
    if (isCancelled) return;

    const readPromise = pendingReads.shift();
    if (!readPromise) break;
    const bytes = await readPromise;

    // Enqueue next chunk ahead of time so disk I/O overlaps with CPU parse
    if (readNextOff < file.size) {
      enqueue(readNextOff);
      readNextOff += Math.min(CHUNK_SIZE, file.size - readNextOff);
    }

    feed(eng, bytes);
    offset += bytes.length;
    freeChunk(bytes);
    const currentTotalBytes = bytesOffset + offset;

    const now = performance.now();
    if (now - lastProgressTime > 100 || offset >= file.size) {
      lastProgressTime = now;
      const percent = Math.min(95, Math.round((currentTotalBytes / totalAllBytes) * 95));
      self.postMessage({
        type: "PROGRESS",
        payload: {
          stage: "parsing",
          processed: currentTotalBytes,
          total: totalAllBytes,
          percent,
        },
      } satisfies MongoWorkerResponse);
    }
  }

  eng.end_shard();
}

function streamParseBuffer(
  buffer: ArrayBuffer,
  bytesOffset: number,
  totalAllBytes: number,
  eng: MongoEngine,
) {
  const bytes = new Uint8Array(buffer);
  const CHUNK_SIZE = 16 * 1024 * 1024;
  let offset = 0;
  let lastProgressTime = 0;

  while (offset < bytes.length) {
    if (isCancelled) return;
    const take = Math.min(CHUNK_SIZE, bytes.length - offset);
    feed(eng, bytes.subarray(offset, offset + take));
    offset += take;
    const currentTotalBytes = bytesOffset + offset;

    const now = performance.now();
    if (now - lastProgressTime > 100 || offset >= bytes.length) {
      lastProgressTime = now;
      const percent = Math.min(95, Math.round((currentTotalBytes / totalAllBytes) * 95));
      self.postMessage({
        type: "PROGRESS",
        payload: {
          stage: "parsing",
          processed: currentTotalBytes,
          total: totalAllBytes,
          percent,
        },
      } satisfies MongoWorkerResponse);
    }
  }

  eng.end_shard();
}

function mongoShardPlan(fileSize: number, poolCount: number): { start: number; end: number }[] {
  const MAX_SHARD = 100 * 1024 * 1024;
  const n = Math.max(poolCount, Math.ceil(fileSize / MAX_SHARD));
  const chunk = Math.ceil(fileSize / n);
  const ranges: { start: number; end: number }[] = [];
  for (let i = 0; i < n; i++) {
    const start = i * chunk;
    const end = Math.min(fileSize, (i + 1) * chunk);
    if (start >= fileSize) break;
    ranges.push({ start, end });
  }
  return ranges;
}

async function parseFileSharded(
  file: File,
  eng: MongoEngine,
  bytesOffset: number,
  totalAllBytes: number,
) {
  const n = shardCountFor(file.size);
  if (n === 1) {
    await streamParseFile(file, eng, bytesOffset, totalAllBytes);
    return;
  }

  // Ranges keep the established plan (boundaries change grouped patterns); workers
  // stream their range in small reads, so every range can get its own worker.
  const ranges = mongoShardPlan(file.size, n);
  await ensureShardPool(Math.min(ranges.length, FILE_SHARD_WORKERS));
  epoch++;
  const ep = epoch;

  let nextTask = 0;
  let completedBytes = 0;
  const shardResults: MongoShardParsed[] = [];

  const workerRun = async (w: Worker) => {
    while (nextTask < ranges.length && !isCancelled && ep === epoch) {
      const taskIdx = nextTask++;
      const r = ranges[taskIdx]!;
      const parsed = await runShardParsed(w, {
        type: "PARSE_SHARD",
        epoch: ep,
        file,
        start: r.start,
        end: r.end,
        shardIndex: taskIdx,
        totalSize: file.size,
      });
      shardResults.push(parsed);
      completedBytes += r.end - r.start;
      const currentTotal = bytesOffset + completedBytes;
      const percent = Math.min(95, Math.round((currentTotal / totalAllBytes) * 95));
      self.postMessage({
        type: "PROGRESS",
        payload: {
          stage: "parsing",
          processed: currentTotal,
          total: totalAllBytes,
          percent,
        },
      } satisfies MongoWorkerResponse);
    }
  };

  await Promise.all(shardPool.map((w) => workerRun(w)));

  if (ep !== epoch || isCancelled) return;
  shardResults.sort((a, b) => a.shardIndex - b.shardIndex);

  for (const res of shardResults) {
    eng.merge_shard_bytes(new Uint8Array(res.wire));
  }
}

type StreamRange = {
  index: number;
  start: number;
  end: number;
  readStart: number;
  readEnd: number;
  bytes: Uint8Array | null;
  filled: number;
};

type StreamSource = {
  order: number[];
  size: number;
  exactSize: boolean;
  recycle: MessagePort | undefined;
  /** Whole source for buffered and single-shard sources. */
  whole: Uint8Array | null;
  parts: { offset: number; bytes: Uint8Array }[];
  /** Shard plan for large exact-size sources, filled as chunks arrive. */
  ranges: StreamRange[];
  results: Promise<MongoShardParsed>[];
};

/**
 * Streamed import. Each source keeps the shard plan it would get as a whole buffer, so
 * merged results match; a range is parsed as soon as its bytes (plus the line lookahead)
 * have arrived instead of after the whole archive is decoded.
 */
let streamSession: {
  epoch: number;
  engine: MongoEngine;
  sources: Map<number, StreamSource>;
  queue: {
    range: StreamRange;
    source: StreamSource;
    resolve: (r: MongoShardParsed) => void;
    reject: (e: Error) => void;
  }[];
  idle: Worker[];
  poolStarted: boolean;
} | null = null;
let streamFailure: string | null = null;
const STREAM_LINE_EXTEND = 256 * 1024;
const STREAM_POOL = 2;

function pumpStreamQueue() {
  const session = streamSession;
  if (!session) return;
  while (session.idle.length > 0 && session.queue.length > 0) {
    const worker = session.idle.pop()!;
    const job = session.queue.shift()!;
    const { range, source } = job;
    // SAFETY: range bytes are allocated with `new Uint8Array(length)`, so not shared memory.
    const buf = range.bytes!.buffer as ArrayBuffer;
    range.bytes = null;
    runShardParsed(
      worker,
      {
        type: "PARSE_SHARD_BUFFER",
        epoch: session.epoch,
        buf,
        start: range.start,
        end: range.end,
        shardIndex: range.index,
        totalSize: source.size,
      },
      [buf],
    ).then(
      (parsed) => {
        job.resolve(parsed);
        session.idle.push(worker);
        pumpStreamQueue();
      },
      (error: Error) => {
        job.reject(error);
        session.idle.push(worker);
        pumpStreamQueue();
      },
    );
  }
}

function dispatchRange(source: StreamSource, range: StreamRange) {
  source.results[range.index] = new Promise((resolve, reject) => {
    streamSession!.queue.push({ range, source, resolve, reject });
  });
  pumpStreamQueue();
}

function planStreamRanges(source: StreamSource) {
  source.ranges = mongoShardPlan(source.size, shardCountFor(source.size)).map((r, index) => ({
    index,
    start: r.start,
    end: r.end,
    // The byte before tells whether a line starts exactly at `start`.
    readStart: Math.max(0, r.start - 1),
    readEnd: Math.min(source.size, r.end + STREAM_LINE_EXTEND),
    bytes: null,
    filled: 0,
  }));
}

function addRangeBytes(source: StreamSource, offset: number, bytes: Uint8Array) {
  const chunkEnd = offset + bytes.length;
  for (const range of source.ranges) {
    if (range.filled === range.readEnd - range.readStart && range.bytes === null) continue;
    const from = Math.max(offset, range.readStart);
    const to = Math.min(chunkEnd, range.readEnd);
    if (from >= to) continue;
    range.bytes ??= new Uint8Array(range.readEnd - range.readStart);
    range.bytes.set(bytes.subarray(from - offset, to - offset), from - range.readStart);
    range.filled += to - from;
    if (range.filled === range.readEnd - range.readStart) dispatchRange(source, range);
  }
}

async function startStreamPool(session: NonNullable<typeof streamSession>) {
  if (session.poolStarted) return;
  session.poolStarted = true;
  await ensureShardPool(STREAM_POOL);
  session.idle.push(...shardPool);
}

async function startMongoStreams() {
  isCancelled = false;
  streamFailure = null;
  const engine = await newEngine();
  terminateShardPool();
  epoch++;
  streamSession = { epoch, engine, sources: new Map(), queue: [], idle: [], poolStarted: false };
}

async function handleStreamMessage(msg: StreamMessage): Promise<void> {
  if (msg.type === "STREAMS_START") {
    await startMongoStreams();
    return;
  }
  const session = streamSession;
  if (!session) {
    // Report the failure that closed the session instead of leaving the import waiting.
    if (msg.type === "STREAMS_FINISH")
      throw new Error(streamFailure ?? "No streamed import is open");
    return;
  }
  if (msg.type === "SOURCE_OPEN") {
    const { sourceId, order, size, exactSize, recycle } = msg.payload;
    const source: StreamSource = {
      order,
      size,
      exactSize,
      recycle,
      whole: null,
      parts: [],
      ranges: [],
      results: [],
    };
    if (exactSize && shardCountFor(size) > 1) {
      await startStreamPool(session);
      planStreamRanges(source);
    }
    session.sources.set(sourceId, source);
    return;
  }
  if (msg.type === "SOURCE_CHUNK") {
    const source = session.sources.get(msg.payload.sourceId);
    if (!source) return;
    const bytes = new Uint8Array(msg.payload.buffer);
    if (source.ranges.length > 0) {
      addRangeBytes(source, msg.payload.offset, bytes);
      source.recycle?.postMessage(msg.payload.buffer, [msg.payload.buffer]);
    } else source.parts.push({ offset: msg.payload.offset, bytes });
    return;
  }
  if (msg.type === "SOURCE_CLOSE") {
    const source = session.sources.get(msg.payload.sourceId);
    if (!source) return;
    const size = msg.payload.size;
    source.recycle?.close();
    if (source.ranges.length > 0) {
      if (size !== source.size) throw new Error("MongoDB log size changed while decoding");
      return;
    }
    // Buffered source: assemble it, then plan exactly as a whole buffer would be.
    const whole =
      source.parts.length === 1 && source.parts[0]!.bytes.length === size
        ? source.parts[0]!.bytes
        : new Uint8Array(size);
    if (whole !== source.parts[0]?.bytes) {
      for (const part of source.parts) whole.set(part.bytes, part.offset);
    }
    source.parts = [];
    source.size = size;
    if (shardCountFor(size) === 1) {
      source.whole = whole;
      return;
    }
    await startStreamPool(session);
    planStreamRanges(source);
    addRangeBytes(source, 0, whole);
    return;
  }
  if (msg.type === "STREAMS_FINISH") {
    const t0 = performance.now();
    currentFilters = msg.payload.filters;
    const eng = session.engine;
    const sources = [...session.sources.values()].sort((a, b) => {
      for (let i = 0; i < Math.min(a.order.length, b.order.length); i++) {
        if (a.order[i] !== b.order[i]) return a.order[i]! - b.order[i]!;
      }
      return a.order.length - b.order.length;
    });
    const totalBytes = sources.reduce((sum, source) => sum + source.size, 0);
    let bytesSoFar = 0;
    for (const source of sources) {
      if (source.whole) {
        // SAFETY: whole sources are transferred ArrayBuffers or `new Uint8Array(size)` copies.
        streamParseBuffer(source.whole.buffer as ArrayBuffer, bytesSoFar, totalBytes, eng);
        source.whole = null;
      } else {
        const results = await Promise.all(source.results);
        if (isCancelled || session !== streamSession) return;
        for (const res of results) eng.merge_shard_bytes(new Uint8Array(res.wire));
      }
      bytesSoFar += source.size;
    }
    streamSession = null;
    terminateShardPool();
    if (isCancelled) return;
    commitEngine(eng);
    const result = runReaggregate(eng, currentFilters);
    self.postMessage({ type: "RESULT", payload: result } satisfies MongoWorkerResponse);
    self.postMessage({
      type: "PERF",
      payload: { kind: "parse", totalMs: Math.round(performance.now() - t0) },
    } satisfies MongoWorkerResponse);
  }
}

type StreamMessage = Extract<
  MongoWorkerMessage,
  { type: "STREAMS_START" | "SOURCE_OPEN" | "SOURCE_CHUNK" | "SOURCE_CLOSE" | "STREAMS_FINISH" }
>;

/** Stream messages run in arrival order even while an earlier one awaits the pool. */
let streamChain = Promise.resolve();

self.onmessage = async (e: MessageEvent<MongoWorkerMessage>) => {
  const msg = e.data;

  if (
    msg.type === "STREAMS_START" ||
    msg.type === "SOURCE_OPEN" ||
    msg.type === "SOURCE_CHUNK" ||
    msg.type === "SOURCE_CLOSE" ||
    msg.type === "STREAMS_FINISH"
  ) {
    streamChain = streamChain
      .then(() => handleStreamMessage(msg))
      .catch((err: Error) => {
        if (streamSession) streamFailure = err.message;
        streamSession = null;
        reportFailure(err);
      });
    return;
  }

  try {
    await handleMessage(msg);
  } catch (err) {
    reportFailure(err);
  }
};

function reportFailure(err: unknown) {
  terminateShardPool();
  self.postMessage({
    type: "ERROR",
    payload: { message: err instanceof Error ? err.message : String(err) },
  } satisfies MongoWorkerResponse);
}

async function handleMessage(msg: Exclude<MongoWorkerMessage, StreamMessage>): Promise<void> {
  if (msg.type === "CANCEL") {
    isCancelled = true;
    epoch++;
    terminateShardPool();
    return;
  }

  if (msg.type === "CLEAR") {
    if (engine) engine.clear();
    terminateShardPool();
    return;
  }

  if (msg.type === "DETAIL") {
    const { id, filters: f, kind, key } = msg.payload;
    const eng = await ensureEngine();
    const json = eng.detail(
      f.operation,
      f.issue,
      f.minDurationMs,
      f.collection,
      f.search,
      f.user,
      f.client,
      f.date,
      kind,
      key,
    );
    self.postMessage({
      type: "DETAIL",
      payload: { id, detail: JSON.parse(json) },
    } satisfies MongoWorkerResponse);
    return;
  }

  if (msg.type === "USER_LOG") {
    const { id, filters: f, query } = msg.payload;
    const eng = await ensureEngine();
    const json = eng.user_log(
      f.operation,
      f.issue,
      f.minDurationMs,
      f.collection,
      f.search,
      f.user,
      f.client,
      f.date,
      query.name,
      query.kind,
      query.oldestFirst,
      query.offset,
      query.limit,
    );
    self.postMessage({
      type: "USER_LOG",
      payload: { id, log: JSON.parse(json) },
    } satisfies MongoWorkerResponse);
    return;
  }

  if (msg.type === "LINE") {
    const { id, kind, index } = msg.payload;
    const eng = await ensureEngine();
    self.postMessage({
      type: "LINE",
      payload: { id, line: JSON.parse(eng.log_line(kind, index)) },
    } satisfies MongoWorkerResponse);
    return;
  }

  if (msg.type === "REAGGREGATE") {
    const t0 = performance.now();
    currentFilters = msg.payload.filters;
    const eng = await ensureEngine();
    const result = runReaggregate(eng, currentFilters);

    self.postMessage({ type: "RESULT", payload: result } satisfies MongoWorkerResponse);
    self.postMessage({
      type: "PERF",
      payload: { kind: "reagg", totalMs: Math.round(performance.now() - t0) },
    } satisfies MongoWorkerResponse);
    return;
  }

  if (msg.type === "PARSE_FILE" || msg.type === "PARSE_FILES") {
    isCancelled = false;
    currentFilters = msg.payload.filters;
    const eng = await newEngine();

    const t0 = performance.now();
    const files = msg.type === "PARSE_FILE" ? [msg.payload.file] : msg.payload.files;
    const totalBytes = files.reduce((acc, f) => acc + f.size, 0);

    let bytesSoFar = 0;
    for (const file of files) {
      if (isCancelled) break;
      await parseFileSharded(file, eng, bytesSoFar, totalBytes);
      bytesSoFar += file.size;
    }
    terminateShardPool();

    if (isCancelled) return;

    commitEngine(eng);
    const result = runReaggregate(eng, currentFilters);

    self.postMessage({ type: "RESULT", payload: result } satisfies MongoWorkerResponse);
    self.postMessage({
      type: "PERF",
      payload: { kind: "parse", totalMs: Math.round(performance.now() - t0) },
    } satisfies MongoWorkerResponse);
    return;
  }

  if (msg.type === "PARSE_TEXT") {
    isCancelled = false;
    currentFilters = msg.payload.filters;
    const eng = await ensureEngine();
    eng.clear();

    const t0 = performance.now();
    const encoder = new TextEncoder();
    const bytes = encoder.encode(msg.payload.text);

    feed(eng, bytes);
    eng.end_shard();

    if (isCancelled) return;

    const result = runReaggregate(eng, currentFilters);

    self.postMessage({ type: "RESULT", payload: result } satisfies MongoWorkerResponse);
    self.postMessage({
      type: "PERF",
      payload: { kind: "parse", totalMs: Math.round(performance.now() - t0) },
    } satisfies MongoWorkerResponse);
    return;
  }
}
