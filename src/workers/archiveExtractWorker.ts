import { archiveSuffix, baseName, identifyFile, isArchiveName } from "../logs/archives";
import { isIgnoredFile, type LogKind } from "../logs/kind";
import type { ReadCallback } from "../wasm/core";
import { type ZipCore, zipCore } from "../wasm/zipCore";
import type { RarHelper } from "./rarSegments";
import type { ExtractedEntryResponse } from "./zipExtractWorker";

type ArchiveEntry = { name: string; size: number; directory: boolean };
type TarEntry = ArchiveEntry & { offset: number };
type RarEntry = ArchiveEntry & { packed: number; stored: boolean; crc32: number | null };

/** Whether an entry can hold a log or an archive. */
const isWanted = (entry: ArchiveEntry) =>
  !entry.directory && entry.size > 0 && !isIgnoredFile(entry.name);

/** A log entry streamed in order as it decodes; `id` matches its ENTRY_RESULT numbering. */
export type ArchiveStreamBegin = {
  id: number;
  name: string;
  category: LogKind;
  size: number;
  /** CRC-32 of the bytes, when the archive stores it or the entry is small. */
  crc32?: number | undefined;
};

/** What an additional pass over an archive that was already decoded returns. */
export type ArchivePass = {
  /** Decode only the entries with these ids. */
  only?: number[];
  /** Return the CRC-32 of every entry instead of its bytes. */
  checksums?: boolean;
};

export type ArchiveWorkerResponse =
  | { type: "ENTRY_RESULT"; payload: ExtractedEntryResponse }
  | { type: "STREAM_BEGIN"; payload: ArchiveStreamBegin }
  | { type: "STREAM_CHUNK"; payload: { id: number; offset: number; buffer: ArrayBuffer } }
  | { type: "STREAM_END"; payload: { id: number; size: number } }
  /** RAR member index groups for sibling decoders, posted before this worker decodes. */
  | { type: "SPLIT"; payload: number[][] }
  | { type: "PROGRESS"; payload: { percent: number } }
  | {
      type: "RESULT";
      payload: {
        skipped: string[];
        /** Entry ids and CRC-32s, from a checksum pass. */
        checksums?: [number, number][] | undefined;
      };
    }
  | { type: "ERROR"; payload: { message: string } };

declare const self: {
  onmessage:
    | ((
        event: MessageEvent<{
          file: File;
          decoderWorkers: number;
          stream?: boolean;
          /** RAR member indices a sibling decoder extracts, from a SPLIT. */
          members?: number[];
          pass?: ArchivePass | undefined;
          /** Prepares the decoders instead of extracting; no file is set. */
          warmUp?: boolean;
        }>,
      ) => Promise<void>)
    | null;
  postMessage: (message: ArchiveWorkerResponse, transfer?: Transferable[]) => void;
};

/** Set when a message arrives. */
let zip: ZipCore;

/** Numbers entries in archive order across whole and streamed results. */
let entrySeq = 0;

/** Ids the current pass decodes; every entry when undefined. */
let onlyIds: Set<number> | undefined;
/** Entry ids and CRC-32s of a checksum pass. */
let checksums: [number, number][] | undefined;

/** Entries up to this size always get a CRC-32, which costs less than another pass. */
const SMALL_ENTRY = 1024 * 1024;

declare const FileReaderSync: {
  new (): { readAsArrayBuffer: (file: Blob) => ArrayBuffer };
};

function sendEntry(
  path: string,
  data: Uint8Array,
  storedCrc: number | null = null,
  reportProgress = true,
  id = ++entrySeq,
): void {
  if (checksums) {
    checksums.push([id, storedCrc ?? zip.crc32(data, 0)]);
    return;
  }
  const checksum = storedCrc ?? (data.length <= SMALL_ENTRY ? zip.crc32(data, 0) : undefined);
  const { name, category } = identifyFile(baseName(path), data);
  // SAFETY: the Rust streaming adapter and parallel 7z decoder allocate standalone output arrays.
  const buffer = data.buffer as ArrayBuffer;
  self.postMessage(
    {
      type: "ENTRY_RESULT",
      payload: {
        id,
        name,
        category,
        size: buffer.byteLength,
        buffer,
        crc32: checksum,
      },
    },
    [buffer],
  );
  if (reportProgress) self.postMessage({ type: "PROGRESS", payload: { percent: 50 } });
}

const STREAM_WINDOW = 8 * 1024 * 1024;

type EntrySink = {
  begin: (path: string, size: number, storedCrc?: number | null) => void;
  write: (view: Uint8Array) => void;
  end: () => void;
};

/**
 * Collects one decoded entry at a time. With `stream`, a log entry is classified from its
 * first window and then posted as STREAM_BEGIN / STREAM_CHUNK / STREAM_END while it
 * decodes, so parsing overlaps decoding; nested archives still come back whole.
 */
function createEntrySink(stream: boolean, reportProgress: boolean): EntrySink {
  let path = "";
  let size = 0;
  let id = 0;
  let mode: "stream" | "whole" | "checksum" | "skip" | undefined;
  let checksum: number | null = null;
  let window = new Uint8Array(0);
  let filled = 0;
  let whole = new Uint8Array(0);
  let written = 0;

  const decide = (): "stream" | "whole" => {
    const head = window.subarray(0, filled);
    const { name, category } = identifyFile(baseName(path), head);
    if (category !== "archive") {
      self.postMessage({
        type: "STREAM_BEGIN",
        payload: {
          id,
          name,
          category,
          size,
          crc32:
            checksum ?? (filled === size && size <= SMALL_ENTRY ? zip.crc32(head, 0) : undefined),
        },
      });
      return "stream";
    }
    whole = new Uint8Array(size);
    whole.set(head);
    written = filled;
    window = new Uint8Array(0);
    filled = 0;
    return "whole";
  };
  const flush = () => {
    const buffer = window.buffer;
    self.postMessage({ type: "STREAM_CHUNK", payload: { id, offset: written, buffer } }, [buffer]);
    written += filled;
    window = new Uint8Array(Math.min(STREAM_WINDOW, size - written));
    filled = 0;
  };

  return {
    begin(entryPath, entrySize, storedCrc = null) {
      path = entryPath;
      size = entrySize;
      id = ++entrySeq;
      written = 0;
      filled = 0;
      checksum = storedCrc;
      if (onlyIds && !onlyIds.has(id)) {
        mode = "skip";
        return;
      }
      if (checksums) {
        mode = "checksum";
        checksum = 0;
        return;
      }
      mode = stream ? undefined : "whole";
      if (stream) window = new Uint8Array(Math.min(STREAM_WINDOW, size));
      else whole = new Uint8Array(size);
    },
    write(view) {
      if (mode === "skip") return;
      if (mode === "checksum") {
        // Copied first: the view may be in the memory that this call can grow.
        checksum = zip.crc32(view.slice(), checksum!);
        return;
      }
      if (mode === "whole") {
        whole.set(view, written);
        written += view.byteLength;
        return;
      }
      let offset = 0;
      while (offset < view.byteLength) {
        if (filled === window.byteLength) throw new Error(`Decoded size mismatch for ${path}`);
        const take = Math.min(window.byteLength - filled, view.byteLength - offset);
        window.set(view.subarray(offset, offset + take), filled);
        filled += take;
        offset += take;
        if (filled < window.byteLength) continue;
        if (mode === undefined) mode = decide();
        if (mode === "whole") {
          whole.set(view.subarray(offset), written);
          written += view.byteLength - offset;
          return;
        }
        if (written + filled < size) flush();
      }
    },
    end() {
      if (mode === "skip") return;
      if (mode === "checksum") {
        checksums!.push([id, checksum!]);
        return;
      }
      if (mode === undefined) mode = decide();
      if (mode === "whole") {
        sendEntry(
          path,
          written === whole.byteLength ? whole : whole.slice(0, written),
          checksum,
          reportProgress,
          id,
        );
        whole = new Uint8Array(0);
        return;
      }
      if (filled > 0) {
        const buffer =
          filled === window.byteLength ? window.buffer : window.slice(0, filled).buffer;
        self.postMessage({ type: "STREAM_CHUNK", payload: { id, offset: written, buffer } }, [
          buffer,
        ]);
        written += filled;
      }
      window = new Uint8Array(0);
      filled = 0;
      self.postMessage({ type: "STREAM_END", payload: { id, size: written } });
    },
  };
}

/** RAR members from this size decode with a helper worker; below it the helper costs more than it saves. */
const SEGMENTS_MIN_BYTES = 32 * 1024 * 1024;
/** The largest array that every browser can make. */
const MAX_ENTRY_BYTES = 0x7fffffff;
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

let uploadArrived = false;
/** A helper started while idle, so a large RAR member never waits ~60 ms for one. */
let warmHelper: RarHelper | undefined;

/** Compiles the decoders and runs the RAR one, so the next archive starts at full speed. */
async function warmUp(): Promise<void> {
  const [{ rarCore }, { warmUpRar }, { startRarHelper }, openedZip] = await Promise.all([
    import("../wasm/rarCore"),
    import("./rarWarmUp"),
    import("./rarSegments"),
    zipCore.open(),
  ]);
  const module = await rarCore.compile();
  if (uploadArrived) return;
  warmHelper = startRarHelper(module);
  const rar = await rarCore.open();
  if (uploadArrived) return;
  await warmUpRar(
    rar,
    (bytes) => openedZip.crc32(bytes, 0),
    () => uploadArrived,
  );
}

function readerOf(file: File): ReadCallback {
  const reader = new FileReaderSync();
  return (offset, target) => {
    const bytes = reader.readAsArrayBuffer(file.slice(offset, offset + target.length));
    if (bytes.byteLength !== target.length) throw new Error("Truncated archive input");
    target.set(new Uint8Array(bytes));
  };
}

type Extraction = {
  file: File;
  /** Decoders that this archive may use. */
  decoderWorkers: number;
  /** Posts logs while they decode, instead of whole. */
  stream: boolean;
  /** RAR member indices a sibling decoder extracts, from a SPLIT. */
  members?: number[] | undefined;
  onSkipped: (path: string) => void;
};

async function extractRar({ file, decoderWorkers, stream, members, onSkipped }: Extraction) {
  const [{ rarCore }, rarSegments] = await Promise.all([
    import("../wasm/rarCore"),
    // Only this first decoder gets a helper, as it holds the largest member.
    !members && decoderWorkers > 1 && file.size >= HELPER_MIN_FILE_BYTES
      ? import("./rarSegments")
      : undefined,
  ]);
  const rar = await rarCore.open();
  let helper = rarSegments && (warmHelper ?? rarSegments.startRarHelper(await rarCore.compile()));
  if (!rarSegments) warmHelper?.worker.terminate();
  warmHelper = undefined;
  const extractor = new rar.RarExtractor(file.size, readerOf(file));
  try {
    // SAFETY: Rust serializes validated RAR entry names, sizes and file types.
    const entries = JSON.parse(extractor.manifest()) as RarEntry[];
    // Every decoder reports its share of the whole archive, so the shares add up.
    const progressTotal = entries.filter(isWanted).reduce((sum, { size }) => sum + size, 0);
    let progressDone = 0;
    let lastPercent = -1;
    let indices = members ?? entries.map((_, index) => index);
    if (!members) {
      let decoders = 1;
      if (!onlyIds && !checksums && !extractor.solid()) {
        // Members of a non-solid archive decode independently, so siblings take some.
        const wanted = indices.filter((index) => isWanted(entries[index]!));
        for (const entry of entries) if (!isWanted(entry)) onSkipped(entry.name);
        const groups = rarDecodeGroups(entries, wanted, Math.min(decoderWorkers, 4));
        if (groups.length > 1) self.postMessage({ type: "SPLIT", payload: groups.slice(1) });
        indices = groups[0]!;
        decoders = groups.length;
      }
      // The helper is one more decoder. With nested archives the parsers are the limit,
      // so it would only take their processor time.
      if (decoders >= decoderWorkers || entries.some((entry) => isArchiveName(entry.name))) {
        helper?.worker.terminate();
        helper = undefined;
      }
    }
    for (const index of indices) {
      const entry = entries[index]!;
      if (!isWanted(entry) || (onlyIds && !onlyIds.has(index + 1))) {
        onSkipped(entry.name);
        extractor.skip(index);
        continue;
      }
      if (entry.size > MAX_ENTRY_BYTES)
        throw new Error(`RAR entry exceeds the browser size limit: ${entry.name}`);
      const sink = createEntrySink(stream, false);
      // Ids follow the manifest, so entries keep archive order across decoders.
      entrySeq = index;
      sink.begin(entry.name, entry.size, entry.crc32);
      const write = (bytes: Uint8Array) => {
        sink.write(bytes);
        progressDone += bytes.length;
        const percent = Math.floor((progressDone * 100) / progressTotal);
        if (percent === lastPercent) return;
        lastPercent = percent;
        self.postMessage({ type: "PROGRESS", payload: { percent } });
      };
      const range = helper ? extractor.split_range(index) : [];
      if (rarSegments && helper && range.length > 0 && entry.size >= SEGMENTS_MIN_BYTES) {
        const padding = rar.rar_segment_padding();
        await rarSegments.decodeRarSegments(file, extractor, helper, index, range, padding, write);
      } else extractor.extract(index, write);
      sink.end();
    }
  } finally {
    extractor.free();
    helper?.worker.terminate();
  }
}

/** Reads the entries of an archive that is not compressed straight from the file. */
async function extractPlainTar({ file, onSkipped }: Extraction) {
  // SAFETY: Rust's TAR reader validates metadata, entry offsets and input bounds.
  const entries = JSON.parse(zip.inspect_tar_blob(file.size, readerOf(file))) as TarEntry[];
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(2, entries.length) }, async () => {
      while (next < entries.length) {
        const index = next++;
        const entry = entries[index]!;
        if (!isWanted(entry)) {
          onSkipped(entry.name);
          continue;
        }
        if (entry.size > MAX_ENTRY_BYTES)
          throw new Error(`Archive entry exceeds the browser size limit: ${entry.name}`);
        const buffer = await file.slice(entry.offset, entry.offset + entry.size).arrayBuffer();
        // Numbered by position, since two reads may finish in either order.
        sendEntry(entry.name, new Uint8Array(buffer), null, true, index + 1);
      }
    }),
  );
}

/** Decodes any archive but RAR from its start to its end. */
function extractInOrder({ file, stream, onSkipped }: Extraction, format: string) {
  const sink = createEntrySink(stream, true);
  zip.extract_archive_stream(
    file.size,
    format,
    readerOf(file),
    (path, size) => sink.begin(path, size),
    (bytes) => sink.write(bytes),
    () => sink.end(),
    onSkipped,
  );
}

async function extract(archive: Extraction): Promise<void> {
  const { file, decoderWorkers, onSkipped } = archive;
  const [header, openedZip] = await Promise.all([file.slice(0, 512).arrayBuffer(), zipCore.open()]);
  zip = openedZip;
  const suffix = archiveSuffix(new Uint8Array(header)) ?? /\.(?:rar|tar)$/i.exec(file.name)?.[0];
  const format = suffix?.slice(1).toLowerCase() ?? "tar";
  if (format === "rar") return extractRar(archive);
  if (format === "tar" && suffix) return extractPlainTar(archive);
  if (format === "7z") {
    if (file.size < 32) throw new Error("Truncated 7z archive header");
    const { extractSevenZip } = await import("./sevenZipExtractor");
    if (await extractSevenZip(file, zip, sendEntry, onSkipped, decoderWorkers)) return;
  }
  if (format === "xz" && decoderWorkers > 1) {
    const { extractXzTar } = await import("./xzExtractor");
    if (await extractXzTar(file, zip, sendEntry, onSkipped, decoderWorkers)) return;
  }
  if (format === "bz2" && decoderWorkers > 1 && file.size >= 1024 * 1024) {
    const { extractBzipTar } = await import("./bzipExtractor");
    return extractBzipTar(file, zip, sendEntry, onSkipped, decoderWorkers);
  }
  extractInOrder(archive, format);
}

self.onmessage = async ({ data }) => {
  if (data.warmUp) {
    // An upload that needs a decoder which failed to load reports it.
    await warmUp().catch(() => {});
    return;
  }
  uploadArrived = true;
  const { file, decoderWorkers, stream = false, members, pass } = data;
  onlyIds = pass?.only && new Set(pass.only);
  checksums = pass?.checksums ? [] : undefined;
  const skipped: string[] = [];
  const onSkipped = (path: string) => skipped.push(path);
  try {
    await extract({ file, decoderWorkers, stream, members, onSkipped });
    self.postMessage({ type: "RESULT", payload: { skipped, checksums } });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    self.postMessage({ type: "ERROR", payload: { message } });
  }
};
