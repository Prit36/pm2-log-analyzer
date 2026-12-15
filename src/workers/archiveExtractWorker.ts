import { archiveSuffix, isArchiveName } from "../utils/archiveFormats";
import { compileZipCoreModule } from "../wasm/loadZipCore";
import init, {
  classify_log_name_or_content,
  crc32,
  extract_archive_stream,
  inspect_tar_blob,
} from "../wasm/pkg_zip/zip_core.js";
import type { RarHelper } from "./rarSegments";
import type { ZipWorkerResponse } from "./zipExtractWorker";

export type ArchiveEntryInfo = {
  name: string;
  category: "pm2" | "mongo" | "nginx" | "unknown" | "archive" | "skip";
  size: number;
};

type ManifestEntry = { name: string; size: number; directory: boolean };
type TarEntry = ManifestEntry & { offset: number };
type RarManifestEntry = ManifestEntry & { packed: number; stored: boolean; crc32: number | null };

/** A log entry streamed in order as it decodes; `id` matches its ENTRY_RESULT numbering. */
export type ArchiveStreamBegin = {
  id: number;
  name: string;
  category: "pm2" | "mongo" | "nginx";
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
  | ZipWorkerResponse
  | { type: "MANIFEST"; payload: ArchiveEntryInfo[] }
  | { type: "STREAM_BEGIN"; payload: ArchiveStreamBegin }
  | { type: "STREAM_CHUNK"; payload: { id: number; offset: number; buffer: ArrayBuffer } }
  | { type: "STREAM_END"; payload: { id: number; size: number } }
  /** RAR member index groups for sibling decoders, posted before this worker decodes. */
  | { type: "SPLIT"; payload: number[][] };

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
    checksums.push([id, storedCrc ?? crc32(data, 0)]);
    return;
  }
  const checksum = storedCrc ?? (data.length <= SMALL_ENTRY ? crc32(data, 0) : undefined);
  const name = path.replace(/\\/g, "/").split("/").pop() || path;
  // SAFETY: the Rust streaming adapter and parallel 7z decoder allocate standalone output arrays.
  const buffer = data.buffer as ArrayBuffer;
  const suffix = archiveSuffix(data);
  const nested = suffix !== null || isArchiveName(name);
  const cleanName = suffix && !isArchiveName(name) ? name + suffix : name;
  const sniffed = classify_log_name_or_content(name, data.subarray(0, 4096));
  self.postMessage(
    {
      type: "ENTRY_RESULT",
      payload: {
        id,
        name: cleanName,
        category: nested
          ? "archive"
          : sniffed === "mongo"
            ? "mongo"
            : sniffed === "nginx"
              ? "nginx"
              : "pm2",
        size: buffer.byteLength,
        buffer,
        crc32: checksum,
      },
    },
    [buffer],
  );
  if (reportProgress)
    self.postMessage({ type: "PROGRESS", payload: { stage: `Extracted ${name}`, percent: 50 } });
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
    const name = path.replace(/\\/g, "/").split("/").pop() || path;
    const head = window.subarray(0, filled);
    const nested = archiveSuffix(head) !== null || isArchiveName(name);
    if (!nested) {
      const sniffed = classify_log_name_or_content(name, head.subarray(0, 4096));
      self.postMessage({
        type: "STREAM_BEGIN",
        payload: {
          id,
          name,
          category: sniffed === "mongo" ? "mongo" : sniffed === "nginx" ? "nginx" : "pm2",
          size,
          crc32: checksum ?? (filled === size && size <= SMALL_ENTRY ? crc32(head, 0) : undefined),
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
        checksum = crc32(view.slice(), checksum!);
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

function entryInfo(path: string, size: number, isFile = true): ArchiveEntryInfo {
  const name = path.replace(/\\/g, "/").split("/").pop() || path;
  const category = classify_log_name_or_content(name, new Uint8Array());
  return {
    name,
    size,
    category:
      !isFile || category === "skip" || path.startsWith("__MACOSX/")
        ? "skip"
        : isArchiveName(name)
          ? "archive"
          : category === "mongo"
            ? "mongo"
            : category === "nginx"
              ? "nginx"
              : category === "pm2"
                ? "pm2"
                : "unknown",
  };
}

/** RAR members from this size decode with a helper worker; below it the helper costs more than it saves. */
const SEGMENTS_MIN_BYTES = 32 * 1024 * 1024;
/** Smaller RAR files cannot hold such a member of logs, so they start no helper. */
const HELPER_MIN_FILE_BYTES = 1024 * 1024;

/** Decode time of a RAR member: in the browser a stored member copies at about twice decode speed. */
const rarCost = (entry: RarManifestEntry) => (entry.stored ? entry.size / 2 : entry.size);

/**
 * Splits independent RAR members over the fewest decoders that reach the shortest finish
 * (largest first, each to the least loaded). A group lists nested archives first, so their
 * own decoders start early, then logs in archive order.
 */
function rarDecodeGroups(entries: RarManifestEntry[], wanted: number[], cap: number): number[][] {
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
  const [
    { compileRarCoreModule },
    { default: initRar, RarExtractor },
    { warmUpRar },
    { startRarHelper },
  ] = await Promise.all([
    import("../wasm/loadRarCore"),
    import("../wasm/pkg_rar/rar_core.js"),
    import("./rarWarmUp"),
    import("./rarSegments"),
    compileZipCoreModule().then((module) => init({ module_or_path: module })),
  ]);
  const module = await compileRarCoreModule();
  if (uploadArrived) return;
  warmHelper = startRarHelper(module);
  const rar = await initRar({ module_or_path: module });
  if (uploadArrived) return;
  await warmUpRar(
    RarExtractor,
    rar.memory,
    (bytes) => crc32(bytes, 0),
    () => uploadArrived,
  );
}

self.onmessage = async ({ data }) => {
  if (data.warmUp) {
    // An upload that needs a decoder which failed to load reports it.
    await warmUp().catch(() => {});
    return;
  }
  uploadArrived = true;
  const { file, decoderWorkers, stream = false, members, pass } = data;
  const t0 = performance.now();
  onlyIds = pass?.only && new Set(pass.only);
  checksums = pass?.checksums ? [] : undefined;
  try {
    const [header, wasm] = await Promise.all([
      file.slice(0, 512).arrayBuffer(),
      compileZipCoreModule().then((module) => init({ module_or_path: module })),
    ]);
    const suffix = archiveSuffix(new Uint8Array(header));
    if (suffix === ".7z" && file.size < 32) throw new Error("Truncated 7z archive header");
    const skipped: string[] = [];
    const onManifest = (entries: ManifestEntry[]) => {
      self.postMessage({
        type: "MANIFEST",
        payload: entries.map((entry) => entryInfo(entry.name, entry.size, !entry.directory)),
      });
    };
    let totalBytes: number | undefined;
    if (suffix === ".rar" || /\.rar$/i.test(file.name)) {
      const [{ compileRarCoreModule }, { default: initRar, RarExtractor }, rarSegments] =
        await Promise.all([
          import("../wasm/loadRarCore"),
          import("../wasm/pkg_rar/rar_core.js"),
          // Only this first decoder gets a helper, as it holds the largest member.
          !members && decoderWorkers > 1 && file.size >= HELPER_MIN_FILE_BYTES
            ? import("./rarSegments")
            : undefined,
        ]);
      const module = await compileRarCoreModule();
      const rar = await initRar({ module_or_path: module });
      let helper = rarSegments && (warmHelper ?? rarSegments.startRarHelper(module));
      if (!rarSegments) warmHelper?.worker.terminate();
      warmHelper = undefined;
      const reader = new FileReaderSync();
      const extractor = new RarExtractor(
        file.size,
        (offset: number, pointer: number, length: number) => {
          const bytes = reader.readAsArrayBuffer(file.slice(offset, offset + length));
          if (bytes.byteLength !== length) throw new Error("Truncated RAR input");
          new Uint8Array(rar.memory.buffer, pointer, length).set(new Uint8Array(bytes));
        },
      );
      try {
        // SAFETY: Rust serializes validated RAR entry names, sizes and file types.
        const entries = JSON.parse(extractor.manifest()) as RarManifestEntry[];
        totalBytes = 0;
        const extractable = (entry: ManifestEntry) =>
          entryInfo(entry.name, entry.size, !entry.directory).category !== "skip" && entry.size > 0;
        // Every decoder reports its share of the whole archive, so the shares add up.
        const progressTotal = entries.reduce(
          (sum, entry) => (extractable(entry) ? sum + entry.size : sum),
          0,
        );
        let progressDone = 0;
        let lastPercent = -1;
        let indices = members ?? entries.map((_, index) => index);
        if (!members) {
          onManifest(entries);
          let decoders = 1;
          if (!pass && !extractor.solid()) {
            // Members of a non-solid archive decode independently, so siblings take some.
            const wanted = indices.filter((index) => extractable(entries[index]!));
            for (const entry of entries) if (!extractable(entry)) skipped.push(entry.name);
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
          if (!extractable(entry) || (onlyIds && !onlyIds.has(index + 1))) {
            skipped.push(entry.name);
            extractor.skip(index);
            continue;
          }
          if (entry.size > 0x7fffffff)
            throw new Error(`RAR entry exceeds the browser size limit: ${entry.name}`);
          const sink = createEntrySink(stream, false);
          // Ids follow the manifest, so entries keep archive order across decoders.
          entrySeq = index;
          sink.begin(entry.name, entry.size, entry.crc32);
          const write = (pointer: number, length: number) => {
            sink.write(new Uint8Array(rar.memory.buffer, pointer, length));
            progressDone += length;
            const percent = Math.floor((progressDone * 100) / progressTotal);
            if (percent !== lastPercent) {
              lastPercent = percent;
              self.postMessage({
                type: "PROGRESS",
                payload: { stage: `Extracting ${entry.name}`, percent },
              });
            }
          };
          const range = helper ? extractor.split_range(index) : [];
          if (rarSegments && helper && range.length > 0 && entry.size >= SEGMENTS_MIN_BYTES) {
            await rarSegments.decodeRarSegments(file, extractor, helper, index, range, write);
          } else extractor.extract(index, write);
          totalBytes += entry.size;
          sink.end();
        }
      } finally {
        extractor.free();
        helper?.worker.terminate();
      }
    }
    if (suffix === ".7z") {
      const { extractSevenZip } = await import("./sevenZipExtractor");
      totalBytes = await extractSevenZip(
        file,
        sendEntry,
        (path) => skipped.push(path),
        (path) => entryInfo(path, 1).category === "skip",
        decoderWorkers,
        onManifest,
      );
    }
    if (suffix === ".xz" && decoderWorkers > 1) {
      const { extractXzTar } = await import("./xzExtractor");
      totalBytes = await extractXzTar(
        file,
        wasm.memory,
        sendEntry,
        (path) => skipped.push(path),
        decoderWorkers,
      );
    }
    if (totalBytes === undefined) {
      const reader = new FileReaderSync();
      const read = (offset: number, pointer: number, length: number) => {
        const bytes = reader.readAsArrayBuffer(file.slice(offset, offset + length));
        if (bytes.byteLength !== length) throw new Error("Truncated archive input");
        new Uint8Array(wasm.memory.buffer, pointer, length).set(new Uint8Array(bytes));
      };
      if (suffix === ".tar" || (suffix === null && /\.tar$/i.test(file.name))) {
        // SAFETY: Rust's TAR reader validates metadata, entry offsets and input bounds.
        const entries = JSON.parse(inspect_tar_blob(file.size, read)) as TarEntry[];
        onManifest(entries);
        totalBytes = 0;
        let next = 0;
        await Promise.all(
          Array.from({ length: Math.min(2, entries.length) }, async () => {
            while (next < entries.length) {
              const index = next++;
              const entry = entries[index]!;
              if (
                entryInfo(entry.name, entry.size, !entry.directory).category === "skip" ||
                entry.size === 0
              ) {
                skipped.push(entry.name);
                continue;
              }
              if (entry.size > 0x7fffffff)
                throw new Error(`Archive entry exceeds the browser size limit: ${entry.name}`);
              const buffer = await file
                .slice(entry.offset, entry.offset + entry.size)
                .arrayBuffer();
              totalBytes! += buffer.byteLength;
              // Numbered by position, since two reads may finish in either order.
              sendEntry(entry.name, new Uint8Array(buffer), null, true, index + 1);
            }
          }),
        );
      } else if (suffix === ".bz2" && decoderWorkers > 1 && file.size >= 1024 * 1024) {
        const { extractBzipTar } = await import("./bzipExtractor");
        totalBytes = await extractBzipTar(
          file,
          wasm.memory,
          sendEntry,
          (path) => skipped.push(path),
          decoderWorkers,
        );
      } else {
        const sink = createEntrySink(stream, true);
        totalBytes = extract_archive_stream(
          file.size,
          suffix?.slice(1) ?? (/\.rar$/i.test(file.name) ? "rar" : "tar"),
          read,
          (path: string, size: number) => sink.begin(path, size),
          (pointer: number, length: number) =>
            sink.write(new Uint8Array(wasm.memory.buffer, pointer, length)),
          () => sink.end(),
          (path: string) => skipped.push(path),
          (json: string) => {
            // SAFETY: Rust serializes validated archive entries using this exact structure.
            onManifest(JSON.parse(json) as ManifestEntry[]);
          },
        );
      }
    }
    self.postMessage({
      type: "RESULT",
      payload: {
        fileName: file.name,
        files: [],
        skipped,
        totalBytes,
        durationMs: Math.round(performance.now() - t0),
        checksums,
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    self.postMessage({
      type: "ERROR",
      payload: {
        message: message.includes("AES256_SHA256")
          ? "Password-protected archives are not supported"
          : message,
      },
    });
  }
};
