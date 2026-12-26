import { zipDataStart } from "../../logs/archives";
import {
  CHUNK_BYTES,
  type ChunkDecodeJob,
  type DecodedChunk,
} from "../../workers/decoders/chunkDecoder";
import type { DecoderEvent } from "../../workers/decoders/decoderEvent";
import { ByteCollector } from "../../workers/decoders/byteCollector";
import type { ChunkEvent, EntryJob } from "../../workers/decoders/entryWorker";
import { transfer } from "../../workers/rpc";
import type { EntryThread } from "./decoders";

/** Below this much compressed input one decoder finishes before more would pay off. */
const MIN_COMPRESSED = 4 * 1024 * 1024;
const HEADER_BYTES = 64 * 1024;
const GZIP_TRAILER_BYTES = 8;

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

/** CRC-32 of a raw byte slice in JS (used only for small gzip headers/trailers). */
function crc32Bytes(bytes: Uint8Array, prev = 0): number {
  let crc = ~prev >>> 0;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i]!;
    for (let b = 0; b < 8; b++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return ~crc >>> 0;
}

/** Where the deflate data of a job is in its source, or undefined without a readable header. */
async function deflateRange({ source, compressedSize }: EntryJob & { source: Blob }) {
  const header = new Uint8Array(await source.slice(0, HEADER_BYTES).arrayBuffer());
  if (compressedSize === undefined) {
    const start = gzipDataStart(header);
    return start < 0
      ? undefined
      : { start, end: source.size - GZIP_TRAILER_BYTES, header: header.subarray(0, start) };
  }
  const start = zipDataStart(header.buffer);
  return {
    start,
    end: Math.min(source.size, start + compressedSize),
    header: header.subarray(0, start),
  };
}

/** Puts the chunks of several decoders in order. */
class ChunksInOrder {
  size = 0;
  crc32 = 0;
  rawCrc32 = 0;
  /** Where the deflate data ended in the source, once the last chunk is there. */
  endByte: number | undefined;
  readonly #waiting = new Map<number, DecodedChunk>();
  readonly #onBytes: (buffer: ArrayBuffer) => void;
  #next = 0;

  constructor(onBytes: (buffer: ArrayBuffer) => void, initialRawCrc = 0) {
    this.#onBytes = onBytes;
    this.rawCrc32 = initialRawCrc;
  }

  add(chunk: DecodedChunk): void {
    this.#waiting.set(chunk.index, chunk);
    for (let next = this.#waiting.get(this.#next); next; next = this.#waiting.get(this.#next)) {
      this.#waiting.delete(this.#next++);
      if (next.crc32 !== undefined) {
        this.crc32 = joinCrc32(this.crc32, next.crc32, next.buffer.byteLength);
      }
      if (next.rawCrc32 !== undefined && next.rawLen !== undefined) {
        this.rawCrc32 = joinCrc32(this.rawCrc32, next.rawCrc32, next.rawLen);
      }
      this.endByte = next.endByte;
      this.addBytes(next.buffer);
    }
  }

  addBytes(buffer: ArrayBuffer): void {
    this.size += buffer.byteLength;
    if (buffer.byteLength > 0) this.#onBytes(buffer);
  }
}

/**
 * Decodes one deflated log with several threads, which tell the same as one that decodes it
 * alone. Returns false, before it told anything, when the source has no readable header.
 */
export async function inflateParallel(
  threads: EntryThread[],
  job: EntryJob & { source: Blob },
  onEvent: (event: DecoderEvent) => void,
): Promise<boolean> {
  const range = await deflateRange(job);
  if (!range) return false;
  const { source, name, size } = job;
  const { start, end, header } = range;
  const isGzip = job.format === "gzip";
  const rawChecksum = job.verifyRawCrc32 !== undefined;
  const chunks = Math.ceil((end - start) / CHUNK_BYTES);
  const hint = Math.ceil((CHUNK_BYTES * size * 1.15) / (end - start));
  const team = threads.slice(0, chunks);

  let skip = false;
  let archive: { name: string; bytes: ByteCollector } | undefined;
  const decoded = new ChunksInOrder(
    (buffer) => {
      if (skip) return;
      if (archive) archive.bytes.add(new Uint8Array(buffer));
      else onEvent({ type: "chunk", id: 0, buffer });
    },
    rawChecksum ? crc32Bytes(header) : 0,
  );
  const receive = (event: DecoderEvent | ChunkEvent) => {
    if (event.type !== "part") return;
    if (event.file) {
      const { kind } = event.file;
      if (kind === "unknown") skip = true;
      else if (kind === "archive")
        archive = { name: event.file.name, bytes: new ByteCollector(size) };
      else onEvent({ type: "log", id: 0, log: { name: event.file.name, kind, size } });
    }
    decoded.add(event.part);
  };

  const ring = team.map(() => new MessageChannel());
  const jobs = team.map((thread, first) => {
    thread.onEvent = receive;
    const previous = ring[(first + team.length - 1) % team.length]!.port2;
    const next = ring[first]!.port1;
    const step = team.length;
    const share: ChunkDecodeJob = {
      source,
      start,
      end,
      hint,
      first,
      step,
      chunks,
      previous,
      next,
      checksum: isGzip,
      rawChecksum,
    };
    return thread.call.decodeChunks(transfer(share, [previous, next]), name);
  });
  await Promise.all(jobs);

  if (decoded.endByte === undefined) throw new Error(`Truncated compressed data: ${name}`);
  if (isGzip) await finishGzip(team[0]!, job, decoded);
  else if (decoded.size !== size) throw new Error(`Decoded size mismatch for ${name}`);
  if (archive) {
    onEvent({ type: "archive", id: 0, name: archive.name, buffer: archive.bytes.finish() });
  } else onEvent({ type: "end", id: 0, size: decoded.size });
  return true;
}

/** Checks the first member of a gzip file, and decodes those behind it if there are any. */
async function finishGzip(
  thread: EntryThread,
  job: EntryJob & { source: Blob },
  decoded: ChunksInOrder,
): Promise<void> {
  const { name, source } = job;
  const end = decoded.endByte! + GZIP_TRAILER_BYTES;
  const trailerBytes = new Uint8Array(await source.slice(decoded.endByte, end).arrayBuffer());
  const trailer = new DataView(
    trailerBytes.buffer,
    trailerBytes.byteOffset,
    trailerBytes.byteLength,
  );
  if (
    trailer.getUint32(0, true) !== decoded.crc32 ||
    trailer.getUint32(4, true) !== decoded.size % 2 ** 32
  ) {
    throw new Error(`Checksum mismatch for ${name}`);
  }
  const rest = source.slice(end);
  const magic = new Uint8Array(await rest.slice(0, 1).arrayBuffer());
  const verifyRest = async () => {
    if (job.verifyRawCrc32 === undefined) return;
    const beforeRest = crc32Bytes(trailerBytes, decoded.rawCrc32);
    const rawCrc =
      rest.size === 0
        ? beforeRest
        : rest.size <= 1024
          ? crc32Bytes(new Uint8Array(await rest.arrayBuffer()), beforeRest)
          : joinCrc32(beforeRest, await thread.call.crc32(rest), rest.size);
    if (rawCrc !== job.verifyRawCrc32) {
      throw new Error(
        `data CRC mismatch for ${name}: expected 0x${job.verifyRawCrc32.toString(16).padStart(8, "0")}, got 0x${rawCrc.toString(16).padStart(8, "0")}`,
      );
    }
  };
  await verifyRest();
  if (magic[0] !== 0x1f) return;
  thread.onEvent = (event) => {
    if (event.type === "chunk") decoded.addBytes(event.buffer);
    else if (event.type === "archive" && event.buffer instanceof ArrayBuffer)
      decoded.addBytes(event.buffer);
  };
  await thread.call.decode({ name, format: "gzip", source: rest, size: 0 });
}
