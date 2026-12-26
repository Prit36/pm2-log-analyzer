import {
  type ArchiveEntry,
  type Extraction,
  isWanted,
  MAX_ENTRY_BYTES,
  readerOf,
} from "./extraction";

type TarEntry = ArchiveEntry & { offset: number };

/** Reads the entries of an archive that is not compressed straight from the file. */
export async function extractPlainTar({ file, zip, sink, onProgress }: Extraction) {
  // SAFETY: Rust's TAR reader validates metadata, entry offsets and input bounds.
  const entries = JSON.parse(zip.inspect_tar_blob(file.size, readerOf(file))) as TarEntry[];
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(2, entries.length) }, async () => {
      while (next < entries.length) {
        const index = next++;
        const entry = entries[index]!;
        if (!isWanted(entry)) continue;
        if (entry.size > MAX_ENTRY_BYTES)
          throw new Error(`Archive entry exceeds the browser size limit: ${entry.name}`);
        const buffer = await file.slice(entry.offset, entry.offset + entry.size).arrayBuffer();
        // Numbered by position, since two reads may finish in either order.
        sink.whole(entry.name, new Uint8Array(buffer), null, index + 1);
        onProgress((entry.offset + entry.size) / file.size);
      }
    }),
  );
}
