import { isArchiveName } from "../../logs/archives";
import { HEAD_BYTES } from "../../logs/kind";
import { rarCore } from "../../wasm/rarCore";
import {
  type ArchiveEntry,
  type Extraction,
  isWanted,
  MAX_ENTRY_BYTES,
  readNow,
  readerOf,
} from "./extraction";
import { decodeRarSegments, RarHelper } from "./rarSegments";

type RarEntry = ArchiveEntry & { packed: number; stored: boolean; crc32: number | null };

/** RAR members from this size decode with a helper worker; below it the helper costs more than it saves. */
const SEGMENTS_MIN_BYTES = 32 * 1024 * 1024;
/** Smaller RAR files cannot hold such a member of logs, so they start no helper. */
const HELPER_MIN_FILE_BYTES = 1024 * 1024;
/** Slice size when streaming a stored member directly from the File. */
const STORED_CHUNK_BYTES = 4 * 1024 * 1024;

/** Decode time of a RAR member: stored archives slice in O(1); stored logs copy fast. */
const rarCost = (entry: RarEntry) =>
  entry.stored ? (isArchiveName(entry.name) ? 0 : entry.size / 4) : entry.size;

/**
 * Splits independent RAR members over the fewest decoders that reach the shortest finish
 * (largest first, each to the least loaded). A group lists nested archives first, so their
 * own decoders start early, then logs in archive order.
 */
function rarDecodeGroups(entries: RarEntry[], wanted: number[], cap: number): number[][] {
  const byCost = wanted.toSorted((a, b) => rarCost(entries[b]!) - rarCost(entries[a]!));
  let best = [wanted];
  let bestSpan = Infinity;
  for (let count = 1; count <= Math.min(cap, wanted.length); count++) {
    const groups: number[][] = Array.from({ length: count }, () => []);
    const loads = Array.from({ length: count }, () => 0);
    for (const index of byCost) {
      const slot = loads.indexOf(Math.min(...loads));
      groups[slot]!.push(index);
      loads[slot]! += rarCost(entries[index]!);
    }
    // Each decoder holds its own Wasm instance and window, so it has to pay for itself.
    const span = Math.max(...loads);
    if (span < bestSpan * 0.9) {
      best = groups;
      bestSpan = span;
    }
  }
  const nested = (index: number) => (isArchiveName(entries[index]!.name) ? 0 : 1);
  return best.map((group) => group.toSorted((a, b) => nested(a) - nested(b) || a - b));
}

/** Decodes a RAR archive, or some of its members. `warmHelper` is a helper that has started. */
export async function extractRar(job: Extraction, warmHelper?: RarHelper): Promise<void> {
  const { file, threads, zip, members, sink, onProgress, onSplit } = job;
  // Only the first decoder gets a helper, as it holds the largest member.
  const mayHelp = !members && threads > 1 && file.size >= HELPER_MIN_FILE_BYTES;
  if (!mayHelp) warmHelper?.end();
  const rar = await rarCore.open();
  let helper = mayHelp ? (warmHelper ?? new RarHelper(await rarCore.compile())) : undefined;
  const extractor = new rar.RarExtractor(file.size, readerOf(file));
  try {
    // SAFETY: Rust serializes validated RAR entry names, sizes and file types.
    const entries = JSON.parse(extractor.manifest()) as RarEntry[];
    const total = entries.filter(isWanted).reduce((sum, { size }) => sum + size, 0);
    let done = 0;
    let indices = members ?? entries.map((_, index) => index);
    if (!members) {
      let decoders = 1;
      if (sink.isFullPass && !extractor.solid()) {
        // Members of a non-solid archive decode independently, so siblings take some.
        const wanted = indices.filter((index) => isWanted(entries[index]!));
        const groups = rarDecodeGroups(entries, wanted, Math.min(threads, 4));
        if (groups.length > 1) onSplit(groups.slice(1));
        indices = groups[0]!;
        decoders = groups.length;
      }
      // Stored nested archives only slice the File; compressed ones need decoder threads.
      if (
        decoders >= threads ||
        entries.some((entry) => !entry.stored && isArchiveName(entry.name))
      ) {
        helper?.end();
        helper = undefined;
      }
    }
    for (const index of indices) {
      const entry = entries[index]!;
      // Ids follow the manifest, so entries keep archive order across decoders.
      const id = index + 1;
      if (!isWanted(entry) || !sink.needs(id)) {
        extractor.skip(index);
        continue;
      }
      if (entry.size > MAX_ENTRY_BYTES)
        throw new Error(`RAR entry exceeds the browser size limit: ${entry.name}`);
      const stored = entry.stored ? extractor.stored_range(index) : [];
      if (stored.length === 2) {
        const [offset, length] = [stored[0]!, stored[1]!];
        const head = readNow(file, offset, offset + Math.min(HEAD_BYTES, length));
        const blob = file.slice(offset, offset + length);
        // Verify small stored archives inline so they never spawn extra checksum workers.
        let verifyCrc = entry.crc32 ?? undefined;
        if (verifyCrc !== undefined && length <= 1024 * 1024) {
          const raw = length <= HEAD_BYTES ? head : readNow(file, offset, offset + length);
          const actual = zip.crc32(raw, 0);
          if (actual !== verifyCrc) {
            throw new Error(
              `data CRC mismatch for ${entry.name}: expected 0x${verifyCrc.toString(16).padStart(8, "0")}, got 0x${actual.toString(16).padStart(8, "0")}`,
            );
          }
          verifyCrc = undefined;
        }
        if (sink.archiveBlob(entry.name, head, blob, entry.crc32, verifyCrc, id)) {
          done += length;
          onProgress(done / total);
          continue;
        }
        // Stream stored logs straight from the File, bypassing Wasm buffering and copies.
        const writer = sink.begin(entry.name, entry.size, entry.crc32, id);
        let crc = 0;
        let next = file.slice(offset, offset + Math.min(STORED_CHUNK_BYTES, length)).arrayBuffer();
        for (let at = 0; at < length; at += STORED_CHUNK_BYTES) {
          const bytes = new Uint8Array(await next);
          const nextAt = at + STORED_CHUNK_BYTES;
          if (nextAt < length) {
            next = file
              .slice(offset + nextAt, offset + Math.min(nextAt + STORED_CHUNK_BYTES, length))
              .arrayBuffer();
            next.catch(() => {});
          }
          if (entry.crc32 !== null) crc = zip.crc32(bytes, crc);
          writer.write(bytes);
          done += bytes.length;
          onProgress(done / total);
        }
        if (entry.crc32 !== null && crc !== entry.crc32) {
          throw new Error(
            `data CRC mismatch for ${entry.name}: expected 0x${entry.crc32.toString(16).padStart(8, "0")}, got 0x${crc.toString(16).padStart(8, "0")}`,
          );
        }
        writer.end();
        continue;
      }
      const writer = sink.begin(entry.name, entry.size, entry.crc32, id);
      const write = (bytes: Uint8Array) => {
        writer.write(bytes);
        done += bytes.length;
        onProgress(done / total);
      };
      const range = helper ? extractor.split_range(index) : [];
      if (helper && range.length > 0 && entry.size >= SEGMENTS_MIN_BYTES) {
        const padding = rar.rar_segment_padding();
        await decodeRarSegments(file, extractor, helper, index, range, padding, write);
      } else extractor.extract(index, write);
      writer.end();
    }
  } finally {
    extractor.free();
    helper?.end();
  }
}
