import { zipCore } from "../../wasm/zipCore";
import { BlockDecoders } from "./blockDecoders";
import { type ArchiveEntry, type Extraction, isWanted, MAX_ENTRY_BYTES } from "./extraction";

type SevenBlock = {
  start: number;
  size: number;
  unpacked: number;
  crc: number | null;
};
type SevenFile = ArchiveEntry & { block: number | null; crc: number | null };
type SevenIndex = { blocks: SevenBlock[]; files: SevenFile[] };
type Segment = { start: number; end: number; offset: number; size: number };
type PlannedFile = SevenFile & { offset: number; skip: boolean; checksum: number };

const WINDOW = 8 * 1024 * 1024;
const MAX_SEGMENT = 32 * 1024 * 1024;

async function scanSegments(file: File, block: SevenBlock): Promise<Segment[] | undefined> {
  const segments: Segment[] = [];
  const end = block.start + block.size;
  let position = block.start;
  let cacheStart = -1;
  let cache = new Uint8Array();
  let start = position;
  let offset = 0;
  let size = 0;
  let groupSize = 0;
  const flush = () => {
    if (!size) return;
    segments.push({ start, end: position, offset, size });
    offset += size;
    start = position;
    size = 0;
    groupSize = 0;
  };
  while (position < end) {
    if (position < cacheStart || position + 6 > cacheStart + cache.length) {
      cacheStart = position;
      cache = new Uint8Array(
        await file.slice(position, Math.min(end, position + 16 * 1024 * 1024)).arrayBuffer(),
      );
    }
    const at = position - cacheStart;
    const control = cache[at]!;
    if (control === 0) {
      flush();
      return position + 1 === end && offset === block.unpacked ? segments : undefined;
    }
    const reset = control >= 0xe0 || control === 1;
    if (position === block.start && !reset) return;
    if (reset) {
      groupSize = 0;
      if (size >= WINDOW) flush();
    }
    const header = control >= 0xc0 ? 6 : control >= 0x80 ? 5 : 3;
    if ((control > 2 && control < 0x80) || at + header > cache.length) return;
    const unpacked =
      control >= 0x80
        ? ((control & 31) << 16) + (cache[at + 1]! << 8) + cache[at + 2]! + 1
        : (cache[at + 1]! << 8) + cache[at + 2]! + 1;
    const compressed = control >= 0x80 ? (cache[at + 3]! << 8) + cache[at + 4]! + 1 : unpacked;
    groupSize += unpacked;
    size += unpacked;
    if (groupSize > MAX_SEGMENT || size > MAX_SEGMENT || position + header + compressed > end)
      return;
    position += header + compressed;
  }
  return;
}

/** Decodes archives of independent LZMA2 ranges in parallel, and returns false for others. */
export async function extractSevenZip(job: Extraction): Promise<boolean> {
  const { file, threads, zip, sink, onProgress } = job;
  const tailStart = Math.max(0, file.size - 256 * 1024);
  const [signature, tail] = await Promise.all([
    file.slice(0, 32).arrayBuffer(),
    file.slice(tailStart).arrayBuffer(),
  ]);
  const json = zip.inspect_sevenz(
    new Uint8Array(signature),
    new Uint8Array(tail),
    tailStart,
    file.size,
  );
  if (!json) return false;
  // SAFETY: Rust serializes this exact metadata structure after validating the 7z header.
  const index = JSON.parse(json) as SevenIndex;
  const plans: { files: PlannedFile[]; segments: Segment[] }[] = [];
  for (const [blockIndex, block] of index.blocks.entries()) {
    let offset = 0;
    const files = index.files
      .filter((entry) => entry.block === blockIndex && !entry.directory && entry.size > 0)
      .map((entry) => {
        const planned = { ...entry, offset, skip: !isWanted(entry), checksum: 0 };
        offset += entry.size;
        return planned;
      });
    if (
      offset !== block.unpacked ||
      files.some((entry) => !Number.isSafeInteger(entry.size) || entry.size > MAX_ENTRY_BYTES)
    )
      return false;
    // A folder-only CRC cannot be checked before emitting several files from that folder.
    if (block.crc !== null) {
      if (files.length > 1) return false;
      if (files[0]?.crc !== null && files[0]?.crc !== block.crc) return false;
      if (files[0] && files[0].crc === null) files[0].crc = block.crc;
    }
    const segments = await scanSegments(file, block);
    if (!segments) return false;
    plans.push({ files, segments });
  }
  const segments = plans.flatMap((plan) => plan.segments);
  const threadBytes = segments.reduce(
    (most, { start, end, size }) => Math.max(most, 2 * size + 2 * (end - start)),
    WINDOW,
  );
  const count = Math.min(
    threads,
    Math.max(1, segments.length),
    navigator.hardwareConcurrency || 4,
    Math.max(1, Math.floor((threads * 64 * 1024 * 1024) / threadBytes)),
  );
  const decoders = new BlockDecoders(count, await zipCore.compile());
  let done = 0;
  try {
    for (const plan of plans) {
      let output: Uint8Array | undefined;
      let current: PlannedFile | undefined;
      const partsIn = (segment: Segment) =>
        plan.files
          .filter(
            (entry) =>
              entry.crc !== null &&
              entry.offset < segment.offset + segment.size &&
              entry.offset + entry.size > segment.offset,
          )
          .map((entry) => ({
            offset: Math.max(entry.offset, segment.offset) - segment.offset,
            length:
              Math.min(entry.offset + entry.size, segment.offset + segment.size) -
              Math.max(entry.offset, segment.offset),
          }));
      const decoded = decoders.decode(plan.segments, async (decoder, segment) => {
        const input = file.slice(segment.start, segment.end);
        const parts = partsIn(segment);
        return { segment, ...(await decoder.lzma2({ input, size: segment.size, parts })) };
      });
      for await (const { segment, bytes, checksums } of decoded) {
        let checksumIndex = 0;
        for (const entry of plan.files) {
          const begin = Math.max(entry.offset, segment.offset);
          const end = Math.min(entry.offset + entry.size, segment.offset + segment.size);
          if (begin >= end) continue;
          if (entry.crc !== null)
            entry.checksum = zip.sevenz_crc_combine(
              entry.checksum,
              checksums[checksumIndex++]!,
              end - begin,
            );
          if (!entry.skip) {
            if (current !== entry) {
              current = entry;
              output = new Uint8Array(entry.size);
            }
            output!.set(
              bytes.subarray(begin - segment.offset, end - segment.offset),
              begin - entry.offset,
            );
          }
          if (end === entry.offset + entry.size) {
            if (entry.crc !== null && entry.checksum !== entry.crc)
              throw new Error(`7z checksum mismatch: ${entry.name}`);
            if (!entry.skip) {
              sink.whole(entry.name, output!, entry.crc);
              output = undefined;
              current = undefined;
            }
          }
        }
        onProgress(++done / segments.length);
      }
    }
    return true;
  } finally {
    decoders.end();
  }
}
