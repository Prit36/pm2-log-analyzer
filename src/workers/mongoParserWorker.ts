import { LineCutter, type LinePiece } from "../utils/lineCutter";
import { FEED_BYTES, freeChunk } from "../utils/wasmFeed";
import { mongoCore, type MongoCore, type MongoEngine } from "../wasm/mongoCore";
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
import { sampleLog, warmUp } from "./sampleLogs";
import MongoShardWorkerCtor from "./mongoShardWorker.ts?worker";
import type { MongoShardParsed, MongoShardRequest, MongoShardResponse } from "./mongoShardWorker";

export type MongoWorkerMessage =
  /**
   * Get ready for the first import, while there is none. Answered by a SAMPLE, unless one
   * arrives; with `sampleOnly`, that is all it is for.
   */
  | { type: "WARM_UP"; payload: { sampleOnly: boolean } }
  | { type: "PARSE_FILE"; payload: { file: File; filters: MongoFilters } }
  | { type: "PARSE_FILES"; payload: { files: File[]; filters: MongoFilters } }
  | { type: "PARSE_TEXT"; payload: { text: string; filters: MongoFilters } }
  /** Start a streamed import: logs arrive in chunks while archives are still decoding. */
  | { type: "STREAMS_START" }
  | {
      type: "SOURCE_OPEN";
      payload: {
        sourceId: number;
        /** Upload order; sources are merged in this order. */
        order: number[];
        /** Where chunk buffers go back to their decoder once parsed. */
        recycle?: MessagePort | undefined;
      };
    }
  /** The source's next bytes. */
  | { type: "SOURCE_CHUNK"; payload: { sourceId: number; buffer: ArrayBuffer } }
  /** A log that failed to decode is left out. */
  | { type: "SOURCE_CLOSE"; payload: { sourceId: number; failed: boolean } }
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
  /** The report of a made-up log. */
  | { type: "SAMPLE"; payload: MongoAggregationResult }
  | { type: "DETAIL"; payload: { id: number; detail: MongoDetail | null } }
  | { type: "LINE"; payload: { id: number; line: MongoLogLine | null } }
  | { type: "USER_LOG"; payload: { id: number; log: MongoUserLog | null } }
  | { type: "PERF"; payload: { kind: "parse" | "reagg"; totalMs: number } }
  | { type: "ERROR"; payload: { message: string } };

let isCancelled = false;
let engine: MongoEngine | null = null;
/** Set by `ensureEngine`, which every import waits for. */
let mongo: MongoCore;
let wasmModule: WebAssembly.Module | null = null;
let currentFilters: MongoFilters = { ...DEFAULT_MONGO_FILTERS };

let shardPool: Worker[] = [];
let epoch = 0;

const CORES = globalThis.navigator?.hardwareConcurrency ?? 4;
/** Worker cap for whole files, whose shards read their range themselves. */
const FILE_SHARD_WORKERS = Math.max(2, Math.min(8, CORES));
/** Worker cap for streamed logs, which are decoded at the same time. */
const STREAM_SHARD_WORKERS = Math.max(2, Math.min(4, CORES));
/** Streamed logs are parsed in shards of this size. */
const STREAM_SHARD_BYTES = 32 * 1024 * 1024;
/** Whole files get one worker for each this many bytes. */
const FILE_WORKER_BYTES = 100 * 1024 * 1024;
/** The range of a whole file one worker parses at a time; earlier ones merge meanwhile. */
const FILE_SHARD_BYTES = 32 * 1024 * 1024;
/** Logs up to this size are parsed here, which is faster than starting the workers. */
const SMALL_LOG_BYTES = 8 * 1024 * 1024;

/** Starts shard workers until there are `count`. They queue what they get while they start. */
async function growShardPool(count: number): Promise<void> {
  wasmModule ??= await mongoCore.compile();
  while (shardPool.length < count) {
    const worker = new MongoShardWorkerCtor();
    worker.postMessage({ type: "INIT", module: wasmModule } satisfies MongoShardRequest);
    shardPool.push(worker);
  }
}

function terminateShardPool() {
  for (const w of shardPool) w.terminate();
  shardPool = [];
}

function runShardParsed(
  worker: Worker,
  req: Extract<MongoShardRequest, { type: "PARSE_SHARD" }>,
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
    worker.postMessage(req);
  });
}

async function ensureEngine(): Promise<MongoEngine> {
  mongo = await mongoCore.open();
  return (engine ??= new mongo.MongoEngine());
}

/** Imports fill an engine of their own, so a failed or cancelled one keeps the loaded data. */
async function newEngine(): Promise<MongoEngine> {
  await ensureEngine();
  return new mongo.MongoEngine();
}

/** Whether an import arrived, which a warm-up makes way for. */
let importArrived = false;

/** Runs the parsers' code on a made-up log. */
async function warmUpParser(sampleOnly: boolean): Promise<void> {
  mongo = await mongoCore.open();
  const log = sampleLog("mongo");
  let sample: MongoAggregationResult | undefined;
  const pass = () => {
    const shard = new mongo.MongoEngine();
    feed(shard, log);
    shard.end_shard();
    const merged = new mongo.MongoEngine();
    merged.merge_shard_bytes(shard.encode_shard());
    shard.free();
    sample = runReaggregate(merged, DEFAULT_MONGO_FILTERS);
    merged.free();
  };
  if (sampleOnly) pass();
  else await warmUp(pass, () => importArrived);
  if (importArrived || !sample) return;
  self.postMessage({ type: "SAMPLE", payload: sample } satisfies MongoWorkerResponse);
}

function commitEngine(next: MongoEngine) {
  engine?.free();
  engine = next;
}

function feed(eng: MongoEngine, bytes: Uint8Array) {
  for (let offset = 0; offset < bytes.length; offset += FEED_BYTES) {
    const part = bytes.subarray(offset, offset + FEED_BYTES);
    const ptr = eng.ingest_ptr(part.length);
    new Uint8Array(mongo.memory.buffer).set(part, ptr);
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

function mongoShardPlan(fileSize: number): { start: number; end: number }[] {
  const count = Math.max(Math.min(4, CORES), Math.ceil(fileSize / FILE_SHARD_BYTES));
  const bytes = Math.ceil(fileSize / count);
  return Array.from({ length: count }, (_, i) => ({
    start: i * bytes,
    end: Math.min(fileSize, (i + 1) * bytes),
  }));
}

async function parseFileSharded(
  file: File,
  eng: MongoEngine,
  bytesOffset: number,
  totalAllBytes: number,
) {
  if (file.size <= SMALL_LOG_BYTES) {
    await streamParseFile(file, eng, bytesOffset, totalAllBytes);
    return;
  }

  const ranges = mongoShardPlan(file.size);
  const workers = Math.max(Math.min(4, CORES), Math.ceil(file.size / FILE_WORKER_BYTES));
  await growShardPool(Math.min(workers, ranges.length, FILE_SHARD_WORKERS));
  epoch++;
  const ep = epoch;

  let nextTask = 0;
  let completedBytes = 0;
  /** Parsed shards that wait for an earlier one. */
  const waiting = new Map<number, ArrayBuffer>();
  let nextMerge = 0;

  /** Merges the shards whose turn it is, in log order. */
  const mergeReady = () => {
    for (let wire = waiting.get(nextMerge); wire; wire = waiting.get(nextMerge)) {
      waiting.delete(nextMerge++);
      const bytes = new Uint8Array(wire);
      eng.merge_shard_bytes(bytes);
      freeChunk(bytes);
    }
  };

  /** Hands the next range to `worker`; undefined when none is left. */
  const parseNext = (worker: Worker): Promise<MongoShardParsed> | undefined => {
    const range = ranges[nextTask];
    if (!range) return undefined;
    return runShardParsed(worker, {
      type: "PARSE_SHARD",
      epoch: ep,
      file,
      start: range.start,
      end: range.end,
      shardIndex: nextTask++,
      totalSize: file.size,
    });
  };

  const workerRun = async (worker: Worker) => {
    for (let running = parseNext(worker); running;) {
      const { shardIndex, wire } = await running;
      if (isCancelled || ep !== epoch) return;
      // The worker goes on with its next range while this one is merged.
      running = parseNext(worker);
      waiting.set(shardIndex, wire);
      mergeReady();
      completedBytes += ranges[shardIndex]!.end - ranges[shardIndex]!.start;
      const currentTotal = bytesOffset + completedBytes;
      self.postMessage({
        type: "PROGRESS",
        payload: {
          stage: "parsing",
          processed: currentTotal,
          total: totalAllBytes,
          percent: Math.min(95, Math.round((currentTotal / totalAllBytes) * 95)),
        },
      } satisfies MongoWorkerResponse);
    }
  };

  await Promise.all(shardPool.map(workerRun));
}

type StreamSource = {
  order: number[];
  recycle: MessagePort | undefined;
  cutter: LineCutter;
  /** Lines that no shard has yet: all of them in a small log. */
  pieces: LinePiece[];
  pieceBytes: number;
  /** The shard that gets the next lines. */
  open: { id: number; worker: Worker; bytes: number } | undefined;
  /** Shards opened so far. */
  shards: number;
  /** Holds the shards merged so far, in log order. */
  engine: MongoEngine | undefined;
  /** Settles when every shard opened so far is merged. */
  merged: Promise<void>;
};

/**
 * A streamed import. The lines of a chunk are parsed as soon as it arrives, while the next
 * ones are still decoded. Only the order of the shards matters, not where they are cut.
 */
type StreamSession = {
  engine: MongoEngine;
  sources: Map<number, StreamSource>;
  /** Shards that are not parsed yet, by id. */
  running: Map<number, PromiseWithResolvers<ArrayBuffer> & { source: StreamSource }>;
  shardCount: number;
};
let streamSession: StreamSession | null = null;
let streamFailure: string | null = null;

function openShard(session: StreamSession, source: StreamSource) {
  const id = session.shardCount++;
  const worker = shardPool[id % shardPool.length]!;
  worker.onmessage = ({ data }: MessageEvent<MongoShardResponse>) => {
    if (data.type === "FED") {
      session.running.get(data.shardId)?.source.recycle?.postMessage(data.buffer, [data.buffer]);
    } else if (data.type === "SHARD_PARSED") {
      session.running.get(data.shardIndex)?.resolve(data.wire);
      session.running.delete(data.shardIndex);
    } else {
      for (const shard of session.running.values()) shard.reject(new Error(data.message));
    }
  };
  const result = Promise.withResolvers<ArrayBuffer>();
  session.running.set(id, { ...result, source });
  source.shards++;
  source.merged = Promise.all([result.promise, source.merged]).then(([wire]) => {
    if (session !== streamSession) return;
    source.engine ??= new mongo.MongoEngine();
    const bytes = new Uint8Array(wire);
    source.engine.merge_shard_bytes(bytes);
    freeChunk(bytes);
  });
  // A failed shard is reported when the import finishes.
  source.merged.catch(() => {});
  return (source.open = { id, worker, bytes: 0 });
}

function endShard(source: StreamSource) {
  const shard = source.open;
  source.open = undefined;
  shard?.worker.postMessage({ type: "END", shardId: shard.id } satisfies MongoShardRequest);
}

async function addLines(session: StreamSession, source: StreamSource, pieces: LinePiece[]) {
  source.pieces.push(...pieces);
  for (const { start, end } of pieces) source.pieceBytes += end - start;
  if (source.shards === 0 && source.pieceBytes <= SMALL_LOG_BYTES) return;
  await growShardPool(STREAM_SHARD_WORKERS);
  for (const piece of source.pieces) {
    const shard = source.open ?? openShard(session, source);
    shard.bytes += piece.end - piece.start;
    const recycle = source.recycle !== undefined;
    shard.worker.postMessage(
      { type: "FEED", shardId: shard.id, piece, recycle } satisfies MongoShardRequest,
      [piece.buffer],
    );
    if (shard.bytes >= STREAM_SHARD_BYTES) endShard(source);
  }
  source.pieces = [];
  source.pieceBytes = 0;
}

async function handleStreamMessage(msg: StreamMessage): Promise<void> {
  if (msg.type === "STREAMS_START") {
    isCancelled = false;
    streamFailure = null;
    const engine = await newEngine();
    terminateShardPool();
    epoch++;
    streamSession = { engine, sources: new Map(), running: new Map(), shardCount: 0 };
    return;
  }
  const session = streamSession;
  if (!session) {
    // Report the failure that closed the session instead of leaving the import waiting.
    if (msg.type === "STREAMS_FINISH" && !isCancelled)
      throw new Error(streamFailure ?? "No streamed import is open");
    return;
  }
  if (msg.type === "SOURCE_OPEN") {
    const { sourceId, order, recycle } = msg.payload;
    session.sources.set(sourceId, {
      order,
      recycle,
      cutter: new LineCutter(),
      pieces: [],
      pieceBytes: 0,
      open: undefined,
      shards: 0,
      engine: undefined,
      merged: Promise.resolve(),
    });
    return;
  }
  if (msg.type === "SOURCE_CHUNK") {
    const source = session.sources.get(msg.payload.sourceId);
    if (source) await addLines(session, source, source.cutter.push(msg.payload.buffer));
    return;
  }
  if (msg.type === "SOURCE_CLOSE") {
    const source = session.sources.get(msg.payload.sourceId);
    if (!source) return;
    if (msg.payload.failed) {
      session.sources.delete(msg.payload.sourceId);
      const free = () => source.engine?.free();
      void source.merged.then(free, free);
    } else await addLines(session, source, source.cutter.finish());
    endShard(source);
    if (session.sources.size === 0) streamFailure = "The MongoDB log could not be read";
    return;
  }
  const t0 = performance.now();
  currentFilters = msg.payload.filters;
  const eng = session.engine;
  if (session.sources.size === 0 && streamFailure) throw new Error(streamFailure);
  const sources = [...session.sources.values()].sort((a, b) => {
    for (let i = 0; i < Math.min(a.order.length, b.order.length); i++) {
      if (a.order[i] !== b.order[i]) return a.order[i]! - b.order[i]!;
    }
    return a.order.length - b.order.length;
  });
  for (const source of sources) {
    for (const { buffer, start, end } of source.pieces) {
      feed(eng, new Uint8Array(buffer, start, end - start));
    }
    if (source.pieces.length > 0) eng.end_shard();
    await source.merged;
    if (session !== streamSession) return;
    if (source.engine) eng.merge(source.engine);
  }
  streamSession = null;
  terminateShardPool();
  commitEngine(eng);
  const result = runReaggregate(eng, currentFilters);
  self.postMessage({ type: "RESULT", payload: result } satisfies MongoWorkerResponse);
  self.postMessage({
    type: "PERF",
    payload: { kind: "parse", totalMs: Math.round(performance.now() - t0) },
  } satisfies MongoWorkerResponse);
}

/** Drops a streamed import, so the messages that wait for its shards go on. */
function dropStreams() {
  const session = streamSession;
  streamSession = null;
  session?.running.forEach((shard) => shard.resolve(new ArrayBuffer(0)));
}

type StreamMessage = Extract<
  MongoWorkerMessage,
  { type: "STREAMS_START" | "SOURCE_OPEN" | "SOURCE_CHUNK" | "SOURCE_CLOSE" | "STREAMS_FINISH" }
>;

/** Stream messages run in arrival order even while an earlier one awaits the pool. */
let streamChain = Promise.resolve();

self.onmessage = async (e: MessageEvent<MongoWorkerMessage>) => {
  const msg = e.data;
  if (msg.type === "WARM_UP") {
    // An import that needs something which failed to start reports it.
    await warmUpParser(msg.payload.sampleOnly).catch(() => {});
    return;
  }
  importArrived = true;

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

async function handleMessage(
  msg: Exclude<MongoWorkerMessage, StreamMessage | { type: "WARM_UP" }>,
): Promise<void> {
  if (msg.type === "CANCEL") {
    isCancelled = true;
    epoch++;
    dropStreams();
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
