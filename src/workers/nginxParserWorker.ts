import { nginxCore } from "../wasm/nginxCore";
import type { NginxFilters, NginxQuery, NginxResult } from "../nginx/types";
import type { ParseProgress } from "../store/analysisStore";
import { LineCutter, type LinePiece } from "../utils/lineCutter";
import { FEED_BYTES } from "../utils/wasmFeed";
import type { NginxShardRequest, NginxShardResponse, NginxShardSource } from "./nginxShardWorker";
import NginxShardWorker from "./nginxShardWorker.ts?worker";
import { sampleLog, warmUp } from "./sampleLogs";

export type NginxInput =
  | { kind: "file"; file: File }
  | { kind: "buffer"; buffer: ArrayBuffer; name: string; size: number };

export type NginxWorkerMessage =
  /**
   * Get ready for the first import, while there is none. Answered by a SAMPLE, unless one
   * arrives; with `sampleOnly`, that is all it is for.
   */
  | { type: "WARM_UP"; filters: NginxFilters; sampleOnly: boolean }
  | { type: "PARSE"; id: number; inputs: NginxInput[]; filters: NginxFilters; append: boolean }
  | { type: "REAGGREGATE"; id: number; filters: NginxFilters }
  | { type: "QUERY"; id: number; query: NginxQuery }
  | { type: "CANCEL"; id: number }
  | { type: "CLEAR"; id: number }
  /**
   * A streamed import: logs arrive as chunks while they decode. `id` names the import;
   * the stream messages after STREAMS_START belong to it and do not cancel it.
   */
  | { type: "STREAMS_START"; id: number; append: boolean }
  | { type: "STREAM_OPEN"; id: number; streamId: number; size: number }
  | { type: "STREAM_CHUNK"; id: number; streamId: number; buffer: ArrayBuffer }
  | { type: "STREAM_CLOSE"; id: number; streamId: number }
  | { type: "STREAMS_FINISH"; id: number; filters: NginxFilters };

export type NginxWorkerResponse =
  | { type: "READY" }
  | { type: "PROGRESS"; id: number; payload: ParseProgress }
  | { type: "RESULT"; id: number; payload: NginxResult }
  /** The report of a made-up log. */
  | { type: "SAMPLE"; payload: NginxResult }
  | { type: "ERROR"; id: number; message: string }
  | { type: "CANCELLED"; id: number };

declare const self: {
  onmessage: ((event: MessageEvent<NginxWorkerMessage>) => void) | null;
  postMessage: (message: NginxWorkerResponse) => void;
};

const pool: Worker[] = [];
const requests = new Map<
  number,
  { resolve: (response: NginxShardResponse) => void; reject: (error: Error) => void }
>();
const opened = nginxCore.open();
let rpcId = 0;
let epoch = 0;
let queue = Promise.resolve();
let activeId = 0;
let activeEpoch = 0;
let totalBytes = 0;
let processedBytes: number[] = [];

function request(
  worker: Worker,
  message: NginxShardRequest,
  transfer: Transferable[] = [],
): Promise<NginxShardResponse> {
  if (message.type === "CANCEL" || message.type === "FEED")
    throw new Error(`${message.type} does not use a response`);
  return new Promise((resolve, reject) => {
    requests.set(message.id, { resolve, reject });
    worker.postMessage(message, transfer);
  });
}

async function ensurePool(count: number): Promise<void> {
  const module = await nginxCore.compile();
  const ready: Promise<NginxShardResponse>[] = [];
  while (pool.length < count) {
    const worker = new NginxShardWorker();
    const index = pool.length;
    pool.push(worker);
    worker.onmessage = ({ data }: MessageEvent<NginxShardResponse>) => {
      if (data.type === "PROGRESS") {
        if (data.epoch !== activeEpoch || data.epoch !== epoch) return;
        processedBytes[index] = data.processed;
        const processed = processedBytes.reduce((sum, value) => sum + value, 0);
        self.postMessage({
          type: "PROGRESS",
          id: activeId,
          payload: {
            stage: "parsing",
            processed,
            total: totalBytes,
            percent: totalBytes ? Math.min(95, Math.round((processed / totalBytes) * 95)) : 95,
          },
        });
        return;
      }
      const pendingRequest = requests.get(data.id);
      requests.delete(data.id);
      if (data.type === "ERROR") pendingRequest?.reject(new Error(data.message));
      else pendingRequest?.resolve(data);
    };
    worker.onerror = (error) => {
      for (const pendingRequest of requests.values())
        pendingRequest.reject(new Error(error.message || "Nginx shard worker failed"));
      requests.clear();
    };
    ready.push(request(worker, { type: "INIT", id: ++rpcId, module }));
  }
  await Promise.all(ready);
}

async function fileBoundary(file: File, start: number): Promise<number> {
  if (start <= 0) return 0;
  if (start >= file.size) return file.size;
  // Include the previous byte so a boundary already after a newline stays exact.
  let offset = start - 1;
  while (offset < file.size) {
    const bytes = new Uint8Array(
      await file.slice(offset, Math.min(file.size, offset + 65536)).arrayBuffer(),
    );
    const newline = bytes.indexOf(10);
    if (newline >= 0) return offset + newline + 1;
    offset += bytes.length;
  }
  return file.size;
}

async function splitInputs(inputs: NginxInput[], count: number): Promise<NginxShardSource[][]> {
  const shards: NginxShardSource[][] = Array.from({ length: count }, () => []);
  for (const input of inputs) {
    const size = input.kind === "file" ? input.file.size : input.buffer.byteLength;
    const boundaries = [0];
    if (input.kind === "file") {
      boundaries.push(
        ...(await Promise.all(
          Array.from({ length: count - 1 }, (_, index) =>
            fileBoundary(input.file, Math.floor((size * (index + 1)) / count)),
          ),
        )),
      );
    } else {
      const bytes = new Uint8Array(input.buffer);
      for (let index = 1; index < count; index++) {
        const offset = Math.floor((size * index) / count);
        const newline = bytes.indexOf(10, Math.max(0, offset - 1));
        boundaries.push(newline < 0 ? size : newline + 1);
      }
    }
    boundaries.push(size);
    for (let index = 0; index < count; index++) {
      const start = boundaries[index]!;
      const end = boundaries[index + 1]!;
      if (end <= start) continue;
      if (input.kind === "file")
        shards[index]!.push({ kind: "file", file: input.file, start, end });
      else
        shards[index]!.push({
          kind: "buffer",
          buffer: count === 1 ? input.buffer : input.buffer.slice(start, end),
        });
    }
    if (input.kind === "buffer") input.buffer = new ArrayBuffer(0);
  }
  return shards;
}

/** Each open stream's unfinished last line. */
const cutters = new Map<number, LineCutter>();
let nextShard = 0;

function feedShard(pieces: LinePiece[]): void {
  const worker = pool[nextShard++ % pool.length]!;
  worker.postMessage(
    { type: "FEED", epoch: activeEpoch, pieces } satisfies NginxShardRequest,
    pieces.map((piece) => piece.buffer),
  );
}

/** Sends whole lines to the shards round-robin. Lines are independent, so any shard may parse them. */
function feedShards(pieces: LinePiece[]): void {
  // A line carried over from the chunk before goes with the rest of its chunk.
  if (pieces.length <= 2) {
    if (pieces.length > 0) feedShard(pieces);
  } else for (const piece of pieces) feedShard([piece]);
}

function checkEpoch(token: number): void {
  if (token !== epoch) throw new Error("Nginx parsing cancelled");
}

async function aggregate(
  filters: NginxQuery,
  includePending: boolean,
  token: number,
): Promise<NginxResult> {
  const json = JSON.stringify(filters);
  const { NginxAggregator } = await opened;
  const partials = await Promise.all(
    pool.map((worker) =>
      request(worker, { type: "PARTIAL", id: ++rpcId, filters: json, pending: includePending }),
    ),
  );
  checkEpoch(token);
  const aggregator = new NginxAggregator();
  try {
    for (const response of partials) {
      if (response.type === "PARTIALS")
        for (const buffer of response.buffers) aggregator.add_partial(new Uint8Array(buffer));
    }
    // SAFETY: Rust serializes the shared NginxResult contract consumed by the dashboard.
    return JSON.parse(aggregator.finish(json)) as NginxResult;
  } finally {
    aggregator.free();
  }
}

/** Aggregates the pending ingest, then commits and publishes it. */
async function publish(id: number, filters: NginxFilters, token: number): Promise<void> {
  self.postMessage({
    type: "PROGRESS",
    id,
    payload: { stage: "aggregating", processed: 95, total: 100, percent: 95 },
  });
  const result = await aggregate(filters, true, token);
  checkEpoch(token);
  // Commit and publish in one event-loop turn so cancellation cannot split them.
  for (const worker of pool)
    worker.postMessage({ type: "COMMIT", id: ++rpcId } satisfies NginxShardRequest);
  self.postMessage({ type: "RESULT", id, payload: result });
}

/** Whether an import arrived, which a warm-up makes way for. */
let importArrived = false;

/** Runs the parsers' code on a made-up log. */
async function warmUpParser(filters: NginxFilters, sampleOnly: boolean): Promise<void> {
  const { NginxEngine, NginxAggregator, memory } = await opened;
  const log = sampleLog("nginx");
  const json = JSON.stringify(filters);
  let report: string | undefined;
  const pass = () => {
    const engine = new NginxEngine();
    for (let offset = 0; offset < log.length; offset += FEED_BYTES) {
      const part = log.subarray(offset, offset + FEED_BYTES);
      const pointer = engine.ingest_ptr(part.length);
      new Uint8Array(memory.buffer).set(part, pointer);
      engine.feed(part.length);
    }
    engine.end_source();
    const aggregator = new NginxAggregator();
    aggregator.add_partial(engine.partial(json));
    report = aggregator.finish(json);
    aggregator.free();
    engine.free();
  };
  if (sampleOnly) pass();
  else await warmUp(pass, () => importArrived);
  if (importArrived || !report) return;
  // SAFETY: Rust serializes the shared NginxResult contract consumed by the dashboard.
  self.postMessage({ type: "SAMPLE", payload: JSON.parse(report) as NginxResult });
}

async function processMessage(
  message: Exclude<NginxWorkerMessage, { type: "WARM_UP" }>,
  token: number,
): Promise<void> {
  if (
    message.type === "STREAM_OPEN" ||
    message.type === "STREAM_CHUNK" ||
    message.type === "STREAM_CLOSE"
  ) {
    // A newer request cancelled this import; its rollback already ran.
    if (token !== epoch || message.id !== activeId) return;
    if (message.type === "STREAM_OPEN") {
      totalBytes += message.size;
      cutters.set(message.streamId, new LineCutter());
    } else if (message.type === "STREAM_CHUNK") {
      feedShards(cutters.get(message.streamId)?.push(message.buffer) ?? []);
    } else {
      feedShards(cutters.get(message.streamId)?.finish() ?? []);
      cutters.delete(message.streamId);
    }
    return;
  }
  try {
    await opened;
    checkEpoch(token);
    if (message.type === "CLEAR") {
      await Promise.all(pool.map((worker) => request(worker, { type: "CLEAR", id: ++rpcId })));
      return;
    }
    if (message.type === "CANCEL") return;
    if (message.type === "REAGGREGATE" || message.type === "QUERY") {
      const query = message.type === "QUERY" ? message.query : message.filters;
      const result = await aggregate(query, false, token);
      checkEpoch(token);
      self.postMessage({ type: "RESULT", id: message.id, payload: result });
      return;
    }
    if (message.type === "STREAMS_START") {
      activeId = message.id;
      activeEpoch = token;
      totalBytes = 0;
      cutters.clear();
      nextShard = 0;
      await ensurePool(Math.max(1, Math.min(4, navigator.hardwareConcurrency || 4)));
      checkEpoch(token);
      if (!message.append)
        await Promise.all(pool.map((worker) => request(worker, { type: "CLEAR", id: ++rpcId })));
      processedBytes = Array.from({ length: pool.length }, () => 0);
      await Promise.all(
        pool.map((worker) => request(worker, { type: "BEGIN", id: ++rpcId, epoch: token })),
      );
      return;
    }
    if (message.type === "STREAMS_FINISH") {
      await Promise.all(
        pool.map((worker) => request(worker, { type: "END", id: ++rpcId, epoch: token })),
      );
      checkEpoch(token);
      await publish(message.id, message.filters, token);
      return;
    }
    activeId = message.id;
    activeEpoch = token;
    totalBytes = message.inputs.reduce(
      (sum, input) => sum + (input.kind === "file" ? input.file.size : input.buffer.byteLength),
      0,
    );
    const count =
      totalBytes < 8 * 1024 * 1024
        ? 1
        : Math.max(1, Math.min(4, navigator.hardwareConcurrency || 4));
    await ensurePool(count);
    checkEpoch(token);
    if (!message.append)
      await Promise.all(pool.map((worker) => request(worker, { type: "CLEAR", id: ++rpcId })));
    const shards = await splitInputs(message.inputs, count);
    checkEpoch(token);
    processedBytes = Array.from({ length: pool.length }, () => 0);
    await Promise.all(
      shards.map((sources, index) =>
        request(
          pool[index]!,
          { type: "PARSE", id: ++rpcId, epoch: token, sources, replace: false },
          sources.flatMap((source) => (source.kind === "buffer" ? [source.buffer] : [])),
        ),
      ),
    );
    checkEpoch(token);
    await publish(message.id, message.filters, token);
  } catch (error) {
    await Promise.allSettled(
      pool.map((worker) => request(worker, { type: "ROLLBACK", id: ++rpcId })),
    );
    if (token !== epoch) self.postMessage({ type: "CANCELLED", id: message.id });
    else
      self.postMessage({
        type: "ERROR",
        id: message.id,
        message: error instanceof Error ? error.message : String(error),
      });
  }
}

self.onmessage = ({ data }) => {
  if (data.type === "WARM_UP") {
    // An import that needs something which failed to start reports it.
    void warmUpParser(data.filters, data.sampleOnly).catch(() => {});
    return;
  }
  importArrived = true;
  if (
    data.type === "QUERY" ||
    data.type === "STREAM_OPEN" ||
    data.type === "STREAM_CHUNK" ||
    data.type === "STREAM_CLOSE" ||
    data.type === "STREAMS_FINISH"
  ) {
    const token = epoch;
    queue = queue.then(() => processMessage(data, token));
    return;
  }
  const token = ++epoch;
  // Invalidate in-flight ingest immediately; queued commands run after rollback.
  for (const worker of pool)
    worker.postMessage({ type: "CANCEL", epoch: token - 1 } satisfies NginxShardRequest);
  queue = queue.then(() => processMessage(data, token));
};

void opened.then(() => self.postMessage({ type: "READY" })).catch(() => {});
