import type { RarExtractor } from "../wasm/pkg_rar/rar_core.js";

const UNPACKED_BYTES = 1024 * 1024;
const PACKED_BYTES = 1024 * 1024;
const PASSES = 4;
const SIGNATURE = [0x52, 0x61, 0x72, 0x21, 0x1a, 7, 1, 0];

/** A RAR5 variable-length integer. */
function vint(value: number): number[] {
  const bytes: number[] = [];
  for (; value > 127; value = Math.floor(value / 128)) bytes.push((value % 128) | 128);
  return [...bytes, value];
}

function header(crc32: (bytes: Uint8Array) => number, body: number[]): number[] {
  const bytes = [...vint(body.length), ...body];
  const sum = crc32(Uint8Array.from(bytes));
  return [sum & 255, (sum >>> 8) & 255, (sum >>> 16) & 255, sum >>> 24, ...bytes];
}

/**
 * A RAR5 archive with one member of pseudo-random symbols. Every Huffman code in it is
 * complete, so any bits decode to literals and matches.
 */
function sampleArchive(crc32: (bytes: Uint8Array) => number): Uint8Array {
  const run = (count: number, length: number) => Array.from({ length: count }, () => length);
  // Literals, then match lengths.
  const main = [...run(128, 8), ...run(129, 0), 4, ...run(14, 5), ...run(34, 0)];
  const distances = [...run(8, 4), ...run(16, 5), ...run(40, 0)];
  const lowDistanceBits = run(16, 4);
  const repeats = [...run(16, 4), ...run(28, 0)];
  const lengths = [...main, ...distances, ...lowDistanceBits, ...repeats];
  const used = [0, 4, 5, 8];
  let bits = "";
  for (let length = 0; length < 20; length++) bits += used.includes(length) ? "0010" : "0000";
  for (const length of lengths) bits += used.indexOf(length).toString(2).padStart(2, "0");
  const tables = (bits.match(/.{1,8}/g) ?? []).map((byte) => parseInt(byte.padEnd(8, "0"), 2));

  const size = tables.length + PACKED_BYTES;
  const sizes = [size & 255, (size >> 8) & 255, size >> 16];
  // The last block, with tables, a 3-byte size and 8 bits used of its last byte.
  const flags = 0x40 | 0x80 | (2 << 3) | 7;
  const block = [flags, sizes.reduce((sum, byte) => sum ^ byte, 0x5a ^ flags), ...sizes, ...tables];
  const symbols = new Uint8Array(PACKED_BYTES);
  for (let i = 0, state = 1; i < PACKED_BYTES; i++) {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    symbols[i] = state >>> 16;
  }

  const packed = block.length + PACKED_BYTES;
  // A file header with a data area: a zero CRC-32, method 3, 2 MB dictionary, name "a".
  const file = [2, 2, ...vint(packed), 4, ...vint(UNPACKED_BYTES), 0, 0, 0, 0, 0];
  const start = [
    ...SIGNATURE,
    ...header(crc32, [1, 0, 0]),
    ...header(crc32, [...file, ...vint((3 << 7) | (4 << 10)), 0, 1, 97]),
    ...block,
  ];
  const end = header(crc32, [5, 0, 0]);
  const archive = new Uint8Array(start.length + PACKED_BYTES + end.length);
  archive.set(start);
  archive.set(symbols, start.length);
  archive.set(end, start.length + PACKED_BYTES);
  return archive;
}

/**
 * Decodes a generated archive a few times, so the browser has optimized the decoder before
 * the first upload. Stops as soon as `busy` says a real one has arrived.
 */
export async function warmUpRar(
  Extractor: typeof RarExtractor,
  memory: WebAssembly.Memory,
  crc32: (bytes: Uint8Array) => number,
  busy: () => boolean,
): Promise<void> {
  const archive = sampleArchive(crc32);
  for (let pass = 0; pass < PASSES; pass++) {
    const extractor = new Extractor(
      archive.length,
      (offset: number, pointer: number, length: number) => {
        new Uint8Array(memory.buffer, pointer, length).set(
          archive.subarray(offset, offset + length),
        );
      },
    );
    try {
      extractor.extract(0, () => {});
    } catch {
      // Expected at the end: the header's CRC-32 is not the real one.
    } finally {
      extractor.free();
    }
    await new Promise((resolve) => setTimeout(resolve));
    if (busy()) return;
  }
}
