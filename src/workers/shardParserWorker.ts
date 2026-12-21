/**
 * Persistent Rust/Wasm shard: columns + paths stay in Wasm linear memory.
 * Ingest uses ingest_ptr + memory.set (one copy into Wasm, no wasm-bindgen &[u8] copy).
 */

import init, { Pm2Engine } from "../wasm/pkg/pm2_core.js";
import { FEED_BYTES, freeChunk } from "../utils/wasmFeed";
import { normalizeModeCode, statusFamilyCode } from "../wasm/decodePartial";

export type ShardRequest =
  | { type: "INIT"; module: WebAssembly.Module }
  | { type: "CLEAR"; epoch: number }
  | {
      type: "PARSE_SHARD";
      epoch: number;
      file: File;
      start: number;
      end: number;
      shardIndex: number;
      normalizeMode?: string;
    }
  | {
      type: "PARSE_SHARD_BUFFER";
      epoch: number;
      shardIndex: number;
      buf: ArrayBuffer;
      start: number;
      end: number;
      totalSize: number;
      readStart: number;
      normalizeMode?: string;
    }
  | {
      /** Open a stream: lines starting in `[start, end)` of a `fileSize`-byte file. */
      type: "STREAM_BEGIN";
      epoch: number;
      streamId: number;
      start: number;
      end: number;
      fileSize: number;
    }
  | {
      type: "STREAM_CHUNK";
      epoch: number;
      streamId: number;
      /** File offset of the first byte of `buf`. */
      offset: number;
      buf: ArrayBuffer;
    }
  | { type: "STREAM_END"; epoch: number; streamId: number }
  | { type: "STREAM_FINISH"; epoch: number; shardIndex: number; normalizeMode?: string }
  | {
      type: "PARSE_BYTES";
      epoch: number;
      buf: ArrayBuffer;
      shardIndex: number;
    }
  | {
      type: "ENSURE_MODE";
      epoch: number;
      /** 0 exact / 1 stripQuery / 2 collapseIds */
      mode: number;
    }
  | {
      type: "REAGGREGATE";
      epoch: number;
      shardIndex: number;
      normalizeMode: string;
      statusFamily: string;
      minMs: number;
      dateFilter?: string | null | undefined;
      needSummary: boolean;
    }
  | {
      type: "ENDPOINT_TIMELINE";
      epoch: number;
      shardIndex: number;
      requestId: number;
      normalizeMode: string;
      statusFamily: string;
      minMs: number;
      dateFilter?: string | null | undefined;
      /** Index into `METHODS`. */
      method: number;
      path: string;
      /** Also totals per status code and exact path (`store::encode_detail`). */
      detail: boolean;
    };

/** Per-shard parse critical-path pieces (coordinator takes max across shards). */
export type ShardTiming = {
  readMs: number;
  copyIngestMs: number;
  feedMs: number;
  endShardMs: number;
  metaWireMs: number;
  /** Sum of the above for this shard's wall. */
  shardWallMs: number;
};

export type ShardParsed = {
  type: "SHARD_PARSED";
  shardIndex: number;
  epoch: number;
  hitCount: number;
  unmatchedCount: number;
  methodsMask: number;
  cronWire: ArrayBuffer;
  unmatchedWire: ArrayBuffer;
  hourlyWire: ArrayBuffer;
  datesWire: ArrayBuffer;
  dailyWire: ArrayBuffer;
  partialWire?: ArrayBuffer;
  /** Debug probe: current Wasm linear memory size. */
  wasmHeapBytes?: number;
  /** Debug probe: distinct paths interned in this shard. */
  pathCount?: number;
  timing: ShardTiming;
};

export type ShardPartial = {
  type: "SHARD_PARTIAL";
  shardIndex: number;
  epoch: number;
  partial: ArrayBuffer;
  reaggMs: number;
};

/** `[u32 daily length][PM2D daily wire][PM2H hourly wire]` for one endpoint. */
export type ShardTimeline = {
  type: "SHARD_TIMELINE";
  shardIndex: number;
  requestId: number;
  wire: ArrayBuffer;
};

export type ShardError = {
  type: "SHARD_ERROR";
  shardIndex: number;
  epoch: number;
  message: string;
};

/** Cron events and unmatched sample of one closed stream, for ordering across files. */
export type ShardStreamEnded = {
  type: "STREAM_ENDED";
  epoch: number;
  streamId: number;
  cronWire: ArrayBuffer;
  unmatchedWire: ArrayBuffer;
};

/** A stream chunk's buffer, handed back once its bytes are in the ingest window. */
export type ShardChunkDone = {
  type: "STREAM_CHUNK_DONE";
  epoch: number;
  streamId: number;
  buf: ArrayBuffer;
};

export type ShardReady = { type: "SHARD_READY" };

export type ShardModeReady = { type: "SHARD_MODE_READY"; epoch: number };

const CHUNK = 8 * 1024 * 1024;
const LINE_EXTEND = 256 * 1024;

let engine: Pm2Engine | null = null;
/** Epoch of the open stream session; a new epoch clears the engine first. */
let streamEpoch = -1;
let streamTiming = { copyIngestMs: 0, feedMs: 0 };
let wasmMemory: WebAssembly.Memory | null = null;
let ready = false;

/** Write bytes into Wasm ingest window; return length written. */
function writeIngest(src: Uint8Array): number {
  const len = src.length;
  const ptr = engine!.ingest_ptr(len);
  // Re-read heap after possible grow from ingest_ptr.
  new Uint8Array(wasmMemory!.buffer).set(src, ptr);
  return len;
}

function transferableBuffer(bytes: Uint8Array): ArrayBuffer {
  if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
    // SAFETY: wasm-bindgen returns an owned Uint8Array for Vec<u8> results.
    return bytes.buffer as ArrayBuffer;
  }
  // SAFETY: Copy a view when its backing buffer is shared with unrelated bytes.
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

async function ensureInit(module: WebAssembly.Module) {
  if (ready && engine) return;
  const exports = await init({ module_or_path: module });
  wasmMemory = exports.memory;
  engine = new Pm2Engine();
  ready = true;
}

const turns: (() => void)[] = [];
const turnChannel = new MessageChannel();
turnChannel.port1.onmessage = () => turns.shift()?.();

/** Resolves in a later task. File reads only progress between tasks. */
function nextTurn(): Promise<void> {
  return new Promise((resolve) => {
    turns.push(resolve);
    turnChannel.port2.postMessage(null);
  });
}

async function parseFileRange(
  file: File,
  start: number,
  end: number,
  modeCode: number,
): Promise<ShardTiming> {
  let readMs = 0;
  let copyIngestMs = 0;
  let feedMs = 0;

  engine!.begin_shard(start, end, file.size);
  const readEnd = Math.min(file.size, end + LINE_EXTEND);
  // Include the byte before nonzero shard starts so a boundary exactly after a newline
  // does not discard the first complete line. The shard still owns [start, end).
  let off = start > 0 ? start - 1 : start;

  // Reads in flight hide Blob read latency behind parsing.
  const QUEUE_DEPTH = 3;
  const pendingReads: Promise<{ chunk: Uint8Array<ArrayBuffer>; readTime: number }>[] = [];

  const enqueue = (chunkOff: number) => {
    if (chunkOff >= readEnd) return;
    const take = Math.min(CHUNK, readEnd - chunkOff);
    const t0 = performance.now();
    const slice = file.slice(chunkOff, chunkOff + take);
    pendingReads.push(
      slice.arrayBuffer().then((buf) => ({
        chunk: new Uint8Array(buf),
        readTime: performance.now() - t0,
      })),
    );
  };

  let readNextOff = off;
  for (let q = 0; q < QUEUE_DEPTH && readNextOff < readEnd; q++) {
    const take = Math.min(CHUNK, readEnd - readNextOff);
    enqueue(readNextOff);
    readNextOff += take;
  }

  while (off < readEnd && pendingReads.length > 0) {
    const chunkOff = off;
    const take = Math.min(CHUNK, readEnd - off);
    off += take;

    if (readNextOff < readEnd) {
      const takeNext = Math.min(CHUNK, readEnd - readNextOff);
      enqueue(readNextOff);
      readNextOff += takeNext;
    }

    const { chunk, readTime } = await pendingReads.shift()!;
    readMs += readTime;

    for (let at = 0; at < chunk.length; at += FEED_BYTES) {
      const tCopy = performance.now();
      const n = writeIngest(chunk.subarray(at, at + FEED_BYTES));
      const tFeed = performance.now();
      engine!.feed(n, chunkOff + at);
      copyIngestMs += tFeed - tCopy;
      feedMs += performance.now() - tFeed;
      await nextTurn();
    }
    freeChunk(chunk);
    // Normalize new paths while the next chunk is still being read.
    engine!.ensure_mode(modeCode);

    if (chunkOff >= end + LINE_EXTEND) break;
  }

  const tEnd = performance.now();
  engine!.end_shard();
  const endShardMs = performance.now() - tEnd;

  return {
    readMs,
    copyIngestMs,
    feedMs,
    endShardMs,
    metaWireMs: 0,
    shardWallMs: readMs + copyIngestMs + feedMs + endShardMs,
  };
}

export type ShardResponse =
  | ShardReady
  | ShardModeReady
  | ShardParsed
  | ShardPartial
  | ShardTimeline
  | ShardStreamEnded
  | ShardChunkDone
  | ShardError;

interface WorkerGlobal {
  postMessage(message: ShardResponse, transfer?: Transferable[]): void;
  onmessage: ((e: MessageEvent<ShardRequest>) => Promise<void> | void) | null;
}
declare const self: WorkerGlobal;

type ShardMetaBuffers = {
  cronWire: ArrayBuffer;
  unmatchedWire: ArrayBuffer;
  hourlyWire: ArrayBuffer;
  datesWire: ArrayBuffer;
  dailyWire: ArrayBuffer;
};

function metaBuffers(): ShardMetaBuffers {
  const cron = engine!.cron_wire();
  const unmatched = engine!.unmatched_sample_wire();
  const hourly = engine!.hourly_wire();
  const dates = engine!.dates_wire();
  const daily = engine!.daily_wire();
  const cronWire = transferableBuffer(cron);
  const unmatchedWire = transferableBuffer(unmatched);
  const hourlyWire = transferableBuffer(hourly);
  const datesWire = transferableBuffer(dates);
  const dailyWire = transferableBuffer(daily);
  return { cronWire, unmatchedWire, hourlyWire, datesWire, dailyWire };
}

/** "all" or no date: an empty filter. */
function dateFilterBytes(dateFilter: string | null | undefined): Uint8Array {
  return dateFilter && dateFilter !== "all"
    ? new TextEncoder().encode(dateFilter)
    : new Uint8Array();
}

self.onmessage = async (e: MessageEvent<ShardRequest>) => {
  const msg = e.data;
  try {
    if (msg.type === "INIT") {
      await ensureInit(msg.module);
      self.postMessage({ type: "SHARD_READY" } satisfies ShardReady);
      return;
    }
    if (!engine || !ready || !wasmMemory) {
      throw new Error("shard wasm not initialized");
    }

    if (msg.type === "CLEAR") {
      engine.clear();
      return;
    }

    if (msg.type === "ENSURE_MODE") {
      engine.ensure_mode(msg.mode);
      self.postMessage({ type: "SHARD_MODE_READY", epoch: msg.epoch } satisfies ShardModeReady);
      return;
    }

    if (msg.type === "PARSE_SHARD") {
      const { file, start, end, shardIndex, epoch, normalizeMode } = msg;
      engine.clear();
      const modeCode = normalizeModeCode(normalizeMode ?? "collapseIds");
      const timing = await parseFileRange(file, start, end, modeCode);
      engine.ensure_mode(modeCode);
      const partialWireU8 = engine.reaggregate(modeCode, 0, 0, new Uint8Array(), true);
      const partialWire = transferableBuffer(partialWireU8);
      const tMeta = performance.now();
      const { cronWire, unmatchedWire, hourlyWire, datesWire, dailyWire } = metaBuffers();
      timing.metaWireMs = performance.now() - tMeta;
      timing.shardWallMs =
        timing.readMs + timing.copyIngestMs + timing.feedMs + timing.endShardMs + timing.metaWireMs;
      const result: ShardParsed = {
        type: "SHARD_PARSED",
        shardIndex,
        epoch,
        hitCount: engine.hit_count(),
        unmatchedCount: engine.unmatched_count(),
        methodsMask: engine.methods_mask(),
        cronWire,
        unmatchedWire,
        hourlyWire,
        datesWire,
        dailyWire,
        partialWire,
        wasmHeapBytes: wasmMemory!.buffer.byteLength,
        pathCount: engine.path_count(),
        timing,
      };
      self.postMessage(result, [
        cronWire,
        unmatchedWire,
        hourlyWire,
        datesWire,
        dailyWire,
        partialWire,
      ]);
      return;
    }

    if (msg.type === "PARSE_SHARD_BUFFER") {
      const { buf, start, end, totalSize, readStart, shardIndex, epoch, normalizeMode } = msg;
      engine.clear();
      let bytes: Uint8Array | null = new Uint8Array(buf);
      let copyIngestMs = 0;
      let feedMs = 0;

      engine.begin_shard(start, end, totalSize);
      let off = readStart;
      let bufOff = 0;
      while (bufOff < bytes.length) {
        const take = Math.min(FEED_BYTES, bytes.length - bufOff);
        const tCopy = performance.now();
        const n = writeIngest(bytes.subarray(bufOff, bufOff + take));
        copyIngestMs += performance.now() - tCopy;

        const tFeed = performance.now();
        engine.feed(n, off);
        feedMs += performance.now() - tFeed;

        bufOff += take;
        off += take;
      }
      bytes = null;

      const tEnd = performance.now();
      engine.end_shard();
      const endShardMs = performance.now() - tEnd;

      const modeCode = normalizeModeCode(normalizeMode ?? "collapseIds");
      engine.ensure_mode(modeCode);
      const partialWireU8 = engine.reaggregate(modeCode, 0, 0, new Uint8Array(), true);
      const partialWire = transferableBuffer(partialWireU8);

      const tMeta = performance.now();
      const { cronWire, unmatchedWire, hourlyWire, datesWire, dailyWire } = metaBuffers();
      const metaWireMs = performance.now() - tMeta;

      const timing: ShardTiming = {
        readMs: 0,
        copyIngestMs,
        feedMs,
        endShardMs,
        metaWireMs,
        shardWallMs: copyIngestMs + feedMs + endShardMs + metaWireMs,
      };

      const result: ShardParsed = {
        type: "SHARD_PARSED",
        shardIndex,
        epoch,
        hitCount: engine.hit_count(),
        unmatchedCount: engine.unmatched_count(),
        methodsMask: engine.methods_mask(),
        cronWire,
        unmatchedWire,
        hourlyWire,
        datesWire,
        dailyWire,
        partialWire,
        wasmHeapBytes: wasmMemory!.buffer.byteLength,
        pathCount: engine.path_count(),
        timing,
      };

      self.postMessage(result, [
        cronWire,
        unmatchedWire,
        hourlyWire,
        datesWire,
        dailyWire,
        partialWire,
      ]);
      return;
    }

    if (msg.type === "STREAM_BEGIN") {
      if (msg.epoch !== streamEpoch) {
        engine.clear();
        streamEpoch = msg.epoch;
        streamTiming = { copyIngestMs: 0, feedMs: 0 };
      }
      engine.begin_stream(msg.streamId, msg.start, msg.end, msg.fileSize);
      return;
    }

    if (msg.type === "STREAM_CHUNK") {
      if (msg.epoch !== streamEpoch) return;
      const bytes = new Uint8Array(msg.buf);
      for (let bufOff = 0; bufOff < bytes.length; bufOff += FEED_BYTES) {
        const take = Math.min(FEED_BYTES, bytes.length - bufOff);
        const tCopy = performance.now();
        const n = writeIngest(bytes.subarray(bufOff, bufOff + take));
        if (bufOff + take === bytes.length) {
          self.postMessage(
            {
              type: "STREAM_CHUNK_DONE",
              epoch: msg.epoch,
              streamId: msg.streamId,
              buf: msg.buf,
            } satisfies ShardChunkDone,
            [msg.buf],
          );
        }
        const tFeed = performance.now();
        engine.feed_stream(msg.streamId, n, msg.offset + bufOff);
        streamTiming.copyIngestMs += tFeed - tCopy;
        streamTiming.feedMs += performance.now() - tFeed;
      }
      return;
    }

    if (msg.type === "STREAM_END") {
      if (msg.epoch !== streamEpoch) return;
      const wire = engine.end_stream(msg.streamId);
      const cronLength = new DataView(wire.buffer, wire.byteOffset, 4).getUint32(0, true);
      const cronWire = wire.slice(4, 4 + cronLength).buffer;
      const unmatchedWire = wire.slice(4 + cronLength).buffer;
      self.postMessage(
        {
          type: "STREAM_ENDED",
          epoch: msg.epoch,
          streamId: msg.streamId,
          cronWire,
          unmatchedWire,
        } satisfies ShardStreamEnded,
        [cronWire, unmatchedWire],
      );
      // Do the finish-time path and summary work for this stream now, while other
      // archives are still decoding. Default mode; another mode is built at finish.
      engine.settle_streams(normalizeModeCode("collapseIds"));
      return;
    }

    if (msg.type === "STREAM_FINISH") {
      const { epoch, shardIndex, normalizeMode } = msg;
      if (epoch !== streamEpoch) {
        // No stream reached this shard in this epoch.
        engine.clear();
        streamEpoch = epoch;
        streamTiming = { copyIngestMs: 0, feedMs: 0 };
      }
      const tEnd = performance.now();
      engine.finish_streams();
      const endShardMs = performance.now() - tEnd;
      const modeCode = normalizeModeCode(normalizeMode ?? "collapseIds");
      engine.ensure_mode(modeCode);
      const partialWire = transferableBuffer(
        engine.reaggregate(modeCode, 0, 0, new Uint8Array(), true),
      );
      const tMeta = performance.now();
      const { cronWire, unmatchedWire, hourlyWire, datesWire, dailyWire } = metaBuffers();
      const metaWireMs = performance.now() - tMeta;
      const { copyIngestMs, feedMs } = streamTiming;
      const result: ShardParsed = {
        type: "SHARD_PARSED",
        shardIndex,
        epoch,
        hitCount: engine.hit_count(),
        unmatchedCount: engine.unmatched_count(),
        methodsMask: engine.methods_mask(),
        cronWire,
        unmatchedWire,
        hourlyWire,
        datesWire,
        dailyWire,
        partialWire,
        wasmHeapBytes: wasmMemory.buffer.byteLength,
        pathCount: engine.path_count(),
        timing: {
          readMs: 0,
          copyIngestMs,
          feedMs,
          endShardMs,
          metaWireMs,
          shardWallMs: copyIngestMs + feedMs + endShardMs + metaWireMs,
        },
      };
      self.postMessage(result, [
        cronWire,
        unmatchedWire,
        hourlyWire,
        datesWire,
        dailyWire,
        partialWire,
      ]);
      return;
    }

    if (msg.type === "PARSE_BYTES") {
      const { buf, shardIndex, epoch } = msg;
      engine.clear();
      const bytes = new Uint8Array(buf);
      let copyIngestMs = 0;
      let feedMs = 0;
      engine.begin_shard(0, bytes.length, bytes.length);
      let off = 0;
      while (off < bytes.length) {
        const take = Math.min(FEED_BYTES, bytes.length - off);
        const tCopy = performance.now();
        const n = writeIngest(bytes.subarray(off, off + take));
        copyIngestMs += performance.now() - tCopy;
        const tFeed = performance.now();
        engine.feed(n, off);
        feedMs += performance.now() - tFeed;
        off += take;
      }
      const tEnd = performance.now();
      engine.end_shard();
      const endShardMs = performance.now() - tEnd;
      const tMeta = performance.now();
      const { cronWire, unmatchedWire, hourlyWire, datesWire, dailyWire } = metaBuffers();
      const metaWireMs = performance.now() - tMeta;
      const timing: ShardTiming = {
        readMs: 0,
        copyIngestMs,
        feedMs,
        endShardMs,
        metaWireMs,
        shardWallMs: copyIngestMs + feedMs + endShardMs + metaWireMs,
      };
      const result: ShardParsed = {
        type: "SHARD_PARSED",
        shardIndex,
        epoch,
        hitCount: engine.hit_count(),
        unmatchedCount: engine.unmatched_count(),
        methodsMask: engine.methods_mask(),
        cronWire,
        unmatchedWire,
        hourlyWire,
        datesWire,
        dailyWire,
        timing,
      };
      self.postMessage(result, [cronWire, unmatchedWire, hourlyWire, datesWire, dailyWire]);
      return;
    }

    if (msg.type === "REAGGREGATE") {
      const t0 = performance.now();
      const partial = engine.reaggregate(
        normalizeModeCode(msg.normalizeMode),
        statusFamilyCode(msg.statusFamily),
        msg.minMs,
        dateFilterBytes(msg.dateFilter),
        msg.needSummary,
      );
      const reaggMs = performance.now() - t0;
      const ab = transferableBuffer(partial);
      self.postMessage(
        {
          type: "SHARD_PARTIAL",
          shardIndex: msg.shardIndex,
          epoch: msg.epoch,
          partial: ab,
          reaggMs,
        } satisfies ShardPartial,
        [ab],
      );
      return;
    }

    if (msg.type === "ENDPOINT_TIMELINE") {
      const query = [
        normalizeModeCode(msg.normalizeMode),
        statusFamilyCode(msg.statusFamily),
        msg.minMs,
        dateFilterBytes(msg.dateFilter),
        msg.method,
        new TextEncoder().encode(msg.path),
      ] as const;
      const wire = transferableBuffer(
        msg.detail ? engine.endpoint_detail(...query) : engine.endpoint_timeline(...query),
      );
      self.postMessage(
        {
          type: "SHARD_TIMELINE",
          shardIndex: msg.shardIndex,
          requestId: msg.requestId,
          wire,
        } satisfies ShardTimeline,
        [wire],
      );
      return;
    }
  } catch (err) {
    const shardIndex = "shardIndex" in msg ? msg.shardIndex : 0;
    const epoch = "epoch" in msg ? msg.epoch : 0;
    self.postMessage({
      type: "SHARD_ERROR",
      shardIndex,
      epoch,
      message: err instanceof Error ? err.message : String(err),
    } satisfies ShardError);
  }
};
