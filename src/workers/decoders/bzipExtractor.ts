import { zipCore } from "../../wasm/zipCore";
import type { Extraction } from "./extraction";
import { BlockDecoders } from "./blockDecoders";
import { tarEntries } from "./tarEntries";

/** Where something looks like the start of a block or the end of a stream. */
type Marker = { bit: number; end: boolean };

const SCAN_BYTES = 8 * 1024 * 1024;

function bits(bytes: Uint8Array, start: number, length: number): number {
  let value = 0;
  for (let bit = start; bit < start + length; bit++) {
    if (bit >>> 3 >= bytes.length) throw new Error("Truncated Bzip2 trailer");
    value = value * 2 + ((bytes[bit >>> 3]! >>> (7 - (bit & 7))) & 1);
  }
  return value;
}

/** The block size of a stream, or undefined if these bytes do not start one. */
function streamLevel(header: Uint8Array): number | undefined {
  if (header[0] !== 66 || header[1] !== 90 || header[2] !== 104) return undefined;
  const level = header[3]! - 48;
  if (header.length < 4 || level < 1 || level > 9)
    throw new Error("Truncated or invalid Bzip2 stream header");
  return level;
}

async function findMarkers({ file, zip }: Extraction): Promise<Marker[]> {
  const scanner = new zip.BzipScanner();
  try {
    for (let offset = 0; offset < file.size; offset += SCAN_BYTES) {
      const bytes = await file.slice(offset, offset + SCAN_BYTES).arrayBuffer();
      scanner.scan(new Uint8Array(bytes));
    }
    // SAFETY: Rust serializes the scanner's bit offsets and marker kinds directly.
    return JSON.parse(scanner.markers()) as Marker[];
  } finally {
    scanner.free();
  }
}

/** Decodes the blocks in parallel, and checks each stream they are in. */
export async function extractBzipTar(job: Extraction): Promise<void> {
  const { file, threads, onProgress } = job;
  const markers = await findMarkers(job);
  const blocks = markers.flatMap(({ bit, end }, index) =>
    end ? [] : [{ file, start: bit, end: markers[index + 1]?.bit ?? file.size * 8 }],
  );
  const cores = navigator.hardwareConcurrency || 4;
  const count = Math.min(4, threads, cores, Math.max(1, blocks.length));
  const decoders = new BlockDecoders(count, await zipCore.compile());
  const tar = tarEntries(job);
  try {
    // A marker inside another block may be no block at all, so its failure only counts later.
    const decoded = decoders.decode(blocks, (decoder, block) =>
      decoder.bzip(block).catch((error: Error) => error),
    );
    let level = streamLevel(new Uint8Array(await file.slice(0, 4).arrayBuffer()));
    if (level === undefined) throw new Error("Invalid Bzip2 stream header");
    /** Where the next block or end has to be. */
    let expected = 32;
    let crc = 0;
    let ended = false;
    for (const { bit, end } of markers) {
      const block = end ? undefined : (await decoded.next()).value;
      if (bit < expected) continue;
      if (bit !== expected) throw new Error("Invalid Bzip2 block boundary");
      if (block) {
        if (block instanceof Error) throw block;
        if (block.length > level * 100_000) throw new Error("Bzip2 block exceeds its stream limit");
        expected = block.end;
        crc = (((crc << 1) | (crc >>> 31)) ^ block.crc) >>> 0;
        tar.feed(block.bytes);
        onProgress(bit / 8 / file.size);
        continue;
      }
      const start = Math.floor(bit / 8);
      const next = Math.ceil((bit + 80) / 8);
      const trailer = new Uint8Array(await file.slice(start, next + 4).arrayBuffer());
      if (bits(trailer, (bit % 8) + 48, 32) !== crc)
        throw new Error("Bzip2 stream checksum mismatch");
      ended = true;
      level = next === file.size ? undefined : streamLevel(trailer.subarray(next - start));
      if (level === undefined) break;
      crc = 0;
      expected = next * 8 + 32;
      ended = false;
    }
    if (!ended) throw new Error("Truncated Bzip2 stream");
    tar.finish();
  } finally {
    tar.free();
    decoders.end();
  }
}
