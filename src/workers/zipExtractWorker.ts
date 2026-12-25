import { identifyFile } from "../logs/archives";
import type { LogKind } from "../logs/kind";
import { type ZipCore, zipCore } from "../wasm/zipCore";
import { type ChunkDecodeJob, type DecodedChunk, decodeChunks } from "./chunkDecoder";

export type ExtractedEntryResponse = {
  id: number;
  name: string;
  category: LogKind | "archive";
  buffer: ArrayBuffer;
  size: number;
  /** CRC-32 of the bytes, when the archive stores it. */
  crc32?: number | undefined;
};

/**
 * Decode one ZIP entry or gzip file with bounded Wasm memory. PM2, Mongo and Nginx logs
 * are streamed as ENTRY_BEGIN / ENTRY_CHUNK / ENTRY_END when `stream` is set; nested
 * archives and non-streamed logs come back whole as ENTRY_RESULT.
 */
export type StreamDecodeJob = {
  id: number;
  format: "deflate" | "stored" | "gzip";
  /**
   * Compressed bytes; for ZIP entries this starts at the local file header. A port
   * delivers them as ArrayBuffers in order, then null, so the sender pays for reading.
   */
  source: Blob | ArrayBuffer | MessagePort;
  /** Byte length of the source. */
  sourceSize: number;
  zipLocalHeader: boolean;
  compressedSize: number;
  /** Decoded size from the ZIP central directory or the gzip trailer. */
  expectedSize: number;
  /** Without a folder or the suffix of a gzip file. */
  name: string;
  stream: boolean;
};

export type EntryBeginResponse = {
  id: number;
  name: string;
  category: LogKind;
  size: number;
  /** Takes back chunk buffers once parsed, so the decoder reuses them. */
  recycle?: MessagePort | undefined;
};

export type ZipWorkerMessage =
  | { type: "STREAM_DECODE"; payload: StreamDecodeJob }
  | { type: "CHUNK_DECODE"; payload: ChunkDecodeJob & { name: string } }
  | { type: "CHECKSUM"; payload: { file: Blob } };

export type ZipWorkerResponse =
  | { type: "ENTRY_RESULT"; payload: ExtractedEntryResponse }
  | { type: "ENTRY_BEGIN"; payload: EntryBeginResponse }
  | { type: "ENTRY_CHUNK"; payload: { id: number; offset: number; buffer: ArrayBuffer } }
  | { type: "ENTRY_END"; payload: { id: number; size: number } }
  | {
      type: "DECODED_CHUNK";
      /** `log` is set on the log's first chunk. */
      payload: DecodedChunk & { log?: Pick<ExtractedEntryResponse, "name" | "category"> };
    }
  | { type: "CHUNKS_DONE"; payload: { id: number; message?: string | undefined } }
  | { type: "CHECKSUM"; payload: { crc32: number } }
  | { type: "ERROR"; payload: { message: string; id?: number | undefined } };

interface WorkerGlobal {
  postMessage: (message: ZipWorkerResponse, transfer?: Transferable[]) => void;
  onmessage: ((e: MessageEvent<ZipWorkerMessage>) => Promise<void> | void) | null;
  addEventListener: (
    type: "message",
    listener: (e: MessageEvent<ZipWorkerMessage>) => void,
  ) => void;
}
declare const self: WorkerGlobal;

// Set by `ensureWasm`, which every message waits for.
let zip: ZipCore;

async function ensureWasm(): Promise<void> {
  zip = await zipCore.open();
}

// Eagerly initialize Wasm when worker starts
void ensureWasm();

/** Decoded bytes per streamed chunk and per Wasm output window. */
const OUTPUT_WINDOW = 8 * 1024 * 1024;
const INPUT_WINDOW = 2 * 1024 * 1024;

/** Byte range of the compressed data within a source that starts with `head`. */
function compressedRange(job: StreamDecodeJob, head: ArrayBuffer) {
  if (!job.zipLocalHeader) return { start: 0, end: job.sourceSize };
  if (head.byteLength < 30) throw new Error(`Truncated ZIP entry: ${job.name}`);
  const view = new DataView(head);
  const start = 30 + view.getUint16(26, true) + view.getUint16(28, true);
  return { start, end: Math.min(job.sourceSize, start + job.compressedSize) };
}

/** Reads the ArrayBuffers a port delivers, in order; null marks the end. */
function portReader(port: MessagePort): () => Promise<ArrayBuffer | null> {
  const queue: (ArrayBuffer | null)[] = [];
  let wake: (() => void) | null = null;
  port.onmessage = (e: MessageEvent<ArrayBuffer | null>) => {
    queue.push(e.data);
    wake?.();
    wake = null;
  };
  return async () => {
    while (queue.length === 0) await new Promise<void>((resolve) => (wake = resolve));
    const next = queue.shift()!;
    if (next === null) port.close();
    return next;
  };
}

/** The compressed bytes, as one piece or as the pieces a port delivers. */
async function* compressedPieces(job: StreamDecodeJob): AsyncGenerator<Uint8Array> {
  const source = job.source;
  if (!(source instanceof MessagePort)) {
    const buffer = source instanceof ArrayBuffer ? source : await source.arrayBuffer();
    const { start, end } = compressedRange(job, buffer);
    yield new Uint8Array(buffer, start, end - start);
    return;
  }
  const read = portReader(source);
  let range: { start: number; end: number } | undefined;
  let offset = 0;
  for (let piece = await read(); piece !== null; piece = await read()) {
    range ??= compressedRange(job, piece);
    const from = Math.max(range.start, offset);
    const to = Math.min(range.end, offset + piece.byteLength);
    if (to > from) yield new Uint8Array(piece, from - offset, to - from);
    offset += piece.byteLength;
  }
}

/** Most returned chunk buffers a decoder keeps for reuse. */
const SPARE_WINDOWS = 8;

const tick = new MessageChannel();
/** Resolves after the messages already queued, such as returned buffers, are handled. */
function nextTask(): Promise<void> {
  return new Promise((resolve) => {
    tick.port1.onmessage = () => resolve();
    tick.port2.postMessage(null);
  });
}

/** Calls `onWindow` with each decoded window; the view is only valid until it settles. */
async function decodeWindows(
  job: StreamDecodeJob,
  onWindow: (view: Uint8Array) => void | Promise<void>,
): Promise<void> {
  const pieces = compressedPieces(job);
  if (job.format === "stored") {
    // Stored data is windowed as is; a window may span the two pieces.
    let pending: Uint8Array = new Uint8Array(0);
    for await (const piece of pieces) {
      let input = piece;
      if (pending.length > 0) {
        input = new Uint8Array(pending.length + piece.length);
        input.set(pending);
        input.set(piece, pending.length);
      }
      let offset = 0;
      for (; offset + OUTPUT_WINDOW <= input.length; offset += OUTPUT_WINDOW) {
        await onWindow(input.subarray(offset, offset + OUTPUT_WINDOW));
      }
      pending = input.subarray(offset);
    }
    if (pending.length > 0) await onWindow(pending);
    return;
  }
  const stream = new zip.InflateStream(job.format === "gzip", OUTPUT_WINDOW);
  try {
    let input: Uint8Array = new Uint8Array(0);
    let inputOffset = 0;
    for (;;) {
      const status = stream.pump();
      if (status === 0) {
        if (inputOffset >= input.length) {
          const next = await pieces.next();
          if (next.done) {
            stream.end_input();
            continue;
          }
          input = next.value;
          inputOffset = 0;
          continue;
        }
        const take = Math.min(INPUT_WINDOW, input.length - inputOffset);
        const pointer = stream.input_ptr(take);
        new Uint8Array(zip.memory.buffer, pointer, take).set(
          input.subarray(inputOffset, inputOffset + take),
        );
        inputOffset += take;
        continue;
      }
      const length = stream.output_len();
      if (length > 0) {
        await onWindow(new Uint8Array(zip.memory.buffer, stream.output_ptr(), length));
      }
      stream.reset_output();
      if (status === 2) return;
    }
  } finally {
    stream.free();
  }
}

type DecodeState = {
  /** Chosen from the first decoded window: streamed chunks or one whole buffer. */
  mode: "stream" | "whole" | undefined;
  category: ExtractedEntryResponse["category"];
};

async function handleStreamDecode(job: StreamDecodeJob): Promise<void> {
  await ensureWasm();

  // Mutated inside the window callback, so kept in an object TypeScript does not narrow.
  const out: DecodeState = { mode: undefined, category: "pm2" };
  let { name } = job;
  let whole = new Uint8Array(0);
  let written = 0;
  // Full-window chunk buffers the parser handed back. Copying into one of them avoids
  // allocating and faulting in a fresh 8 MiB buffer per window.
  const spare: ArrayBuffer[] = [];
  let recycle: MessagePort | undefined;

  try {
    await decodeWindows(job, async (view) => {
      if (out.mode === undefined) {
        const file = identifyFile(job.name, view);
        const { category } = file;
        ({ name, category: out.category } = file);
        out.mode = job.stream && category !== "archive" ? "stream" : "whole";
        if (job.stream && category !== "archive") {
          const channel = new MessageChannel();
          recycle = channel.port1;
          recycle.onmessage = (e: MessageEvent<ArrayBuffer>) => {
            if (e.data.byteLength === OUTPUT_WINDOW && spare.length < SPARE_WINDOWS) {
              spare.push(e.data);
            }
          };
          self.postMessage(
            {
              type: "ENTRY_BEGIN",
              payload: {
                id: job.id,
                name,
                category,
                size: job.expectedSize,
                recycle: channel.port2,
              },
            } satisfies ZipWorkerResponse,
            [channel.port2],
          );
        } else {
          whole = new Uint8Array(job.expectedSize);
        }
      }
      if (out.mode === "stream") {
        if (view.byteLength === OUTPUT_WINDOW && spare.length === 0) await nextTask();
        const target = view.byteLength === OUTPUT_WINDOW ? spare.pop() : undefined;
        if (target) new Uint8Array(target).set(view);
        const buffer = target ?? view.slice().buffer;
        self.postMessage(
          { type: "ENTRY_CHUNK", payload: { id: job.id, offset: written, buffer } },
          [buffer],
        );
      } else {
        if (written + view.byteLength > whole.byteLength) {
          // The gzip trailer size is modulo 2^32 and may be wrong; grow geometrically.
          const grown = new Uint8Array(Math.max(written + view.byteLength, whole.byteLength * 2));
          grown.set(whole.subarray(0, written));
          whole = grown;
        }
        whole.set(view, written);
      }
      written += view.byteLength;
    });
  } finally {
    recycle?.close();
  }

  if (job.format !== "gzip" && written !== job.expectedSize) {
    throw new Error(`Decoded size mismatch for ${job.name}`);
  }
  if (out.mode === "stream") {
    self.postMessage({ type: "ENTRY_END", payload: { id: job.id, size: written } });
    return;
  }
  const buffer = written === whole.byteLength ? whole.buffer : whole.buffer.slice(0, written);
  self.postMessage(
    {
      type: "ENTRY_RESULT",
      payload: { id: job.id, name, category: out.category, buffer, size: written },
    },
    [buffer],
  );
}

/** Decode this worker's chunks of a log that several workers share. */
async function handleChunkDecode(job: ChunkDecodeJob & { name: string }): Promise<void> {
  await ensureWasm();
  const inflater = new zip.ChunkInflater();
  try {
    await decodeChunks(job, inflater, zip.memory, (chunk) => {
      const log =
        chunk.index === 0 ? { log: identifyFile(job.name, new Uint8Array(chunk.buffer)) } : {};
      self.postMessage({ type: "DECODED_CHUNK", payload: { ...chunk, ...log } }, [chunk.buffer]);
    });
    self.postMessage({ type: "CHUNKS_DONE", payload: { id: job.id } });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    self.postMessage({ type: "CHUNKS_DONE", payload: { id: job.id, message } });
  } finally {
    inflater.free();
  }
}

/** CRC-32 of a file's bytes, read a window at a time. */
async function handleChecksum(file: Blob): Promise<void> {
  await ensureWasm();
  const read = (at: number) => file.slice(at, at + OUTPUT_WINDOW).arrayBuffer();
  let checksum = 0;
  let next = read(0);
  for (let at = 0; at < file.size; at += OUTPUT_WINDOW) {
    const bytes = new Uint8Array(await next);
    next = read(at + OUTPUT_WINDOW);
    // An unreadable next window fails when it is awaited.
    next.catch(() => {});
    checksum = zip.crc32(bytes, checksum);
  }
  self.postMessage({ type: "CHECKSUM", payload: { crc32: checksum } });
}

self.onmessage = async (e: MessageEvent<ZipWorkerMessage>) => {
  const msg = e.data;
  try {
    if (msg.type === "STREAM_DECODE") {
      await handleStreamDecode(msg.payload);
    } else if (msg.type === "CHUNK_DECODE") {
      await handleChunkDecode(msg.payload);
    } else if (msg.type === "CHECKSUM") {
      await handleChecksum(msg.payload.file);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const id = "id" in msg.payload ? msg.payload.id : undefined;
    self.postMessage({
      type: "ERROR",
      payload: { message, id },
    } satisfies ZipWorkerResponse);
  }
};
