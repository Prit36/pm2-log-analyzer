import type { ExtractedEntryResponse, ZipWorkerResponse } from "../workers/zipExtractWorker";
import { CHUNK_BYTES, type ChunkDecodeJob, type DecodedChunk } from "../workers/chunkDecoder";

/** Below this much compressed input one decoder finishes before more would pay off. */
const MIN_COMPRESSED = 4 * 1024 * 1024;
const HEADER_BYTES = 64 * 1024;
const GZIP_TRAILER_BYTES = 8;

export type ParallelInflateJob = {
  id: number;
  source: Blob;
  format: "zip" | "gzip";
  /** Compressed size of a ZIP entry. */
  compressedSize: number;
  /** Decoded size from the ZIP central directory or the GZIP trailer. */
  expectedSize: number;
  /** File name that is classified, and the one that is shown. */
  name: string;
  cleanName: string;
};

/**
 * Whether several decoders can share a log. Barely compressed data is mostly stored
 * blocks, which no worker can find the start of; very high ratios mean long runs that
 * land in one chunk.
 */
export function splitsWell(compressedSize: number, expectedSize: number): boolean {
  return (
    compressedSize >= MIN_COMPRESSED &&
    expectedSize >= compressedSize * 2 &&
    expectedSize <= compressedSize * 32
  );
}

/** Where the deflate data starts behind a GZIP member header, or -1 if it is not one. */
function gzipDataStart(bytes: Uint8Array): number {
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b || bytes[2] !== 8) return -1;
  const flags = bytes[3]!;
  let at = 10;
  if (flags & 4) at += 2 + bytes[at]! + bytes[at + 1]! * 256;
  for (const flag of [8, 16]) {
    if (!(flags & flag)) continue;
    const end = bytes.indexOf(0, at);
    if (end < 0) return -1;
    at = end + 1;
  }
  if (flags & 2) at += 2;
  return at < bytes.length ? at : -1;
}

/** Product of two polynomials modulo the CRC-32 polynomial, in its reflected form. */
function multiply(a: number, b: number): number {
  let product = 0;
  for (let bit = 0x80000000; bit !== 0; bit >>>= 1) {
    if (a & bit) product ^= b;
    b = b & 1 ? (b >>> 1) ^ 0xedb88320 : b >>> 1;
  }
  return product >>> 0;
}

/** CRC-32 of two joined pieces, from the CRC-32 of each and the second one's length. */
function joinCrc32(left: number, right: number, rightLength: number): number {
  let shift = 0x80000000;
  let power = 0x00800000;
  for (let bytes = rightLength; bytes > 0; bytes = Math.floor(bytes / 2)) {
    if (bytes % 2 === 1) shift = multiply(shift, power);
    power = multiply(power, power);
  }
  return (multiply(shift, left) ^ right) >>> 0;
}

/**
 * Decodes one deflated log on several decoder workers and passes `emit` the messages one
 * worker would send for it, in order. Returns false, before any message, when the source
 * has no readable header.
 */
export async function inflateParallel(
  workers: Worker[],
  job: ParallelInflateJob,
  emit: (message: ZipWorkerResponse) => void,
): Promise<boolean> {
  const { id, source } = job;
  const header = new Uint8Array(await source.slice(0, HEADER_BYTES).arrayBuffer());
  const view = new DataView(header.buffer);
  const start =
    job.format === "gzip"
      ? gzipDataStart(header)
      : header.length < 30
        ? -1
        : 30 + view.getUint16(26, true) + view.getUint16(28, true);
  if (start < 0) return false;
  const end =
    job.format === "gzip"
      ? source.size - GZIP_TRAILER_BYTES
      : Math.min(source.size, start + job.compressedSize);
  const chunks = Math.ceil((end - start) / CHUNK_BYTES);
  const ratio = job.expectedSize / (end - start);
  const team = workers.slice(0, chunks);

  let log: { name: string; category: ExtractedEntryResponse["category"] } | undefined;
  let whole: Uint8Array<ArrayBuffer> | undefined;
  let size = 0;
  let crc32 = 0;
  let endByte: number | undefined;
  let failure: string | undefined;
  const waiting = new Map<number, DecodedChunk>();
  let nextIndex = 0;

  const forward = (buffer: ArrayBuffer) => {
    const offset = size;
    size += buffer.byteLength;
    if (!whole) {
      if (size > offset) emit({ type: "ENTRY_CHUNK", payload: { id, offset, buffer } });
      return;
    }
    if (size > whole.length) {
      const grown = new Uint8Array(Math.max(size, whole.length * 2));
      grown.set(whole.subarray(0, offset));
      whole = grown;
    }
    whole.set(new Uint8Array(buffer), offset);
  };
  const begin = (name: string, category: ExtractedEntryResponse["category"]) => {
    log = { name, category };
    if (category === "archive") whole = new Uint8Array(job.expectedSize);
    else emit({ type: "ENTRY_BEGIN", payload: { id, name, category, size: job.expectedSize } });
  };

  const ring = team.map(() => new MessageChannel());
  const listeners = new AbortController();
  const { signal } = listeners;
  let stopTeam = () => {};
  const stopped = new Promise<void>((resolve) => (stopTeam = resolve));
  const decoded = Promise.all(
    team.map(
      (worker, first) =>
        new Promise<void>((resolve) => {
          const onError = () => {
            failure ??= "The decoder stopped";
            // The decoder after this one would wait for its handover forever.
            stopTeam();
          };
          const onMessage = ({ data }: MessageEvent<ZipWorkerResponse>) => {
            if (data.type === "CHUNKS_DONE" && data.payload.id === id) {
              failure ??= data.payload.message;
              resolve();
            } else if (data.type === "DECODED_CHUNK" && data.payload.id === id) {
              waiting.set(data.payload.index, data.payload);
              if (data.payload.log) begin(data.payload.log.name, data.payload.log.category);
              for (let chunk = waiting.get(nextIndex); chunk; chunk = waiting.get(nextIndex)) {
                waiting.delete(nextIndex++);
                if (job.format === "gzip") {
                  crc32 = joinCrc32(crc32, chunk.crc32, chunk.buffer.byteLength);
                }
                endByte = chunk.endByte;
                forward(chunk.buffer);
              }
            }
          };
          worker.addEventListener("message", onMessage, { signal });
          worker.addEventListener("error", onError, { signal });
          const previous = ring[(first + team.length - 1) % team.length]!.port2;
          const next = ring[first]!.port1;
          const payload: ChunkDecodeJob & { name: string; cleanName: string } = {
            id,
            source,
            start,
            end,
            hint: Math.ceil(CHUNK_BYTES * ratio * 1.15),
            first,
            step: team.length,
            chunks,
            checksum: job.format === "gzip",
            previous,
            next,
            name: job.name,
            cleanName: job.cleanName,
          };
          worker.postMessage({ type: "CHUNK_DECODE", payload }, [previous, next]);
        }),
    ),
  );
  await Promise.race([decoded, stopped]);
  listeners.abort();

  try {
    if (failure !== undefined || endByte === undefined || !log) {
      throw new Error(failure ?? `Truncated compressed data: ${job.cleanName}`);
    }
    if (job.format === "gzip") {
      const trailer = await source.slice(endByte, endByte + GZIP_TRAILER_BYTES).arrayBuffer();
      const sums = new DataView(trailer);
      if (sums.getUint32(0, true) !== crc32 || sums.getUint32(4, true) !== size % 2 ** 32) {
        throw new Error(`Checksum mismatch for ${job.cleanName}`);
      }
      // Like gzip itself, ignore padding or other bytes after the last member.
      const rest = source.slice(endByte + GZIP_TRAILER_BYTES);
      const magic = new Uint8Array(await rest.slice(0, 2).arrayBuffer());
      if (magic[0] === 0x1f) await inflateRest(team[0]!, job, rest, forward);
    } else if (size !== job.expectedSize) {
      throw new Error(`Decoded size mismatch for ${job.cleanName}`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    emit({ type: "ERROR", payload: { id, message } });
    return true;
  }
  if (whole) {
    const buffer = size === whole.length ? whole.buffer : whole.buffer.slice(0, size);
    emit({ type: "ENTRY_RESULT", payload: { id, ...log, buffer, size } });
  } else emit({ type: "ENTRY_END", payload: { id, size } });
  return true;
}

/** Decodes the later members of a joined GZIP file, which follow the ones already decoded. */
function inflateRest(
  worker: Worker,
  job: ParallelInflateJob,
  rest: Blob,
  onBytes: (buffer: ArrayBuffer) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const settle = (error?: Error) => {
      worker.removeEventListener("message", onMessage);
      worker.removeEventListener("error", onError);
      if (error) reject(error);
      else resolve();
    };
    const onError = () => settle(new Error("The decoder stopped"));
    const onMessage = ({ data }: MessageEvent<ZipWorkerResponse>) => {
      if (data.type === "ENTRY_CHUNK") onBytes(data.payload.buffer);
      else if (data.type === "ENTRY_RESULT") {
        onBytes(data.payload.buffer);
        settle();
      } else if (data.type === "ENTRY_END") settle();
      else if (data.type === "ERROR") settle(new Error(data.payload.message));
    };
    worker.addEventListener("message", onMessage);
    worker.addEventListener("error", onError);
    worker.postMessage({
      type: "STREAM_DECODE",
      payload: {
        id: job.id,
        format: "gzip",
        source: rest,
        sourceSize: rest.size,
        zipLocalHeader: false,
        compressedSize: rest.size,
        expectedSize: 0,
        name: job.name,
        cleanName: job.cleanName,
        stream: true,
      },
    });
  });
}
