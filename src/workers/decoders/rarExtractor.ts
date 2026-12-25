import { isArchiveName } from "../../logs/archives";
import { rarCore } from "../../wasm/rarCore";
import {
  type ArchiveEntry,
  type Extraction,
  isWanted,
  MAX_ENTRY_BYTES,
  readerOf,
} from "./extraction";
import { decodeRarSegments, RarHelper } from "./rarSegments";

type RarEntry = ArchiveEntry & { packed: number; stored: boolean; crc32: number | null };

/** RAR members from this size decode with a helper worker; below it the helper costs more than it saves. */
const SEGMENTS_MIN_BYTES = 32 * 1024 * 1024;
/** Smaller RAR files cannot hold such a member of logs, so they start no helper. */
const HELPER_MIN_FILE_BYTES = 1024 * 1024;

/** Decode time of a RAR member: in the browser a stored member copies at about twice decode speed. */
const rarCost = (entry: RarEntry) => (entry.stored ? entry.size / 2 : entry.size);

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
  const { file, threads, members, sink, onProgress, onSplit } = job;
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
      // The helper is one more decoder. With nested archives the parsers are the limit,
      // so it would only take their processor time.
      if (decoders >= threads || entries.some((entry) => isArchiveName(entry.name))) {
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
