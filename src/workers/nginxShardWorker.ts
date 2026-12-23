import type { LinePiece } from "../utils/lineCutter";
import { readRange } from "../utils/readRange";
import { FEED_BYTES, freeChunk } from "../utils/wasmFeed";
import { nginxCore, type NginxCore, type NginxEngine } from "../wasm/nginxCore";

export type NginxShardSource =
  | { kind: "file"; file: File; start: number; end: number }
  | { kind: "buffer"; buffer: ArrayBuffer };

export type NginxShardRequest =
  | { type: "INIT"; id: number; module: WebAssembly.Module }
  | { type: "PARSE"; id: number; epoch: number; sources: NginxShardSource[]; replace: boolean }
  /** Starts a streamed import: later FEED pieces go into one pending engine. */
  | { type: "BEGIN"; id: number; epoch: number }
  /** Whole lines, `[start, end)` of each buffer. Sends no reply; END reports failures. */
  | { type: "FEED"; epoch: number; pieces: LinePiece[] }
  | { type: "END"; id: number; epoch: number }
  | { type: "PARTIAL"; id: number; filters: string; pending: boolean }
  | { type: "COMMIT" | "ROLLBACK" | "CLEAR"; id: number }
  | { type: "CANCEL"; epoch: number };

export type NginxShardResponse =
  | { type: "OK"; id: number }
  | { type: "PARTIALS"; id: number; buffers: ArrayBuffer[] }
  | { type: "PROGRESS"; epoch: number; processed: number }
  | { type: "ERROR"; id: number; message: string };

declare const self: {
  onmessage: ((event: MessageEvent<NginxShardRequest>) => void) | null;
  postMessage: (message: NginxShardResponse, transfer?: Transferable[]) => void;
};

/** Bytes parsed between two progress messages. */
const WINDOW = 8 * 1024 * 1024;
// Buffer sources yield to the event loop at this cadence (nested timers clamp to 4 ms).
const YIELD_BYTES = 32 * 1024 * 1024;
/** Set at INIT, the first message. */
let nginx: NginxCore;
let committed: NginxEngine[] = [];
let pending: NginxEngine | null = null;
let cancelledEpoch = -1;
let queue = Promise.resolve();

function discardPending(): void {
  pending?.free();
  pending = null;
}

function clearEngines(): void {
  discardPending();
  for (const engine of committed) engine.free();
  committed = [];
}

function checkCancelled(epoch: number): void {
  if (epoch <= cancelledEpoch) throw new Error("Nginx parsing cancelled");
}

function feed(engine: NginxEngine, bytes: Uint8Array): void {
  for (let offset = 0; offset < bytes.byteLength; offset += FEED_BYTES) {
    const part = bytes.subarray(offset, offset + FEED_BYTES);
    const pointer = engine.ingest_ptr(part.byteLength);
    new Uint8Array(nginx.memory.buffer, pointer, part.byteLength).set(part);
    engine.feed(part.byteLength);
  }
}

async function parseSources(message: Extract<NginxShardRequest, { type: "PARSE" }>): Promise<void> {
  if (message.replace) clearEngines();
  else discardPending();
  checkCancelled(message.epoch);
  pending = new nginx.NginxEngine();
  let processed = 0;
  let reported = 0;
  let warm = false;
  try {
    for (const source of message.sources) {
      const start = source.kind === "file" ? source.start : 0;
      const end = source.kind === "file" ? source.end : source.buffer.byteLength;
      const chunks =
        source.kind === "file" ? readRange(source.file, start, end) : windows(source.buffer);
      let offset = start;
      for await (const bytes of chunks) {
        checkCancelled(message.epoch);
        feed(pending, bytes);
        offset += bytes.length;
        processed += bytes.length;
        freeChunk(bytes);
        if (processed - reported < WINDOW && offset < end) continue;
        reported = processed;
        // The runtime only switches a function to optimized code on a later call. One
        // throwaway aggregate while more input remains lets that compile finish in the
        // background, so the real first aggregate does not run in the baseline tier.
        if (!warm && offset < end) pending.partial("{}");
        warm = true;
        self.postMessage({ type: "PROGRESS", epoch: message.epoch, processed });
      }
      checkCancelled(message.epoch);
      pending.end_source();
    }
  } catch (error) {
    discardPending();
    throw error;
  }
}

/** The windows of a log in memory. Cancellation and new requests get through in between. */
async function* windows(buffer: ArrayBuffer): AsyncGenerator<Uint8Array<ArrayBuffer>, void> {
  for (let offset = 0; offset < buffer.byteLength; offset += WINDOW) {
    if (offset > 0 && offset % YIELD_BYTES === 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
    yield new Uint8Array(buffer, offset, Math.min(WINDOW, buffer.byteLength - offset));
  }
}

// Streamed import state: bytes fed since BEGIN, and the first failure, reported at END.
let streamProcessed = 0;
let streamError: Error | null = null;

function feedPieces(message: Extract<NginxShardRequest, { type: "FEED" }>): void {
  if (message.epoch <= cancelledEpoch || !pending || streamError) return;
  try {
    for (const piece of message.pieces) {
      const bytes = new Uint8Array(piece.buffer, piece.start, piece.end - piece.start);
      for (let offset = 0; offset < bytes.byteLength; offset += WINDOW) {
        const take = Math.min(WINDOW, bytes.byteLength - offset);
        feed(pending, bytes.subarray(offset, offset + take));
        // See parseSources: a throwaway aggregate gets the aggregate path optimized early.
        if (streamProcessed === 0) pending.partial("{}");
        streamProcessed += take;
      }
    }
    self.postMessage({ type: "PROGRESS", epoch: message.epoch, processed: streamProcessed });
  } catch (error) {
    streamError = error instanceof Error ? error : new Error(String(error));
  }
}

async function handleMessage(
  message: Exclude<NginxShardRequest, { type: "CANCEL" }>,
): Promise<void> {
  if (message.type === "FEED") {
    feedPieces(message);
    return;
  }
  try {
    if (message.type === "INIT") {
      nginx = await nginxCore.open(message.module);
    } else if (message.type === "PARSE") {
      await parseSources(message);
    } else if (message.type === "BEGIN") {
      discardPending();
      checkCancelled(message.epoch);
      pending = new nginx.NginxEngine();
      streamProcessed = 0;
      streamError = null;
    } else if (message.type === "END") {
      checkCancelled(message.epoch);
      if (streamError) {
        discardPending();
        throw streamError;
      }
      // Every piece ends with a newline, so this only closes the engine's source.
      pending?.end_source();
    } else if (message.type === "PARTIAL") {
      const engines = message.pending && pending ? [...committed, pending] : committed;
      const buffers = engines.map((engine) => {
        const bytes = engine.partial(message.filters);
        // SAFETY: `core.ts` copies results into arrays of their own.
        return bytes.buffer as ArrayBuffer;
      });
      self.postMessage({ type: "PARTIALS", id: message.id, buffers }, buffers);
      return;
    } else if (message.type === "COMMIT") {
      if (pending) committed.push(pending);
      pending = null;
    } else if (message.type === "ROLLBACK") {
      discardPending();
    } else if (message.type === "CLEAR") {
      clearEngines();
    }
    self.postMessage({ type: "OK", id: message.id });
  } catch (error) {
    self.postMessage({
      type: "ERROR",
      id: message.id,
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

self.onmessage = ({ data }) => {
  if (data.type === "CANCEL") {
    cancelledEpoch = Math.max(cancelledEpoch, data.epoch);
    return;
  }
  queue = queue.then(() => handleMessage(data));
};
