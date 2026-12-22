/**
 * Persistent Rust/Wasm shard for MongoDB log parsing:
 * Slices file range + LINE_EXTEND lookahead, ingests directly into Wasm linear memory,
 * and encodes columnar shard data into a compact ArrayBuffer for zero-copy transfer.
 */

import type { LinePiece } from "../utils/lineCutter";
import { readRange } from "../utils/readRange";
import { FEED_BYTES, freeChunk } from "../utils/wasmFeed";
import init, { MongoEngine } from "../wasm/pkg_mongo/mongo_core.js";

export type MongoShardRequest =
  | { type: "INIT"; module: WebAssembly.Module }
  | {
      type: "PARSE_SHARD";
      epoch: number;
      file: File;
      start: number;
      end: number;
      shardIndex: number;
      totalSize: number;
    }
  /** Whole lines of a streamed shard; `recycle` asks for a FED with the buffer. */
  | { type: "FEED"; shardId: number; piece: LinePiece; recycle: boolean }
  /** The streamed shard is complete; answered by a SHARD_PARSED. */
  | { type: "END"; shardId: number };

export type MongoShardParsed = {
  type: "SHARD_PARSED";
  epoch: number;
  shardIndex: number;
  wire: ArrayBuffer;
};

/** A streamed shard's buffer, which its decoder can fill again. */
export type MongoShardFed = { type: "FED"; shardId: number; buffer: ArrayBuffer };

export type MongoShardError = {
  type: "SHARD_ERROR";
  epoch: number;
  shardIndex: number;
  message: string;
};

export type MongoShardResponse = MongoShardFed | MongoShardParsed | MongoShardError;

interface WorkerGlobal {
  postMessage(message: MongoShardResponse, transfer?: Transferable[]): void;
  onmessage: ((e: MessageEvent<MongoShardRequest>) => Promise<void> | void) | null;
}
declare const self: WorkerGlobal;

const LINE_EXTEND = 256 * 1024;

let engine: MongoEngine | null = null;
let wasmMemory: WebAssembly.Memory | null = null;
const ready = Promise.withResolvers<void>();
/** Streamed shards that are not complete yet. */
const streamed = new Map<number, MongoEngine>();

function transferableBuffer(bytes: Uint8Array): ArrayBuffer {
  if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
    // SAFETY: wasm-bindgen returns an owned Uint8Array for Vec<u8> results.
    return bytes.buffer as ArrayBuffer;
  }
  // SAFETY: Copy a view when its backing buffer is shared with unrelated bytes.
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

/**
 * Parse the lines that start in `[start, end)` while the log is read: skip to the first one
 * (the byte before `start` tells whether one starts there), feed through `end`, then finish a
 * line that crosses `end` from the lookahead, dropping it when it runs past the lookahead
 * before EOF.
 */
async function parseRange(
  into: MongoEngine,
  file: File,
  start: number,
  end: number,
  totalSize: number,
) {
  const readEnd = Math.min(totalSize, end + LINE_EXTEND);
  let offset = Math.max(0, start - 1);
  let skipping = start > 0;
  let lastFed = -1;
  for await (const bytes of readRange(file, offset, readEnd)) {
    const chunkStart = offset;
    offset += bytes.length;
    let from = 0;
    if (skipping) {
      const newline = bytes.indexOf(10);
      if (newline < 0) continue;
      skipping = false;
      from = newline + 1;
    }
    if (chunkStart + from < end) {
      const to = Math.min(bytes.length, end - chunkStart);
      if (to > from) {
        feedBytes(into, bytes.subarray(from, to));
        lastFed = bytes[to - 1]!;
      }
      from = to;
    }
    if (offset > end && from < bytes.length) {
      // Lookahead: only a line that started before `end` continues here.
      if (lastFed === -1 || lastFed === 10) break;
      const newline = bytes.indexOf(10, from);
      if (newline >= 0) {
        feedBytes(into, bytes.subarray(from, newline + 1));
        break;
      }
      feedBytes(into, bytes.subarray(from));
      lastFed = bytes[bytes.length - 1]!;
    }
    freeChunk(bytes);
  }
  // A crossing line with no newline in the lookahead is only complete at EOF.
  if (readEnd >= totalSize) into.end_shard();
}

function feedBytes(into: MongoEngine, bytes: Uint8Array) {
  for (let offset = 0; offset < bytes.length; offset += FEED_BYTES) {
    const part = bytes.subarray(offset, offset + FEED_BYTES);
    const pointer = into.ingest_ptr(part.length);
    new Uint8Array(wasmMemory!.buffer).set(part, pointer);
    into.feed(part.length, 0);
  }
}

/** Sends the encoded shard, which is then no longer needed here. */
function sendShard(shard: MongoEngine, epoch: number, shardIndex: number) {
  const wire = transferableBuffer(shard.encode_shard());
  self.postMessage({ type: "SHARD_PARSED", epoch, shardIndex, wire }, [wire]);
}

self.onmessage = async (e: MessageEvent<MongoShardRequest>) => {
  const msg = e.data;
  try {
    if (msg.type === "INIT") {
      const exports = await init({ module_or_path: msg.module });
      wasmMemory = exports.memory;
      ready.resolve();
      return;
    }
    // Messages that arrived during the start go on in their order.
    await ready.promise;

    if (msg.type === "FEED") {
      let shard = streamed.get(msg.shardId);
      if (!shard) streamed.set(msg.shardId, (shard = new MongoEngine()));
      const { buffer, start, end } = msg.piece;
      feedBytes(shard, new Uint8Array(buffer, start, end - start));
      if (msg.recycle) {
        self.postMessage({ type: "FED", shardId: msg.shardId, buffer }, [buffer]);
      } else freeChunk(new Uint8Array(buffer));
      return;
    }

    if (msg.type === "END") {
      const shard = streamed.get(msg.shardId)!;
      streamed.delete(msg.shardId);
      sendShard(shard, 0, msg.shardId);
      shard.free();
      return;
    }

    engine ??= new MongoEngine();
    await parseRange(engine, msg.file, msg.start, msg.end, msg.totalSize);
    sendShard(engine, msg.epoch, msg.shardIndex);
    engine.clear();
  } catch (err) {
    const epoch = "epoch" in msg ? msg.epoch : 0;
    const shardIndex = "shardIndex" in msg ? msg.shardIndex : 0;
    const message = err instanceof Error ? err.message : String(err);
    self.postMessage({ type: "SHARD_ERROR", epoch, shardIndex, message });
  }
};
