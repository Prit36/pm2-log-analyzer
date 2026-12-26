import type { ChunkInflater } from "../../wasm/zipCore";
import { freeBuffer } from "../freeBuffer";

/** Compressed bytes per chunk. Smaller chunks spend more time on handing over windows. */
export const CHUNK_BYTES = 512 * 1024;
/** A chunk's last block continues into the next chunk; zlib's blocks take under 100 KB. */
const BLOCK_OVERLAP = 128 * 1024;
const READ_AHEAD = 2;
const WINDOW_BYTES = 32 * 1024;
/** Decoded size a chunk may reach when it does not fit the estimate. */
const MAX_CHUNK_OUTPUT = 2 ** 30;
/** Stop bit of the stream's last chunk. */
const NO_STOP = 0xffffffff;

/**
 * One worker's share of a deflate stream: chunks `first`, `first + step`, and so on. The
 * workers form a ring, in which each chunk hands its successor what it needs to start.
 */
export type ChunkDecodeJob = {
  source: Blob;
  /** The raw deflate data within the source. */
  start: number;
  end: number;
  /** Expected output per chunk. */
  hint: number;
  first: number;
  step: number;
  chunks: number;
  /** GZIP members are checked against their trailer. */
  checksum: boolean;
  /** Also hash each chunk's non-overlapping compressed slice for raw source verification. */
  rawChecksum?: boolean | undefined;
  previous: MessagePort;
  next: MessagePort;
};

/** What a chunk needs from the one before it; null once the stream ended or failed. */
type Handover = { endBit: number; offset: number; window: Uint8Array<ArrayBuffer> } | null;

export type DecodedChunk = {
  index: number;
  buffer: ArrayBuffer;
  /** Only gzip chunks contribute to a trailer checksum. */
  crc32: number | undefined;
  /** CRC-32 and byte length of this chunk's non-overlapping compressed input slice. */
  rawCrc32?: number | undefined;
  rawLen?: number | undefined;
  /** Set on the stream's last chunk: where the deflate data ended in the source. */
  endByte?: number | undefined;
};

/** Receives the handovers in order. */
function receiver(port: MessagePort): () => Promise<Handover> {
  const queue: Handover[] = [];
  let wake: (() => void) | null = null;
  port.onmessage = (e: MessageEvent<Handover>) => {
    queue.push(e.data);
    wake?.();
  };
  return async () => {
    while (queue.length === 0) await new Promise<void>((resolve) => (wake = resolve));
    return queue.shift()!;
  };
}

/** Decodes this worker's chunks and passes each to `onChunk`, in order. */
export async function decodeChunks(
  job: ChunkDecodeJob,
  inflater: ChunkInflater,
  memory: WebAssembly.Memory,
  onChunk: (chunk: DecodedChunk) => void,
): Promise<void> {
  const receive = receiver(job.previous);
  const read = (index: number, overlap: number) => {
    const from = job.start + index * CHUNK_BYTES;
    const to = Math.min(job.end, from + CHUNK_BYTES + overlap);
    const bytes = job.source.slice(from, to).arrayBuffer();
    // A failed read is reported when it is awaited.
    bytes.catch(() => {});
    return bytes;
  };
  const load = (bytes: ArrayBuffer) => {
    const pointer = inflater.input_ptr(bytes.byteLength);
    const input = new Uint8Array(bytes);
    new Uint8Array(memory.buffer, pointer, input.length).set(input);
    freeBuffer(bytes);
  };
  const reads: Promise<ArrayBuffer>[] = [];
  let nextRead = job.first;
  const readMore = () => {
    for (; reads.length < READ_AHEAD && nextRead < job.chunks; nextRead += job.step) {
      reads.push(read(nextRead, BLOCK_OVERLAP));
    }
  };

  try {
    for (let index = job.first; index < job.chunks; index += job.step) {
      readMore();
      load(await reads.shift()!);
      readMore();
      const rawLen = job.rawChecksum
        ? Math.min(CHUNK_BYTES, Math.max(0, job.end - (job.start + index * CHUNK_BYTES)))
        : 0;
      const rawCrc32 = job.rawChecksum ? inflater.input_crc32(rawLen) : undefined;
      const firstBit = index * CHUNK_BYTES * 8;
      const stop = index + 1 === job.chunks ? NO_STOP : CHUNK_BYTES * 8;
      const guessed = index > 0 && inflater.speculate(stop, job.hint);
      const before: Handover =
        index === 0 ? { endBit: 0, offset: 0, window: new Uint8Array(0) } : await receive();
      if (before === null) return;
      if (index > 0) {
        new Uint8Array(memory.buffer, inflater.window_ptr(), WINDOW_BYTES).set(before.window);
      }
      const from = before.endBit - firstBit;
      if (!guessed || inflater.start() !== from) {
        let limit = job.hint * 8;
        let overlap = BLOCK_OVERLAP;
        while (!inflater.decode(index === 0, from, stop, job.hint, limit)) {
          if (job.start + (index + 1) * CHUNK_BYTES + overlap >= job.end) {
            if (limit === MAX_CHUNK_OUTPUT) throw new Error("Invalid compressed data");
          } else {
            overlap *= 8;
            load(await read(index, overlap));
          }
          limit = MAX_CHUNK_OUTPUT;
        }
      }
      const last = inflater.last();
      if (!last && index + 1 === job.chunks) throw new Error("Truncated compressed data");

      const length = inflater.output_len();
      const endBit = firstBit + inflater.end();
      const pointer = inflater.next_window();
      if (!last) {
        const window = new Uint8Array(memory.buffer, pointer, WINDOW_BYTES).slice();
        const handover: Handover = { endBit, offset: before.offset + length, window };
        job.next.postMessage(handover, [window.buffer]);
      }
      inflater.resolve();
      const output = new Uint8Array(length);
      const headLength = inflater.head_len();
      output.set(new Uint8Array(memory.buffer, inflater.head_ptr(), headLength));
      output.set(
        new Uint8Array(memory.buffer, inflater.tail_ptr(), length - headLength),
        headLength,
      );
      onChunk({
        index,
        buffer: output.buffer,
        crc32: job.checksum ? inflater.crc32() : undefined,
        rawCrc32,
        rawLen: job.rawChecksum ? rawLen : undefined,
        endByte: last ? job.start + Math.ceil(endBit / 8) : undefined,
      });
      if (last) return;
    }
  } finally {
    // Ends the workers still waiting. One that has decoded all its chunks ignores it.
    job.next.postMessage(null);
  }
}
