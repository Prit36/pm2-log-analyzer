import { identifyFile, zipDataStart } from "../../logs/archives";
import { zipCore } from "../../wasm/zipCore";
import { inOrder, notify, serve, transfer } from "../rpc";
import { ByteCollector } from "./byteCollector";
import { type ChunkDecodeJob, decodeChunks, type DecodedChunk } from "./chunkDecoder";
import type { DecodedLog, DecoderEvent } from "./decoderEvent";

/** A gzip file or an entry of a ZIP file. */
export type EntryJob = {
  /** Without a folder or the suffix of a gzip file. */
  name: string;
  format: "deflate" | "stored" | "gzip";
  /**
   * The compressed bytes. A port delivers them as ArrayBuffers in order, then null, so that the
   * sender pays for reading.
   */
  source: ArrayBuffer | Blob | MessagePort;
  /** Only for ZIP entries, whose source starts at their local header. */
  compressedSize?: number | undefined;
  /** Decoded size, which the end of a gzip file only gives modulo 2^32. */
  size: number;
  /** Expected CRC-32 of the raw compressed source (for stored gzip entries inside RAR). */
  verifyRawCrc32?: number | undefined;
};

/** What a decoder tells while it decodes some of the chunks of a log. */
export type ChunkEvent = {
  type: "part";
  part: DecodedChunk;
  /** Set for the first chunk of the log. */
  file?: ReturnType<typeof identifyFile>;
};

/** Decoded bytes per streamed chunk and per Wasm output window. */
const OUTPUT_WINDOW = 4 * 1024 * 1024;
const INPUT_WINDOW = 2 * 1024 * 1024;

const tell = (event: DecoderEvent | ChunkEvent, moved: Transferable[]) =>
  notify(transfer(event, moved));

/** Where the compressed bytes are in a source that starts with `head`. */
function compressedRange({ compressedSize }: EntryJob, head: ArrayBuffer) {
  if (compressedSize === undefined) return { start: 0, end: Infinity };
  const start = zipDataStart(head);
  return { start, end: start + compressedSize };
}

/** The ArrayBuffers that a port delivers, until null. */
async function* received(port: MessagePort): AsyncGenerator<ArrayBuffer, void> {
  const queue: (ArrayBuffer | null)[] = [];
  let wake = () => {};
  port.onmessage = ({ data }: MessageEvent<ArrayBuffer | null>) => {
    queue.push(data);
    wake();
  };
  for (;;) {
    while (queue.length === 0) await new Promise<void>((resolve) => (wake = resolve));
    const buffer = queue.shift()!;
    if (buffer === null) break;
    yield buffer;
  }
  port.close();
}

async function* piecesOf(source: EntryJob["source"]): AsyncGenerator<ArrayBuffer, void> {
  if (source instanceof MessagePort) yield* received(source);
  else yield source instanceof ArrayBuffer ? source : await source.arrayBuffer();
}

async function* compressedPieces(job: EntryJob): AsyncGenerator<Uint8Array, void> {
  let range: { start: number; end: number } | undefined;
  let offset = 0;
  for await (const piece of piecesOf(job.source)) {
    range ??= compressedRange(job, piece);
    const from = Math.max(range.start, offset);
    const to = Math.min(range.end, offset + piece.byteLength);
    if (to > from) yield new Uint8Array(piece, from - offset, to - from);
    offset += piece.byteLength;
  }
}

/** Buffers of chunks that the parser gave back. */
class SpareWindows {
  /** The end for the parser. */
  readonly port: MessagePort;
  readonly #own: MessagePort;
  readonly #buffers: ArrayBuffer[] = [];
  readonly #tick = new MessageChannel();

  constructor() {
    const { port1, port2 } = new MessageChannel();
    this.port = port2;
    this.#own = port1;
    port1.onmessage = ({ data }: MessageEvent<ArrayBuffer>) => {
      if (data.byteLength === OUTPUT_WINDOW && this.#buffers.length < 4) this.#buffers.push(data);
    };
  }

  /** Copies a window. New memory for each would take longer than the copy. */
  async copy(view: Uint8Array): Promise<ArrayBuffer> {
    if (view.length === OUTPUT_WINDOW && this.#buffers.length === 0) await this.#nextTask();
    const buffer = view.length === OUTPUT_WINDOW ? this.#buffers.pop() : undefined;
    if (!buffer) return view.slice().buffer;
    new Uint8Array(buffer).set(view);
    return buffer;
  }

  close(): void {
    this.#own.close();
  }

  /** Resolves after the messages that already arrived, such as buffers, are handled. */
  #nextTask(): Promise<void> {
    return new Promise((resolve) => {
      this.#tick.port1.onmessage = () => resolve();
      this.#tick.port2.postMessage(null);
    });
  }
}

/** Decodes gzip files and the entries of ZIP files. */
export class EntryDecoder {
  readonly #zip = zipCore.open();

  /** Decodes a file, and tells what it is while it does. */
  async decode(job: EntryJob): Promise<void> {
    const zip = await this.#zip;
    const windows = new SpareWindows();
    let archive: ByteCollector | undefined;
    let file: ReturnType<typeof identifyFile> | undefined;
    let size = 0;
    const rawCrc = job.verifyRawCrc32 !== undefined ? { value: 0 } : undefined;
    try {
      for await (const view of this.#decodedWindows(job, rawCrc)) {
        if (!file) {
          file = identifyFile(job.name, view);
          if (file.kind === "archive") archive = new ByteCollector(job.size);
          else if (file.kind !== "unknown") {
            const { name, kind } = file;
            const log: DecodedLog = { name, kind, size: job.size, recycle: windows.port };
            tell({ type: "log", id: 0, log }, [windows.port]);
          }
        }
        size += view.length;
        if (file.kind === "unknown") continue;
        if (archive) archive.add(view);
        else {
          const buffer = await windows.copy(view);
          tell({ type: "chunk", id: 0, buffer }, [buffer]);
        }
      }
    } finally {
      windows.close();
    }
    if (rawCrc && rawCrc.value !== job.verifyRawCrc32) {
      throw new Error(
        `data CRC mismatch for ${job.name}: expected 0x${job.verifyRawCrc32!.toString(16).padStart(8, "0")}, got 0x${rawCrc.value.toString(16).padStart(8, "0")}`,
      );
    }
    if (job.format !== "gzip" && size !== job.size) {
      throw new Error(`Decoded size mismatch for ${job.name}`);
    }
    if (archive && file) {
      const buffer = archive.finish();
      tell({ type: "archive", id: 0, name: file.name, buffer }, [buffer]);
    } else if (file && file.kind !== "unknown") tell({ type: "end", id: 0, size }, []);
    void zip;
  }

  /** Decodes this worker's chunks of a log that several workers share. */
  async decodeChunks(job: ChunkDecodeJob, name: string): Promise<void> {
    const zip = await this.#zip;
    const inflater = new zip.ChunkInflater();
    try {
      await decodeChunks(job, inflater, zip.memory, (part) => {
        const isFirst = part.index === 0;
        const file = isFirst ? { file: identifyFile(name, new Uint8Array(part.buffer)) } : {};
        tell({ type: "part", part, ...file }, [part.buffer]);
      });
    } finally {
      inflater.free();
    }
  }

  /** The CRC-32 of a file. */
  async crc32(file: Blob): Promise<number> {
    const zip = await this.#zip;
    const read = (at: number) => file.slice(at, at + OUTPUT_WINDOW).arrayBuffer();
    let checksum = 0;
    let next = read(0);
    for (let at = 0; at < file.size; at += OUTPUT_WINDOW) {
      const bytes = new Uint8Array(await next);
      next = read(at + OUTPUT_WINDOW);
      // It fails again when it is awaited.
      next.catch(() => {});
      checksum = zip.crc32(bytes, checksum);
    }
    return checksum;
  }

  /** The decoded bytes. Each piece can be used until the next one is asked for. */
  #decodedWindows(job: EntryJob, rawCrc?: { value: number }): AsyncGenerator<Uint8Array, void> {
    const pieces = compressedPieces(job);
    return job.format === "stored" ? windowsOf(pieces) : this.#inflate(job, pieces, rawCrc);
  }

  async *#inflate(
    job: EntryJob,
    pieces: AsyncGenerator<Uint8Array, void>,
    rawCrc?: { value: number },
  ): AsyncGenerator<Uint8Array, void> {
    const zip = await this.#zip;
    const stream = new zip.InflateStream(job.format === "gzip", OUTPUT_WINDOW);
    try {
      let input: Uint8Array = new Uint8Array(0);
      let offset = 0;
      for (;;) {
        const status = stream.pump();
        if (status !== 0) {
          const length = stream.output_len();
          if (length > 0) yield new Uint8Array(zip.memory.buffer, stream.output_ptr(), length);
          stream.reset_output();
          if (status === 2) {
            if (rawCrc) {
              if (offset < input.length) {
                rawCrc.value = zip.crc32(input.subarray(offset), rawCrc.value);
              }
              for await (const rest of pieces) {
                rawCrc.value = zip.crc32(rest, rawCrc.value);
              }
            }
            return;
          }
          continue;
        }
        if (offset >= input.length) {
          const next = await pieces.next();
          if (next.done) {
            stream.end_input();
            continue;
          }
          input = next.value;
          offset = 0;
        }
        const taken = input.subarray(offset, offset + INPUT_WINDOW);
        // Before the view, as room for the input can move the memory.
        const target = stream.input_ptr(taken.length);
        new Uint8Array(zip.memory.buffer, target, taken.length).set(taken);
        // Hash bytes already in Wasm linear memory to avoid re-reading or extra copies.
        if (rawCrc) rawCrc.value = zip.crc32_at(target, taken.length, rawCrc.value);
        offset += taken.length;
      }
    } finally {
      stream.free();
    }
  }
}

/** Joins or cuts pieces to whole windows; only the last one can be smaller. */
async function* windowsOf(
  pieces: AsyncGenerator<Uint8Array, void>,
): AsyncGenerator<Uint8Array, void> {
  let rest: Uint8Array = new Uint8Array(0);
  for await (const piece of pieces) {
    let input = piece;
    if (rest.length > 0) {
      input = new Uint8Array(rest.length + piece.length);
      input.set(rest);
      input.set(piece, rest.length);
    }
    let offset = 0;
    for (; offset + OUTPUT_WINDOW <= input.length; offset += OUTPUT_WINDOW) {
      yield input.subarray(offset, offset + OUTPUT_WINDOW);
    }
    rest = input.subarray(offset);
  }
  if (rest.length > 0) yield rest;
}

serve(inOrder(new EntryDecoder()));
