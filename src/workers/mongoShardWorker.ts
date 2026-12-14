/**
 * Persistent Rust/Wasm shard for MongoDB log parsing:
 * Slices file range + LINE_EXTEND lookahead, ingests directly into Wasm linear memory,
 * and encodes columnar shard data into a compact ArrayBuffer for zero-copy transfer.
 */

import { FEED_BYTES, freeChunk } from "../utils/wasmFeed";
import init, { MongoEngine } from "../wasm/pkg_mongo/mongo_core.js";

export type MongoShardRequest =
  | { type: "INIT"; module: WebAssembly.Module }
  | { type: "CLEAR"; epoch: number }
  | {
      type: "PARSE_SHARD";
      epoch: number;
      file: File;
      start: number;
      end: number;
      shardIndex: number;
      totalSize: number;
    }
  | {
      type: "PARSE_SHARD_BUFFER";
      epoch: number;
      buf: ArrayBuffer;
      start: number;
      end: number;
      shardIndex: number;
      totalSize: number;
    };

export type MongoShardParsed = {
  type: "SHARD_PARSED";
  epoch: number;
  shardIndex: number;
  wire: ArrayBuffer;
};

export type MongoShardReady = { type: "SHARD_READY" };

export type MongoShardError = {
  type: "SHARD_ERROR";
  epoch: number;
  shardIndex: number;
  message: string;
};

export type MongoShardResponse = MongoShardReady | MongoShardParsed | MongoShardError;

interface WorkerGlobal {
  postMessage(message: MongoShardResponse, transfer?: Transferable[]): void;
  onmessage: ((e: MessageEvent<MongoShardRequest>) => Promise<void> | void) | null;
}
declare const self: WorkerGlobal;

const LINE_EXTEND = 256 * 1024;

let engine: MongoEngine | null = null;
let wasmMemory: WebAssembly.Memory | null = null;
let ready = false;

function writeIngest(src: Uint8Array): number {
  const len = src.length;
  const ptr = engine!.ingest_ptr(len);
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

const READ_CHUNK = 8 * 1024 * 1024;
const READ_AHEAD = 3;

/**
 * Parse the lines `parse_shard` would own in `[start, end)`, reading the log in
 * pipelined chunks instead of copying the whole range into Wasm: skip to the first line that
 * starts in the range (the byte before `start` tells whether one starts there), feed through `end`, then finish a line that crosses
 * `end` from the lookahead, dropping it when it runs past the lookahead before EOF.
 */
async function parseRange(
  read: (from: number, to: number) => Promise<Uint8Array<ArrayBuffer>>,
  start: number,
  end: number,
  totalSize: number,
) {
  const readEnd = Math.min(totalSize, end + LINE_EXTEND);
  const reads: Promise<Uint8Array<ArrayBuffer>>[] = [];
  const readStart = Math.max(0, start - 1);
  let next = readStart;
  const fill = () => {
    while (reads.length < READ_AHEAD && next < readEnd) {
      const stop = Math.min(readEnd, next + READ_CHUNK);
      reads.push(read(next, stop));
      next = stop;
    }
  };
  fill();
  let offset = readStart;
  let skipping = start > 0;
  let lastFed = -1;
  let bytes = new Uint8Array();
  while (reads.length > 0) {
    freeChunk(bytes);
    bytes = await reads.shift()!;
    fill();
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
      feedBytes(bytes.subarray(from, to));
      lastFed = bytes[to - 1]!;
      from = to;
    }
    if (offset <= end || from >= bytes.length) continue;
    // Lookahead: only a line that started before `end` continues here.
    if (lastFed === -1 || lastFed === 10) break;
    const newline = bytes.indexOf(10, from);
    if (newline >= 0) {
      feedBytes(bytes.subarray(from, newline + 1));
      break;
    }
    feedBytes(bytes.subarray(from));
    lastFed = bytes[bytes.length - 1]!;
  }
  // A crossing line with no newline in the lookahead is only complete at EOF.
  if (readEnd >= totalSize) engine!.end_shard();
}

function feedBytes(bytes: Uint8Array) {
  for (let offset = 0; offset < bytes.length; offset += FEED_BYTES) {
    engine!.feed(writeIngest(bytes.subarray(offset, offset + FEED_BYTES)), 0);
  }
}

async function ensureInit(module: WebAssembly.Module): Promise<void> {
  if (ready && engine) return;
  const exports = await init({ module_or_path: module });
  wasmMemory = exports.memory;
  engine = new MongoEngine();
  ready = true;
}

self.onmessage = async (e: MessageEvent<MongoShardRequest>) => {
  const msg = e.data;
  try {
    if (msg.type === "INIT") {
      await ensureInit(msg.module);
      self.postMessage({ type: "SHARD_READY" } satisfies MongoShardReady);
      return;
    }

    if (!engine || !ready || !wasmMemory) {
      throw new Error("Mongo shard worker not initialized");
    }

    if (msg.type === "CLEAR") {
      engine.clear();
      return;
    }

    if (msg.type === "PARSE_SHARD") {
      const { file, start, end, shardIndex, epoch, totalSize } = msg;
      const read = async (from: number, to: number) =>
        new Uint8Array(await file.slice(from, to).arrayBuffer());
      await parseRange(read, start, end, totalSize);

      const wire = engine.encode_shard();
      const wireBuf = transferableBuffer(wire);
      engine.clear();

      self.postMessage(
        {
          type: "SHARD_PARSED",
          epoch,
          shardIndex,
          wire: wireBuf,
        } satisfies MongoShardParsed,
        [wireBuf],
      );
      return;
    }

    if (msg.type === "PARSE_SHARD_BUFFER") {
      const { buf, start, end, shardIndex, epoch, totalSize } = msg;
      // The buffer starts at the byte before `start`, like `parseRange`'s first read.
      const bufStart = Math.max(0, start - 1);
      const read = async (from: number, to: number) =>
        new Uint8Array(buf, from - bufStart, to - from);
      await parseRange(read, start, end, totalSize);

      const wire = engine.encode_shard();
      const wireBuf = transferableBuffer(wire);
      engine.clear();

      self.postMessage(
        {
          type: "SHARD_PARSED",
          epoch,
          shardIndex,
          wire: wireBuf,
        } satisfies MongoShardParsed,
        [wireBuf],
      );
    }
  } catch (err) {
    const epoch = "epoch" in msg ? msg.epoch : 0;
    const shardIndex = "shardIndex" in msg ? msg.shardIndex : 0;
    const message = err instanceof Error ? err.message : String(err);
    self.postMessage({
      type: "SHARD_ERROR",
      epoch,
      shardIndex,
      message,
    } satisfies MongoShardError);
  }
};
