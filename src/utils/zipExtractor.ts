import type {
  ArchiveEntryInfo,
  ArchivePass,
  ArchiveStreamBegin,
  ArchiveWorkerResponse,
} from "../workers/archiveExtractWorker";
import { contentKey, createContentClaims, fileCrc32, type LogContent } from "./contentClaims";
import { archiveSuffix, isArchiveName, isMultiFormatArchive } from "./archiveFormats";
import { unreadMessage } from "./format";
import { whenIdle } from "./idle";
import { inflateParallel, splitsWell } from "./parallelInflate";
import { isDesktop } from "./platform";
import ZipWorkerCtor from "../workers/zipExtractWorker.ts?worker";
import type {
  ExtractedArchiveResult,
  ExtractedEntryResponse,
  ZipWorkerMessage,
  ZipWorkerResponse,
} from "../workers/zipExtractWorker";
import { analysisStore } from "../store/analysisStore";
import { mongoStore } from "../store/mongoStore";
import { nginxStore } from "../store/nginxStore";
import {
  closeNginxStream,
  finishNginxStreams,
  getNginxUploadGeneration,
  openNginxStream,
  parseNginxFiles,
  parseNginxBuffers,
  pushNginxChunk,
  startNginxStreams,
} from "../hooks/useNginxParserWorker";
import { appModeStore } from "../store/appModeStore";
import {
  closePm2Stream,
  finishPm2Streams,
  openPm2Stream,
  parseFiles,
  prewarmPm2Streams,
  pushPm2Chunk,
  startPm2Streams,
} from "../hooks/useParserWorker";
import {
  closeMongoSource,
  finishMongoStreams,
  openMongoSource,
  parseMongoFiles,
  pushMongoChunk,
  startMongoStreams,
} from "../hooks/useMongoParserWorker";

const {
  appendLoadedFiles: appendPm2Files,
  setLoadedFiles: setPm2Files,
  setProgress: setPm2Progress,
  setParsing: setPm2Parsing,
  setDateFilter,
  showToast: showPm2Toast,
} = analysisStore.getState();

const {
  appendLoadedFiles: appendMongoFiles,
  setLoadedFiles: setMongoFiles,
  setProgress: setMongoProgress,
  setParsing: setMongoParsing,
  showToast: showMongoToast,
} = mongoStore.getState();

const {
  setParsing: setNginxParsing,
  setProgress: setNginxProgress,
  showToast: showNginxToast,
} = nginxStore.getState();

const { setMode } = appModeStore.getState();
let uploadSequence = 0;

function notify(message: string): void {
  showPm2Toast(message);
  showMongoToast(message);
  showNginxToast(message);
}

export type ZipBench = {
  at: string;
  fileName: string;
  zipBytes: number;
  totalDecompressedBytes: number;
  totalFiles: number;
  pm2FilesCount: number;
  mongoFilesCount: number;
  nginxFilesCount: number;
  skippedFilesCount: number;
  extractWallMs: number;
  uploadToReadyMs?: number;
};

declare global {
  interface Window {
    __ZIP_BENCH__?: ZipBench;
  }
}

const POOL_CAP = Math.min(
  navigator.hardwareConcurrency ? Math.max(2, navigator.hardwareConcurrency) : 2,
  8,
);
const workerPool: Worker[] = [];
const MAX_ARCHIVE_DEPTH = 8;

function getWorker(index: number): Worker {
  while (workerPool.length <= index) {
    workerPool.push(new ZipWorkerCtor());
  }
  return workerPool[index]!;
}

// Prewarm extraction workers eagerly at module load (capped to 2 to minimize idle RSS)
for (let i = 0; i < Math.min(POOL_CAP, 2); i++) {
  getWorker(i);
}

/** A decoder that already compiled and ran its code, for the next RAR, 7z or TAR. */
let warmArchiveWorker: Worker | undefined;

async function warmUpArchiveWorker(): Promise<void> {
  const { default: ArchiveWorker } = await import("../workers/archiveExtractWorker.ts?worker");
  if (warmArchiveWorker) return;
  warmArchiveWorker = new ArchiveWorker();
  warmArchiveWorker.postMessage({ warmUp: true });
}
if (!isDesktop()) whenIdle(() => void warmUpArchiveWorker());

export function isArchiveFile(file: File): boolean {
  return (
    isArchiveName(file.name) ||
    file.type === "application/zip" ||
    file.type === "application/x-zip-compressed" ||
    file.type === "application/gzip" ||
    file.type === "application/x-gzip" ||
    file.type === "application/vnd.rar" ||
    file.type === "application/x-rar-compressed" ||
    file.type === "application/x-7z-compressed" ||
    file.type === "application/x-tar"
  );
}

interface ZipCentralEntry {
  name: string;
  cleanName: string;
  localHeaderOffset: number;
  nameLen: number;
  extraLen: number;
  /** CRC-32 of the uncompressed bytes, as stored in the central directory. */
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  isDeflated: boolean;
  /** False for an encrypted entry or a compression method other than Deflate. */
  isReadable: boolean;
  isDir: boolean;
  category: "pm2" | "mongo" | "nginx" | "unknown" | "skip" | "archive";
}

function stripPath(name: string): string {
  const norm = name.replace(/\\/g, "/");
  return norm.split("/").pop() || norm;
}

function stripPathAndGz(name: string): string {
  return stripPath(name).replace(/\.gz$/i, "");
}

export function filterValidFiles(
  fileList: FileList | File[] | null | undefined,
  allowUnknownFiles = true,
): File[] {
  if (!fileList || fileList.length === 0) return [];
  return Array.from(fileList).filter(
    (f) =>
      isArchiveFile(f) ||
      /\.(?:log(?:\.\d+)?|txt|json|out|err|\d+)$/i.test(f.name) ||
      (allowUnknownFiles && (f.type === "text/plain" || f.type === "")),
  );
}

export function classifyByName(name: string): "pm2" | "mongo" | "nginx" | "unknown" | "skip" {
  const lower = name.toLowerCase().replace(/\\/g, "/");
  const fileName = lower.split("/").pop() || lower;

  if (fileName.startsWith(".") || fileName.startsWith("__macosx") || fileName.includes("error")) {
    return "skip";
  }
  if (/(?:^|[._-])(?:nginx|access)(?:[._-]|\d|$)/i.test(fileName)) {
    return "nginx";
  }
  if (/(?:^|[._-])mongo(?:[._-]|\d|$)|mongod/i.test(fileName)) {
    return "mongo";
  }
  if (/(?:^|[._-])(?:api[._-]out|pm2)|out\.log/i.test(fileName) || /^api[.-]/.test(fileName)) {
    return "pm2";
  }
  return "unknown";
}

function classifyPrefix(bytes: Uint8Array): "pm2" | "mongo" | "nginx" | "unknown" {
  const text = new TextDecoder().decode(bytes);
  if (/\[\d{2}\/[A-Za-z]{3}\/\d{4}:\d{2}:\d{2}:\d{2} [+-]\d{4}\] "/.test(text)) return "nginx";
  if (/"(?:\$date|msg|ctx)"|\[initandlisten\]|\[conn/.test(text)) return "mongo";
  if (/\b(?:GET|POST|PUT|HEAD|DELETE|OPTIONS|PATCH)\s+|\[cron\]|\[PM2\]/.test(text)) return "pm2";
  return "unknown";
}

/** A ZIP64 value; sizes past 2^53 do not occur. */
function readUint64(view: DataView, offset: number): number {
  return Number(view.getBigUint64(offset, true));
}

/** Where the entry's ZIP64 extra field starts in the central directory, if it has one. */
function findZip64Extra(view: DataView, start: number, end: number): number | undefined {
  for (let at = start; at + 4 <= end; at += 4 + view.getUint16(at + 2, true)) {
    if (view.getUint16(at, true) === 1) return at + 4;
  }
  return undefined;
}

async function parseZipCentralDirectoryFromFile(
  file: Blob | ArrayBuffer,
): Promise<ZipCentralEntry[] | null> {
  const read = (start: number, end: number): Promise<ArrayBuffer> =>
    file instanceof ArrayBuffer
      ? Promise.resolve(file.slice(start, end))
      : file.slice(start, end).arrayBuffer();
  const fileSize = file instanceof ArrayBuffer ? file.byteLength : file.size;
  if (fileSize < 22) return null;

  const tailSize = Math.min(fileSize, 65557);
  const tailBuffer = await read(fileSize - tailSize, fileSize);
  const tailBytes = new Uint8Array(tailBuffer);

  let eocdOffsetInTail = -1;
  for (let i = tailSize - 22; i >= 0; i--) {
    if (
      tailBytes[i] === 0x50 &&
      tailBytes[i + 1] === 0x4b &&
      tailBytes[i + 2] === 0x05 &&
      tailBytes[i + 3] === 0x06
    ) {
      eocdOffsetInTail = i;
      break;
    }
  }

  if (eocdOffsetInTail < 0) return null;

  const tailView = new DataView(tailBuffer);
  let numEntries = tailView.getUint16(eocdOffsetInTail + 10, true);
  let cdSize = tailView.getUint32(eocdOffsetInTail + 12, true);
  let cdOffset = tailView.getUint32(eocdOffsetInTail + 16, true);

  // An archive past the limits of these fields has a ZIP64 record with the real values.
  const locator = eocdOffsetInTail - 20;
  if (locator >= 0 && tailView.getUint32(locator, true) === 0x07064b50) {
    const recordOffset = readUint64(tailView, locator + 8);
    const record = new DataView(await read(recordOffset, recordOffset + 56));
    if (record.byteLength === 56 && record.getUint32(0, true) === 0x06064b50) {
      numEntries = readUint64(record, 32);
      cdSize = readUint64(record, 40);
      cdOffset = readUint64(record, 48);
    }
  }

  if (cdOffset + cdSize > fileSize) return null;

  let cdBuffer: ArrayBuffer;
  let cdOffsetInBuffer = 0;
  const tailStartOffset = fileSize - tailSize;

  if (cdOffset >= tailStartOffset) {
    cdBuffer = tailBuffer;
    cdOffsetInBuffer = cdOffset - tailStartOffset;
  } else {
    cdBuffer = await read(cdOffset, cdOffset + cdSize);
    cdOffsetInBuffer = 0;
  }

  const cdView = new DataView(cdBuffer);
  const cdBytes = new Uint8Array(cdBuffer);
  const entries: ZipCentralEntry[] = [];
  const textDecoder = new TextDecoder("utf-8");
  let offset = cdOffsetInBuffer;

  for (let i = 0; i < numEntries && offset + 46 <= cdBuffer.byteLength; i++) {
    const sig = cdView.getUint32(offset, true);
    if (sig !== 0x02014b50) break;

    const encrypted = (cdView.getUint16(offset + 8, true) & 1) !== 0;
    const method = cdView.getUint16(offset + 10, true);
    const crc32 = cdView.getUint32(offset + 16, true);
    let compSize = cdView.getUint32(offset + 20, true);
    let uncompSize = cdView.getUint32(offset + 24, true);
    const nameLen = cdView.getUint16(offset + 28, true);
    const extraLen = cdView.getUint16(offset + 30, true);
    const commentLen = cdView.getUint16(offset + 32, true);
    let localHeaderOffset = cdView.getUint32(offset + 42, true);

    // The ZIP64 field holds only the values that do not fit above, in this order.
    const extraStart = offset + 46 + nameLen;
    let zip64 = findZip64Extra(cdView, extraStart, extraStart + extraLen);
    if (zip64 !== undefined) {
      if (uncompSize === 0xffffffff) {
        uncompSize = readUint64(cdView, zip64);
        zip64 += 8;
      }
      if (compSize === 0xffffffff) {
        compSize = readUint64(cdView, zip64);
        zip64 += 8;
      }
      if (localHeaderOffset === 0xffffffff) localHeaderOffset = readUint64(cdView, zip64);
    }

    const nameBytes = cdBytes.subarray(offset + 46, offset + 46 + nameLen);
    const name = textDecoder.decode(nameBytes);
    const isDir = name.endsWith("/") || uncompSize === 0;

    entries.push({
      name,
      cleanName: stripPathAndGz(name),
      localHeaderOffset,
      nameLen,
      extraLen,
      crc32,
      compressedSize: compSize,
      uncompressedSize: uncompSize,
      isDeflated: method === 8,
      isReadable: !encrypted && (method === 0 || method === 8),
      isDir,
      category:
        isMultiFormatArchive(name) || /\.zip$/i.test(name) ? "archive" : classifyByName(name),
    });

    offset += 46 + nameLen + extraLen + commentLen;
  }

  return entries;
}

function singleTarget(counts: {
  pm2: number;
  mongo: number;
  nginx: number;
}): "pm2" | "mongo" | "nginx" | undefined {
  const modes = (["pm2", "mongo", "nginx"] as const).filter((mode) => counts[mode] > 0);
  return modes.length === 1 ? modes[0] : undefined;
}

/** Receives log entries streamed while they decode, in archive order. */
type ArchiveStreamHandlers = {
  begin: (entry: ArchiveStreamBegin) => void;
  chunk: (id: number, offset: number, buffer: ArrayBuffer) => void;
  end: (id: number, size: number) => void;
};

async function extractMultiFormat(
  file: File,
  onProgress?: (p: { stage: string; percent: number }) => void,
  onManifest?: (entries: ArchiveEntryInfo[]) => void,
  onEntry?: (file: ExtractedEntryResponse) => void,
  decoderWorkers = Math.max(POOL_CAP, Math.min(navigator.hardwareConcurrency || 4, 8)),
  stream?: ArchiveStreamHandlers,
  pass?: ArchivePass,
): Promise<ExtractedArchiveResult & { files: ExtractedEntryResponse[] }> {
  const { default: ArchiveWorker } = await import("../workers/archiveExtractWorker.ts?worker");
  return new Promise((resolve, reject) => {
    const files: ExtractedEntryResponse[] = [];
    const workers: Worker[] = [];
    const percents: number[] = [];
    let running = 0;
    let siblingBytes = 0;
    let result: ExtractedArchiveResult | undefined;
    const fail = (message: string) => {
      for (const worker of workers) worker.terminate();
      reject(new Error(message));
    };
    // A non-solid RAR splits its members over sibling decoders (SPLIT); the first one
    // reports the manifest and skipped entries, and every one streams its own entries.
    const start = (members?: number[]) => {
      const worker = warmArchiveWorker ?? new ArchiveWorker();
      warmArchiveWorker = undefined;
      const slot = workers.push(worker) - 1;
      running++;
      worker.onmessage = ({ data }: MessageEvent<ArchiveWorkerResponse>) => {
        if (data.type === "ENTRY_RESULT") {
          if (onEntry) onEntry(data.payload);
          else files.push(data.payload);
        } else if (data.type === "STREAM_BEGIN") stream?.begin(data.payload);
        else if (data.type === "STREAM_CHUNK")
          stream?.chunk(data.payload.id, data.payload.offset, data.payload.buffer);
        else if (data.type === "STREAM_END") stream?.end(data.payload.id, data.payload.size);
        else if (data.type === "MANIFEST") onManifest?.(data.payload);
        else if (data.type === "SPLIT") for (const group of data.payload) start(group);
        else if (data.type === "PROGRESS") {
          percents[slot] = data.payload.percent;
          onProgress?.({
            stage: data.payload.stage,
            percent: percents.reduce((sum, percent) => sum + percent, 0),
          });
        } else if (data.type === "RESULT") {
          worker.terminate();
          if (members) siblingBytes += data.payload.totalBytes;
          else result = data.payload;
          if (--running === 0 && result)
            resolve({ ...result, totalBytes: result.totalBytes + siblingBytes, files });
        } else if (data.type === "ERROR") fail(data.payload.message);
      };
      worker.onerror = (error) => fail(error.message || "Archive worker error");
      worker.postMessage({ file, decoderWorkers, stream: stream !== undefined, members, pass });
    };
    start();
  });
}

function createTextFile(
  content: BlobPart[],
  name: string,
  lastModified?: number | undefined,
): File {
  const options: FilePropertyBag = { type: "text/plain" };
  if (lastModified !== undefined) {
    options.lastModified = lastModified;
  }
  return new File(content, name, options);
}

interface ExtractedBatchItem {
  name: string;
  category: "pm2" | "mongo" | "nginx" | "archive" | "skip" | "unknown";
  buffer: ArrayBuffer;
  size: number;
  archiveIndex: number;
  entryIndex: number;
  depth?: number;
  lastModified?: number | undefined;
}

interface BatchExtractTask {
  id: number;
  kind: "zip_entry" | "gz_file" | "gz_buffer" | "archive_file";
  depth?: number;
  file?: File | undefined;
  buffer?: ArrayBuffer | undefined;
  entry?: ZipCentralEntry | undefined;
  name: string;
  cleanName: string;
  category: "pm2" | "mongo" | "nginx" | "archive" | "skip" | "unknown";
  compressedSize: number;
  uncompressedSize: number;
  isDeflated?: boolean | undefined;
  archiveIndex: number;
  entryIndex: number;
  lastModified?: number | undefined;
  /** The payload's identity, when the archive or GZIP file tells it before decoding. */
  content?: LogContent | undefined;
}

/** Content key (CRC-32 and size) and size (mod 2^32) of a GZIP payload. */
type GzipTrailer = { key: string; size: number };

/** Reads a GZIP payload's identity from its 8-byte trailer. */
function gzipTrailer(trailer: ArrayBuffer): GzipTrailer {
  const view = new DataView(trailer);
  const size = view.getUint32(4, true);
  return { key: contentKey(view.getUint32(0, true), size), size };
}

/**
 * Whether another member follows the first in a GZIP file, so its trailer describes only
 * the last one. Compressed data matches all the checked header fields by chance about
 * once in 200 GB.
 */
function hasLaterGzipMember(bytes: Uint8Array): boolean {
  for (let at = bytes.indexOf(0x1f, 1); at !== -1; at = bytes.indexOf(0x1f, at + 1)) {
    if (bytes[at + 1] !== 0x8b || bytes[at + 2] !== 8 || bytes[at + 3]! >= 0x20) continue;
    const os = bytes[at + 9]!;
    if ([0, 2, 4].includes(bytes[at + 8]!) && (os <= 13 || os === 255)) return true;
  }
  return false;
}

const fileContent = (file: File): LogContent => ({
  sizes: [file.size],
  findKey: async () => contentKey(await fileCrc32(file), file.size),
});

/**
 * A GZIP file stands for its payload. One with several members has no single trailer for
 * the payload, so it is identified by its own bytes, like the ZIP entry that holds a copy
 * of it. Telling them apart reads the whole file, so that waits for a matching size.
 */
const gzipFileContent = (file: File, trailer: GzipTrailer): LogContent => ({
  sizes: [trailer.size, file.size],
  findKey: async () =>
    hasLaterGzipMember(new Uint8Array(await file.arrayBuffer()))
      ? contentKey(await fileCrc32(file), file.size)
      : trailer.key,
});

const zipEntryContent = (entry: ZipCentralEntry): LogContent => ({
  sizes: [entry.uncompressedSize],
  key: contentKey(entry.crc32, entry.uncompressedSize),
});

/** Lines of PM2 streams whose length is only a hint end at the stream's last byte. */
const UNBOUNDED = Number.MAX_SAFE_INTEGER;
/** Whole PM2 buffers above this are split into ranges parsed on different shards. */
const PM2_RANGE_BYTES = 64 * 1024 * 1024;
const PM2_LINE_EXTEND = 256 * 1024;
/** Decoded PM2 logs at least this large are parsed across every shard while decoding. */
const PM2_SPREAD_BYTES = 32 * 1024 * 1024;

/** Reads a decoder's compressed input in pieces, a few ahead, the first one small. */
const FEED_HEAD_BYTES = 1024 * 1024;
const FEED_PIECE_BYTES = 4 * 1024 * 1024;
const FEED_AHEAD = 4;

/**
 * Port that delivers `blob` to a decoder as transferred ArrayBuffers, then null. The
 * main thread pays for materializing the reads, so the decoder only inflates; and the
 * decoder starts on the first megabyte instead of waiting for the whole entry.
 */
function feedDecoder(blob: Blob): MessagePort {
  const { port1, port2 } = new MessageChannel();
  const reads: Promise<ArrayBuffer>[] = [];
  let from = 0;
  const readMore = () => {
    while (reads.length < FEED_AHEAD && from < blob.size) {
      const to = Math.min(blob.size, from + (from === 0 ? FEED_HEAD_BYTES : FEED_PIECE_BYTES));
      reads.push(blob.slice(from, to).arrayBuffer());
      from = to;
    }
  };
  readMore();
  void (async () => {
    while (reads.length > 0) {
      const piece = await reads.shift()!;
      readMore();
      port1.postMessage(piece, [piece]);
    }
  })()
    // An unreadable source ends early; the decoder reports the entry as truncated.
    .catch(() => {})
    .finally(() => port1.postMessage(null));
  return port2;
}

type LogCategory = "pm2" | "mongo" | "nginx";

type UploadProbe = {
  file: File;
  category: ReturnType<typeof classifyByName>;
  archive: boolean;
  /** Log categories this upload may contribute; every category when undefined. */
  allowed?: LogCategory[] | undefined;
};

async function probeUpload(file: File, allowed?: LogCategory[]): Promise<UploadProbe> {
  const prefix = new Uint8Array(await file.slice(0, 4096).arrayBuffer());
  const suffix = archiveSuffix(prefix);
  const named = classifyByName(file.name);
  const sniffed = classifyPrefix(prefix);
  // A log already shown in one view keeps that view.
  const category =
    allowed?.length === 1
      ? allowed[0]!
      : named === "skip"
        ? "skip"
        : sniffed === "nginx"
          ? "nginx"
          : named !== "unknown"
            ? named
            : sniffed;
  let input = file;
  if (suffix && !file.name.toLowerCase().endsWith(suffix)) {
    const extension = suffix === ".bz2" || suffix === ".xz" ? ".tar" + suffix : suffix;
    input = new File([file], file.name + extension, { lastModified: file.lastModified });
  }
  return { file: input, category, archive: suffix !== null || isArchiveFile(file), allowed };
}

type ViewSources = { pm2: File[]; mongo: File[] };

/**
 * Uploads behind the PM2 and MongoDB views. Replace imports keep only size placeholders
 * for decoded logs (their bytes went straight to the parsers), so an append decodes
 * these uploads again together with the new files.
 */
const viewSources: ViewSources = { pm2: [], mongo: [] };

/** Placeholder files override `size` and hold no bytes. */
const isPlaceholder = (file: File) => Object.hasOwn(file, "size");

export async function handleLogFilesUpload(
  files: File[],
  uploadMode: "replace" | "append" = "replace",
): Promise<void> {
  const loaded = () => ({
    pm2: analysisStore.getState().loadedFiles,
    mongo: mongoStore.getState().loadedFiles,
  });
  const before = loaded();
  const probes = await Promise.all(files.map((file) => probeUpload(file)));
  // Earlier logs each view needs re-imported, or null when appending works as is.
  let earlier: Map<File, LogCategory[]> | null = null;
  if (uploadMode === "append") {
    const plan = new Map<File, LogCategory[]>();
    let reload = false;
    for (const category of ["pm2", "mongo"] as const) {
      const adds = probes.some(
        (probe) => probe.archive || probe.category === category || probe.category === "unknown",
      );
      if (!adds) continue;
      const placeholders = before[category].some(isPlaceholder);
      reload ||= placeholders;
      for (const file of placeholders ? viewSources[category] : before[category]) {
        plan.set(file, [...(plan.get(file) ?? []), category]);
      }
    }
    for (const file of files) plan.delete(file);
    if (reload) earlier = plan;
  }

  if (earlier) {
    // One streamed replace import of the earlier uploads plus the new files. Earlier
    // uploads only feed the views they fed before; Nginx still appends natively.
    const earlierProbes = await Promise.all(
      [...earlier].map(([file, categories]) => probeUpload(file, categories)),
    );
    await importLogFiles([...earlierProbes, ...probes], "replace", "append");
  } else {
    await importLogFiles(probes, uploadMode, uploadMode);
  }

  const after = loaded();
  for (const category of ["pm2", "mongo"] as const) {
    if (after[category] === before[category]) continue;
    const kept = earlier
      ? [...earlier].filter(([, categories]) => categories.includes(category)).map(([f]) => f)
      : uploadMode === "append"
        ? viewSources[category]
        : [];
    viewSources[category] = [...kept, ...files];
  }
}

async function importLogFiles(
  probes: UploadProbe[],
  uploadMode: "replace" | "append",
  nginxMode: "replace" | "append",
): Promise<void> {
  const token = ++uploadSequence;
  const generation = getNginxUploadGeneration();
  const nginxActive = () => token === uploadSequence && generation === getNginxUploadGeneration();
  const archives = probes.filter((probe) => probe.archive).map((probe) => probe.file);
  const archiveAllowed = probes.filter((probe) => probe.archive).map((probe) => probe.allowed);
  const rawAllowed = probes.filter((probe) => !probe.archive).map((probe) => probe.allowed);
  /** Whether a `category` log from archive `archiveIndex` (raw file `rawIndex` when -1) is imported. */
  const admits = (archiveIndex: number, rawIndex: number, category: string) => {
    const allowed = archiveIndex < 0 ? rawAllowed[rawIndex] : archiveAllowed[archiveIndex];
    return !allowed || allowed.some((c) => c === (category === "unknown" ? "pm2" : category));
  };
  const importStartedAt = performance.now();

  const rawFiles = probes.filter((probe) => !probe.archive).map((probe) => probe.file);
  const categories = new Map(probes.map((probe) => [probe.file, probe.category]));
  const activeMode = appModeStore.getState().mode;

  // Logs with the same bytes are imported once: the first in upload order, or the one
  // that is already loaded.
  const claims = createContentClaims();
  if (uploadMode === "append") {
    const loaded = [...analysisStore.getState().loadedFiles, ...mongoStore.getState().loadedFiles];
    for (const file of loaded) if (!isPlaceholder(file)) claims.add(fileContent(file));
  }
  /** The view each raw file goes to, or null when it is not imported. */
  const rawTargets = rawFiles.map((file, rawIndex): LogCategory | null => {
    const category = categories.get(file) ?? "unknown";
    if (category === "skip") return null;
    const target = category === "unknown" ? activeMode : category;
    return admits(-1, rawIndex, target) ? target : null;
  });
  const rawIsNew = rawFiles.map(
    (file, rawIndex) => rawTargets[rawIndex] !== null && claims.claim(fileContent(file)),
  );

  const replacePm2Files = (files: File[]) => {
    // A day chosen in the previous log would empty this one.
    if (nginxMode === "replace") setDateFilter("all");
    return setPm2Files(files);
  };

  if (archives.length === 0) {
    // Files of the same size are read before parsing starts, so show that it is busy.
    if (rawTargets.includes("pm2")) setPm2Parsing(true);
    if (rawTargets.includes("mongo")) setMongoParsing(true);
    const isNew = await Promise.all(rawIsNew);
    const takeFiles = (target: LogCategory) =>
      rawFiles.filter((_, rawIndex) => isNew[rawIndex] && rawTargets[rawIndex] === target);
    const pm2Files = takeFiles("pm2");
    const mongoFiles = takeFiles("mongo");
    const nginxFiles = takeFiles("nginx");
    if (pm2Files.length === 0) setPm2Parsing(false);
    if (mongoFiles.length === 0) setMongoParsing(false);
    const copies = isNew.filter((first, i) => !first && rawTargets[i] !== null).length;
    if (copies > 0) {
      notify(
        isNew.includes(true)
          ? `Skipped ${copies} duplicate file${copies > 1 ? "s" : ""} (identical content)`
          : "All selected files are already loaded (identical content)",
      );
    }

    if (pm2Files.length > 0) {
      const result = uploadMode === "append" ? appendPm2Files(pm2Files) : replacePm2Files(pm2Files);
      if (result.length > 0) void parseFiles(result);
    }
    if (mongoFiles.length > 0) {
      const result =
        uploadMode === "append" ? appendMongoFiles(mongoFiles) : setMongoFiles(mongoFiles);
      if (result.length > 0) void parseMongoFiles(result);
      // Like archive imports, show the Mongo view when no API logs came with it.
      if (!pm2Files.length) setMode("mongo");
    }
    if (nginxFiles.length > 0 && nginxActive()) {
      if (!pm2Files.length && !mongoFiles.length) setMode("nginx");
      await parseNginxFiles(nginxFiles, nginxMode).catch(() => {});
    }
    return;
  }

  setPm2Parsing(true);
  setMongoParsing(true);
  if (nginxActive()) setNginxParsing(true);
  setPm2Progress({ stage: "reading", processed: 0, total: 100, percent: 0 });
  setMongoProgress({ stage: "reading", processed: 0, total: 100, percent: 0 });
  if (nginxActive()) setNginxProgress({ stage: "reading", processed: 0, total: 100, percent: 0 });

  let nextTaskId = 0;
  const initialTasks: BatchExtractTask[] = [];
  const skipped: string[] = [];
  /** Archives and entries that could not be read, or only in part. */
  const unread: string[] = [];

  // Parse central directories across all archives in parallel (< 3ms total)
  await Promise.all(
    archives.map(async (archiveFile, archiveIndex) => {
      if (
        isMultiFormatArchive(archiveFile.name) ||
        (!/\.(?:zip|gz)$/i.test(archiveFile.name) && isArchiveFile(archiveFile))
      ) {
        initialTasks.push({
          id: ++nextTaskId,
          kind: "archive_file",
          file: archiveFile,
          name: archiveFile.name,
          cleanName: archiveFile.name,
          category: "archive",
          compressedSize: archiveFile.size,
          uncompressedSize: 0,
          archiveIndex,
          entryIndex: 0,
          lastModified: archiveFile.lastModified,
        });
        return;
      }
      if (/\.gz$/i.test(archiveFile.name)) {
        const clean = stripPathAndGz(archiveFile.name);
        const cat = classifyByName(clean);
        const trailer =
          archiveFile.size >= 18
            ? gzipTrailer(await archiveFile.slice(archiveFile.size - 8).arrayBuffer())
            : undefined;
        initialTasks.push({
          id: ++nextTaskId,
          kind: "gz_file",
          file: archiveFile,
          name: archiveFile.name,
          cleanName: clean,
          category: cat,
          compressedSize: archiveFile.size,
          uncompressedSize: trailer?.size ?? 0,
          archiveIndex,
          entryIndex: 0,
          lastModified: archiveFile.lastModified,
          content: trailer && gzipFileContent(archiveFile, trailer),
        });
        return;
      }

      try {
        const entries = await parseZipCentralDirectoryFromFile(archiveFile);
        if (!entries) {
          unread.push(archiveFile.name);
          return;
        }
        for (let entryIndex = 0; entryIndex < entries.length; entryIndex++) {
          const entry = entries[entryIndex]!;
          if (
            entry.isDir ||
            entry.uncompressedSize === 0 ||
            entry.category === "skip" ||
            entry.name.startsWith("__MACOSX") ||
            entry.name.endsWith(".DS_Store")
          ) {
            skipped.push(entry.name);
          } else if (!entry.isReadable) {
            unread.push(entry.cleanName);
          } else {
            initialTasks.push({
              id: ++nextTaskId,
              kind: "zip_entry",
              file: archiveFile,
              entry,
              name: entry.name,
              cleanName: entry.cleanName,
              category: entry.category,
              compressedSize: entry.compressedSize,
              uncompressedSize: entry.uncompressedSize,
              isDeflated: entry.isDeflated,
              archiveIndex,
              entryIndex,
              lastModified: archiveFile.lastModified,
              content: zipEntryContent(entry),
            });
          }
        }
      } catch {
        unread.push(archiveFile.name);
      }
    }),
  );

  // Skip copies (the same log in two archives, or a .gz next to the archive holding its
  // unpacked copy) before extracting them.
  const admittedTasks = initialTasks
    .toSorted((a, b) => a.archiveIndex - b.archiveIndex || a.entryIndex - b.entryIndex)
    .filter((task) => {
      // Entries named as a category this upload does not feed are not decoded at all.
      const named =
        task.category === "pm2" || task.category === "mongo" || task.category === "nginx";
      return !named || admits(task.archiveIndex, 0, task.category);
    });
  const taskIsNew = await Promise.all(
    admittedTasks.map((task) => !task.content || claims.claim(task.content)),
  );
  initialTasks.splice(0, initialTasks.length, ...admittedTasks.filter((_, i) => taskIsNew[i]));

  // Show the target analyzer right away when every entry is named for one of them.
  const target =
    rawFiles.length === 0 && initialTasks.length > 0
      ? singleTarget({
          pm2: initialTasks.filter((task) => task.category === "pm2").length,
          mongo: initialTasks.filter((task) => task.category === "mongo").length,
          nginx: initialTasks.filter((task) => task.category === "nginx").length,
        })
      : undefined;
  const named = initialTasks.every(
    (task) => task.category === "pm2" || task.category === "mongo" || task.category === "nginx",
  );
  if (target && named && (target !== "nginx" || nginxActive())) {
    if (target !== "pm2") setPm2Parsing(false);
    if (target !== "mongo") setMongoParsing(false);
    if (target !== "nginx" && nginxActive()) setNginxParsing(false);
    setMode(target);
  }

  // Replace mode streams PM2 and Mongo logs into their parsers as they are decoded,
  // instead of holding every decoded log until the last archive entry finishes.
  const streaming = uploadMode === "replace";
  if (streaming) prewarmPm2Streams();
  type AcceptedLog = {
    name: string;
    size: number;
    order: number[];
    lastModified?: number | undefined;
  };
  const pm2Accepted: AcceptedLog[] = [];
  const mongoAccepted: AcceptedLog[] = [];
  let nextStreamId = 0;

  /** Registers a PM2 log whose content was claimed. */
  const acceptPm2 = (log: AcceptedLog): number => {
    if (pm2Accepted.length === 0) startPm2Streams();
    pm2Accepted.push(log);
    return ++nextStreamId;
  };
  const acceptMongo = (log: AcceptedLog): number => {
    if (mongoAccepted.length === 0) startMongoStreams();
    mongoAccepted.push(log);
    return ++nextStreamId;
  };
  const streamPm2Buffer = (log: AcceptedLog, buffer: ArrayBuffer) => {
    const id = acceptPm2(log);
    const size = buffer.byteLength;
    const parts = Math.min(4, Math.ceil(size / PM2_RANGE_BYTES)) || 1;
    if (parts === 1) {
      openPm2Stream(id, log.order, 0, size, size);
      pushPm2Chunk(id, 0, buffer);
      closePm2Stream(id);
      return;
    }
    const span = Math.ceil(size / parts);
    for (let part = 0; part < parts; part++) {
      const start = part * span;
      const end = Math.min(size, start + span);
      const readStart = start > 0 ? start - 1 : 0;
      const readEnd = Math.min(size, end + PM2_LINE_EXTEND);
      const streamId = part === 0 ? id : ++nextStreamId;
      openPm2Stream(streamId, [...log.order, start], start, end, size);
      pushPm2Chunk(streamId, readStart, buffer.slice(readStart, readEnd));
      closePm2Stream(streamId);
    }
  };
  const streamMongoBuffer = (log: AcceptedLog, buffer: ArrayBuffer) => {
    const id = acceptMongo(log);
    const size = buffer.byteLength;
    openMongoSource(id, log.order, size, true);
    pushMongoChunk(id, 0, buffer);
    closeMongoSource(id, size);
  };
  // Streamed Nginx logs: chunks go to the parser while they decode. Every Nginx log of
  // the import joins one session, published once no task can add another.
  let nginxStreamed = 0;
  let openNginxStreams = 0;
  let nginxSessionStarted = false;
  const beginNginx = (log: AcceptedLog): number | undefined => {
    if (!nginxActive()) return undefined;
    if (!nginxSessionStarted) {
      nginxSessionStarted = true;
      startNginxStreams(nginxMode);
    }
    const id = ++nextStreamId;
    openNginxStream(id, log);
    openNginxStreams++;
    nginxStreamed++;
    return id;
  };
  const endNginx = (id: number) => {
    closeNginxStream(id);
    openNginxStreams--;
    checkEagerNginx();
  };
  const streamNginxBuffer = (log: AcceptedLog, buffer: ArrayBuffer) => {
    const id = beginNginx(log);
    if (id === undefined) return;
    pushNginxChunk(id, buffer);
    endNginx(id);
  };

  const rawPm2Items: ExtractedBatchItem[] = [];
  const rawMongoItems: ExtractedBatchItem[] = [];
  const rawNginxItems: ExtractedBatchItem[] = [];
  await Promise.all(
    rawFiles.map(async (rawFile, rawIndex) => {
      const targetCat = rawTargets[rawIndex];
      if (!targetCat || !(await rawIsNew[rawIndex])) return;
      const buffer = await rawFile.arrayBuffer();
      const item: ExtractedBatchItem = {
        name: rawFile.name,
        category: targetCat,
        buffer,
        size: rawFile.size,
        archiveIndex: -1,
        entryIndex: rawIndex,
        lastModified: rawFile.lastModified,
      };
      const log = {
        name: item.name,
        size: item.size,
        order: [-1, rawIndex],
        lastModified: item.lastModified,
      };
      if (targetCat === "nginx") rawNginxItems.push(item);
      else if (streaming && targetCat === "mongo") streamMongoBuffer(log, buffer);
      else if (streaming) streamPm2Buffer(log, buffer);
      else if (targetCat === "mongo") rawMongoItems.push(item);
      else rawPm2Items.push(item);
    }),
  );

  // Sort tasks descending by compressed size (Longest Processing Time first)
  initialTasks.sort((a, b) => b.compressedSize - a.compressedSize);

  const concurrency = Math.min(POOL_CAP, Math.max(1, initialTasks.length));
  for (let i = 0; i < concurrency; i++) {
    getWorker(i);
  }
  // Archives hand back nested entries while they decode; keep the prewarmed decoders for those.
  const keptWorkers = initialTasks.some(
    (task) =>
      task.kind === "archive_file" || splitsWell(task.compressedSize, task.uncompressedSize),
  )
    ? Math.max(concurrency, 2)
    : concurrency;
  while (workerPool.length > keptWorkers) {
    workerPool.pop()?.terminate();
  }

  const queue: BatchExtractTask[] = [...initialTasks];
  /** Starts queued tasks on idle decoders; set once the queue is being drained. */
  let pump = () => {};
  /** Keeps the queue largest-first (LPT) as nested archives add their entries. */
  const enqueue = (task: BatchExtractTask) => {
    const index = queue.findIndex((queued) => queued.compressedSize < task.compressedSize);
    if (index < 0) queue.push(task);
    else queue.splice(index, 0, task);
    totalDispatched++;
    pump();
  };
  let totalDispatched = queue.length;
  let completedCount = 0;
  let decodedBytes = 0;
  const runningTasks = new Map<number, BatchExtractTask>();

  const pm2Results: ExtractedBatchItem[] = [...rawPm2Items];
  const mongoResults: ExtractedBatchItem[] = [...rawMongoItems];
  const nginxResults: ExtractedBatchItem[] = streaming ? [] : [...rawNginxItems];
  let nginxDispatched = false;
  const nginxTasks: Promise<void>[] = [];

  const checkEagerNginx = () => {
    if (nginxDispatched || !nginxActive()) return;
    if (!nginxResults.length && (!nginxSessionStarted || openNginxStreams > 0)) return;
    const pendingNginx = (task: BatchExtractTask) =>
      task.category === "nginx" || task.category === "unknown" || task.category === "archive";
    if (queue.some(pendingNginx) || Array.from(runningTasks.values()).some(pendingNginx)) return;
    nginxDispatched = true;
    if (nginxSessionStarted) {
      const task = finishNginxStreams();
      nginxTasks.push(task);
      void task.catch(() => {});
      return;
    }
    nginxResults.sort((a, b) => a.archiveIndex - b.archiveIndex || a.entryIndex - b.entryIndex);
    const task = parseNginxBuffers(
      nginxResults.map((item) => ({ buffer: item.buffer, name: item.name, size: item.size })),
      nginxMode,
    );
    nginxTasks.push(task);
    void task.catch(() => {});
  };

  if (streaming) {
    for (const item of rawNginxItems) {
      const log = { name: item.name, size: item.size, order: [-1, item.entryIndex] };
      streamNginxBuffer({ ...log, lastModified: item.lastModified }, item.buffer);
      item.buffer = new ArrayBuffer(0);
    }
  }

  const handleExtractedResult = async (item: ExtractedBatchItem): Promise<void> => {
    if (item.category === "archive") {
      const depth = (item.depth ?? 0) + 1;
      if (depth >= MAX_ARCHIVE_DEPTH) {
        skipped.push(item.name);
        return;
      }
      if (isMultiFormatArchive(item.name)) {
        enqueue({
          id: ++nextTaskId,
          kind: "archive_file",
          file: new File([item.buffer], item.name),
          name: item.name,
          cleanName: item.name,
          category: "archive",
          compressedSize: item.size,
          uncompressedSize: 0,
          archiveIndex: item.archiveIndex,
          entryIndex: item.entryIndex,
          depth,
          lastModified: item.lastModified,
        });
        return;
      }
      if (/\.gz$/i.test(item.name)) {
        const clean = stripPathAndGz(item.name);
        const cat = classifyByName(clean);
        // The trailer identifies the payload before it is inflated, so a .gz copy of a
        // log that is also in another archive is skipped instead of decoded twice. The
        // bytes of a file with several members were claimed as the entry that held it.
        let uncompressedSize = item.size;
        if (item.size >= 18 && !hasLaterGzipMember(new Uint8Array(item.buffer))) {
          const trailer = gzipTrailer(item.buffer.slice(-8));
          if (!(await claims.claim({ sizes: [trailer.size], key: trailer.key }))) return;
          uncompressedSize = trailer.size;
        }
        enqueue({
          id: ++nextTaskId,
          kind: "gz_buffer",
          buffer: item.buffer,
          name: item.name,
          cleanName: clean,
          category: cat,
          compressedSize: item.size,
          uncompressedSize,
          depth,
          archiveIndex: item.archiveIndex,
          entryIndex: item.entryIndex,
          lastModified: item.lastModified,
        });
        return;
      }

      if (/\.zip$/i.test(item.name)) {
        try {
          // Keep the nested archive in memory; each entry is sliced out for its decoder.
          const nestedZip = item.buffer;
          const entries = await parseZipCentralDirectoryFromFile(nestedZip);
          if (entries) {
            const addEntry = async (entry: ZipCentralEntry, idx: number) => {
              if (
                entry.isDir ||
                entry.uncompressedSize === 0 ||
                entry.category === "skip" ||
                entry.name.startsWith("__MACOSX") ||
                entry.name.endsWith(".DS_Store")
              ) {
                skipped.push(entry.name);
              } else if (!entry.isReadable) {
                unread.push(entry.cleanName);
              } else if (await claims.claim(zipEntryContent(entry))) {
                enqueue({
                  id: ++nextTaskId,
                  kind: "zip_entry",
                  buffer: nestedZip,
                  entry,
                  name: entry.name,
                  cleanName: entry.cleanName,
                  category: entry.category,
                  compressedSize: entry.compressedSize,
                  uncompressedSize: entry.uncompressedSize,
                  isDeflated: entry.isDeflated,
                  depth,
                  archiveIndex: item.archiveIndex,
                  entryIndex: item.entryIndex + (idx + 1) * 0.01,
                  lastModified: item.lastModified,
                });
              }
            };
            await Promise.all(entries.map(addEntry));
            return;
          }
        } catch {
          // Reported below, like an archive without a directory.
        }
        unread.push(item.name);
        return;
      }
    }

    if (!admits(item.archiveIndex, 0, item.category)) {
      item.buffer = new ArrayBuffer(0);
    } else if (item.category === "nginx" && streaming) {
      streamNginxBuffer(
        {
          name: item.name,
          size: item.size,
          order: [item.archiveIndex, item.entryIndex],
          lastModified: item.lastModified,
        },
        item.buffer,
      );
      item.buffer = new ArrayBuffer(0);
    } else if (item.category === "nginx") {
      nginxResults.push(item);
      checkEagerNginx();
    } else if (
      streaming &&
      (item.category === "mongo" || item.category === "pm2" || item.category === "unknown")
    ) {
      const log = {
        name: item.name,
        size: item.size,
        order: [item.archiveIndex, item.entryIndex],
        lastModified: item.lastModified,
      };
      if (item.category === "mongo") streamMongoBuffer(log, item.buffer);
      else streamPm2Buffer(log, item.buffer);
      item.buffer = new ArrayBuffer(0);
    } else if (item.category === "mongo") {
      mongoResults.push(item);
    } else if (item.category === "pm2" || item.category === "unknown") {
      pm2Results.push(item);
    } else {
      skipped.push(item.name);
    }
  };

  /**
   * How many of the free decoders share a task, by its part of the compressed bytes still
   * queued. Every queued task keeps one.
   */
  const decodersFor = (task: BatchExtractTask, free: number): number => {
    // An import with a MongoDB log waits for that log's parsers: splitting it only costs
    // memory, and splitting another log takes processor time from them.
    const pending = [task, ...queue, ...runningTasks.values()];
    if (pending.some((other) => other.category === "mongo")) return 1;
    // Logs in nested archives already decode side by side.
    if (task.buffer && pending.length > 1) return 1;
    const deflated = task.kind === "zip_entry" ? task.isDeflated : task.kind !== "archive_file";
    if (!streaming || !deflated || isArchiveName(task.cleanName)) return 1;
    if (!splitsWell(task.compressedSize, task.uncompressedSize)) return 1;
    const queued = queue.reduce((sum, other) => sum + other.compressedSize, 0);
    const share = Math.round((free * task.compressedSize) / (task.compressedSize + queued));
    const count = Math.min(share, free - queue.length);
    // Chunks cost about twice the work of a stream, so two decoders would gain nothing.
    return count >= 3 ? count : 1;
  };

  const executeTask = async (workers: Worker[], task: BatchExtractTask): Promise<void> => {
    const worker = workers[0]!;
    if (task.kind === "archive_file" && task.file) {
      runningTasks.set(task.id, task);
      const routes = new Map<number, { kind: "pm2" | "mongo" | "nginx"; id: number }>();
      const closeRoute = (entryId: number, size: number) => {
        const route = routes.get(entryId);
        routes.delete(entryId);
        if (route?.kind === "pm2") closePm2Stream(route.id);
        else if (route?.kind === "mongo") closeMongoSource(route.id, size);
        else if (route?.kind === "nginx") endNginx(route.id);
      };
      const archiveFile = task.file;
      const decoders = Math.max(1, Math.floor(POOL_CAP / concurrency));
      let checksums: Promise<Map<number, number>> | undefined;
      /** An entry without a stored CRC-32 gets it from another pass over the archive. */
      const entryContent = (entry: {
        id: number;
        size: number;
        crc32?: number | undefined;
      }): LogContent =>
        entry.crc32 !== undefined
          ? { sizes: [entry.size], key: contentKey(entry.crc32, entry.size) }
          : {
              sizes: [entry.size],
              findKey: async () => {
                checksums ??= extractMultiFormat(
                  archiveFile,
                  undefined,
                  undefined,
                  undefined,
                  decoders,
                  undefined,
                  { checksums: true },
                ).then((result) => new Map(result.checksums));
                const crc32 = (await checksums).get(entry.id);
                if (crc32 === undefined) throw new Error(`No checksum for entry ${entry.id}`);
                return contentKey(crc32, entry.size);
              },
            };
      // Streamed logs whose size matches content with a CRC-32 that is not known yet. Their
      // chunks are dropped rather than held, and the new ones are decoded again.
      const undecided: { id: number; isNew: Promise<boolean> }[] = [];
      let redecoding = false;
      // Archive entries have exact sizes, so their logs stream like ZIP entries.
      const streamHandlers: ArchiveStreamHandlers = {
        begin: (entry) => {
          if (!admits(task.archiveIndex, 0, entry.category)) return;
          const isNew = redecoding || claims.claim(entryContent(entry));
          if (isNew instanceof Promise) undecided.push({ id: entry.id, isNew });
          if (isNew !== true) return;
          const order = [task.archiveIndex, task.entryIndex + entry.id * 0.001];
          const log = {
            name: entry.name,
            size: entry.size,
            order,
            lastModified: task.lastModified,
          };
          const id =
            entry.category === "pm2"
              ? acceptPm2(log)
              : entry.category === "mongo"
                ? acceptMongo(log)
                : beginNginx(log);
          if (id === undefined) return;
          routes.set(entry.id, { kind: entry.category, id });
          if (entry.category === "pm2") {
            const spread = entry.size >= PM2_SPREAD_BYTES;
            openPm2Stream(id, order, 0, entry.size, entry.size, entry.size, spread);
          } else if (entry.category === "mongo") openMongoSource(id, order, entry.size, true);
        },
        chunk: (entryId, offset, buffer) => {
          const route = routes.get(entryId);
          if (route?.kind === "pm2") pushPm2Chunk(route.id, offset, buffer);
          else if (route?.kind === "mongo") pushMongoChunk(route.id, offset, buffer);
          else if (route?.kind === "nginx") pushNginxChunk(route.id, buffer);
        },
        end: (entryId, size) => {
          if (!redecoding) decodedBytes += size;
          closeRoute(entryId, size);
        },
      };
      // Whole entries (nested archives) are queued as they arrive, so they decode while
      // the rest of this archive does.
      const entries: Promise<void>[] = [];
      const addEntry = async (item: ExtractedEntryResponse) => {
        if (item.category !== "archive" && !admits(task.archiveIndex, 0, item.category)) return;
        if (!(await claims.claim(entryContent(item)))) return;
        await handleExtractedResult({
          ...item,
          archiveIndex: task.archiveIndex,
          entryIndex: task.entryIndex + item.id * 0.001,
          depth: task.depth ?? 0,
          lastModified: task.lastModified,
        });
      };
      const onEntry = (item: ExtractedEntryResponse) => {
        entries.push(addEntry(item));
      };
      try {
        const result = await extractMultiFormat(
          archiveFile,
          // A lone archive reports its own decode progress; batches count finished tasks.
          totalDispatched === 1
            ? ({ percent }) => {
                setPm2Progress({ stage: "reading", processed: percent, total: 100, percent });
                setMongoProgress({ stage: "reading", processed: percent, total: 100, percent });
                if (nginxActive() && !nginxSessionStarted)
                  setNginxProgress({ stage: "reading", processed: percent, total: 100, percent });
              }
            : undefined,
          undefined,
          onEntry,
          decoders,
          streaming ? streamHandlers : undefined,
        );
        skipped.push(...result.skipped);
        await Promise.all(entries);
        const isNew = await Promise.all(undecided.map((entry) => entry.isNew));
        const only = undecided.filter((_, i) => isNew[i]).map((entry) => entry.id);
        if (only.length > 0) {
          redecoding = true;
          await extractMultiFormat(
            archiveFile,
            undefined,
            undefined,
            // Nested archives are never undecided.
            () => {},
            decoders,
            streamHandlers,
            { only },
          );
        }
      } catch {
        unread.push(stripPath(task.name));
      } finally {
        // A failed decode closes its open streams with what was parsed so far.
        for (const entryId of routes.keys()) closeRoute(entryId, -1);
        runningTasks.delete(task.id);
      }
      return;
    }
    runningTasks.set(task.id, task);
    const order = [task.archiveIndex, task.entryIndex];
    // ZIP sizes come from the central directory; gzip trailers store them modulo 2^32.
    const exactSize = task.kind === "zip_entry";
    let route: { kind: "pm2" | "mongo" | "nginx"; id: number; log: AcceptedLog } | undefined;

    return new Promise<void>((resolve) => {
      const handleMessage = async (e: MessageEvent<ZipWorkerResponse>) => {
        const res = e.data;
        if (res.type === "ENTRY_CHUNK" && res.payload.id === task.id) {
          if (route?.kind === "pm2") pushPm2Chunk(route.id, res.payload.offset, res.payload.buffer);
          else if (route?.kind === "mongo")
            pushMongoChunk(route.id, res.payload.offset, res.payload.buffer);
          else if (route?.kind === "nginx") pushNginxChunk(route.id, res.payload.buffer);
        } else if (res.type === "ENTRY_BEGIN" && res.payload.id === task.id) {
          const p = res.payload;
          const log = { name: p.name, size: p.size, order, lastModified: task.lastModified };
          const id = !admits(task.archiveIndex, 0, p.category)
            ? undefined
            : p.category === "pm2"
              ? acceptPm2(log)
              : p.category === "mongo"
                ? acceptMongo(log)
                : beginNginx(log);
          if (id !== undefined) {
            route = { kind: p.category, id, log };
            const spread = p.size >= PM2_SPREAD_BYTES;
            // The Nginx parser keeps no window pool, so its route returns no buffers.
            if (p.category === "nginx") p.recycle?.close();
            else if (p.category === "mongo")
              openMongoSource(id, order, p.size, exactSize, p.recycle);
            else if (exactSize) {
              openPm2Stream(id, order, 0, p.size, p.size, p.size, spread, p.recycle);
            } else openPm2Stream(id, order, 0, UNBOUNDED, UNBOUNDED, p.size, spread, p.recycle);
          }
          if (route === undefined) p.recycle?.close();
        } else if (res.type === "ENTRY_END" && res.payload.id === task.id) {
          cleanup();
          runningTasks.delete(task.id);
          task.uncompressedSize = res.payload.size;
          if (route) route.log.size = res.payload.size;
          decodedBytes += res.payload.size;
          if (route?.kind === "pm2") closePm2Stream(route.id);
          else if (route?.kind === "mongo") closeMongoSource(route.id, res.payload.size);
          else if (route?.kind === "nginx") endNginx(route.id);
          resolve();
        } else if (res.type === "ENTRY_RESULT" && res.payload.id === task.id) {
          cleanup();
          const p = res.payload;
          task.uncompressedSize = p.size;
          if (p.category !== "archive") decodedBytes += p.size;
          await handleExtractedResult({
            name: p.name,
            category: p.category,
            buffer: p.buffer,
            size: p.size,
            archiveIndex: task.archiveIndex,
            depth: task.depth ?? 0,
            entryIndex: task.entryIndex,
            lastModified: task.lastModified,
          });
          // Kept running until here: the import ends when no task is queued or running.
          runningTasks.delete(task.id);
          resolve();
        } else if (res.type === "ERROR" && res.payload.id === task.id) {
          cleanup();
          runningTasks.delete(task.id);
          unread.push(task.cleanName);
          if (route?.kind === "pm2") closePm2Stream(route.id);
          else if (route?.kind === "mongo") closeMongoSource(route.id, -1);
          else if (route?.kind === "nginx") endNginx(route.id);
          resolve();
        }
      };

      const handleError = () => {
        cleanup();
        runningTasks.delete(task.id);
        unread.push(task.cleanName);
        resolve();
      };

      const cleanup = () => {
        worker.removeEventListener("message", handleMessage);
        worker.removeEventListener("error", handleError);
      };

      worker.addEventListener("message", handleMessage);
      worker.addEventListener("error", handleError);

      const job = {
        id: task.id,
        name: task.name,
        stream: streaming,
        expectedSize: task.uncompressedSize,
      };
      if (workers.length > 1) {
        cleanup();
        const bytes = task.file ?? new Blob([task.buffer!]);
        const entry = task.entry;
        void inflateParallel(
          workers,
          {
            id: task.id,
            source: entry ? bytes.slice(entry.localHeaderOffset) : bytes,
            format: entry ? "zip" : "gzip",
            compressedSize: task.compressedSize,
            expectedSize: task.uncompressedSize,
            name: entry ? entry.name : stripPathAndGz(task.name),
            cleanName: entry ? entry.cleanName : stripPathAndGz(task.name),
          },
          (data) => void handleMessage({ data } as MessageEvent<ZipWorkerResponse>),
        ).then((started) => {
          if (!started) void executeTask([worker], task).then(resolve);
        }, handleError);
        return;
      }
      if (task.kind === "zip_entry" && (task.file || task.buffer) && task.entry) {
        const source = task.file ?? task.buffer!;
        const sliceEnd = Math.min(
          task.file ? task.file.size : task.buffer!.byteLength,
          task.entry.localHeaderOffset +
            30 +
            task.entry.nameLen +
            task.entry.extraLen +
            task.entry.compressedSize +
            1024,
        );
        const entryBlob = source.slice(task.entry.localHeaderOffset, sliceEnd);
        const input = entryBlob instanceof ArrayBuffer ? entryBlob : feedDecoder(entryBlob);
        worker.postMessage(
          {
            type: "STREAM_DECODE",
            payload: {
              ...job,
              format: task.entry.isDeflated ? "deflate" : "stored",
              source: input,
              sourceSize: entryBlob instanceof ArrayBuffer ? entryBlob.byteLength : entryBlob.size,
              zipLocalHeader: true,
              compressedSize: task.entry.compressedSize,
              name: task.entry.name,
              cleanName: task.entry.cleanName,
            },
          } satisfies ZipWorkerMessage,
          [input],
        );
      } else if (
        (task.kind === "gz_file" && task.file) ||
        (task.kind === "gz_buffer" && task.buffer)
      ) {
        const source = task.file ?? task.buffer!;
        const input = source instanceof ArrayBuffer ? source : feedDecoder(source);
        worker.postMessage(
          {
            type: "STREAM_DECODE",
            payload: {
              ...job,
              format: "gzip",
              source: input,
              sourceSize: source instanceof ArrayBuffer ? source.byteLength : source.size,
              zipLocalHeader: false,
              compressedSize: task.compressedSize,
              cleanName: stripPathAndGz(task.name),
            },
          } satisfies ZipWorkerMessage,
          [input],
        );
      }
    });
  };

  const idleWorkers = [...workerPool];

  await new Promise<void>((resolve) => {
    pump = () => {
      if (queue.length === 0 && runningTasks.size === 0) {
        resolve();
        return;
      }

      while (queue.length > 0) {
        // Entries of an archive that is still decoding get decoders of their own.
        if (idleWorkers.length === 0 && workerPool.length < POOL_CAP) {
          idleWorkers.push(getWorker(workerPool.length));
        }
        if (idleWorkers.length === 0) break;
        const task = queue.shift()!;
        const count = decodersFor(task, idleWorkers.length + POOL_CAP - workerPool.length);
        while (idleWorkers.length < count) idleWorkers.push(getWorker(workerPool.length));
        const workers = idleWorkers.splice(-count);
        void executeTask(workers, task).then(() => {
          // Streamed decoding keeps decoder heaps small, so workers are reused.
          idleWorkers.push(...workers);
          completedCount++;
          const percent = Math.min(
            99,
            Math.round((completedCount / Math.max(1, totalDispatched)) * 100),
          );
          setPm2Progress({ stage: "reading", processed: percent, total: 100, percent });
          setMongoProgress({ stage: "reading", processed: percent, total: 100, percent });
          if (nginxActive() && !nginxDispatched)
            setNginxProgress({ stage: "reading", processed: percent, total: 100, percent });
          checkEagerNginx();
          pump();
        });
      }
    };

    pump();
  });

  // Terminate extraction workers post-extraction to reclaim ~512 MB RSS immediately
  for (const w of workerPool) {
    w.terminate();
  }
  workerPool.length = 0;

  checkEagerNginx();
  if (!nginxResults.length && !nginxStreamed && nginxActive()) setNginxParsing(false);
  const pm2Count = streaming ? pm2Accepted.length : pm2Results.length;
  const mongoCount = streaming ? mongoAccepted.length : mongoResults.length;
  const nginxCount = nginxResults.length + nginxStreamed;

  window.__ZIP_BENCH__ = {
    at: new Date().toISOString(),
    fileName: archives.length === 1 ? archives[0]!.name : `${archives.length} archives`,
    zipBytes: archives.reduce((sum, archive) => sum + archive.size, 0),
    totalDecompressedBytes: decodedBytes,
    totalFiles: pm2Count + mongoCount + nginxCount,
    pm2FilesCount: pm2Count,
    mongoFilesCount: mongoCount,
    nginxFilesCount: nginxCount,
    skippedFilesCount: skipped.length + unread.length,
    extractWallMs: Math.max(1, Math.round(performance.now() - importStartedAt)),
  };

  const byOrder = (a: AcceptedLog, b: AcceptedLog) => {
    for (let i = 0; i < Math.min(a.order.length, b.order.length); i++) {
      if (a.order[i] !== b.order[i]) return a.order[i]! - b.order[i]!;
    }
    return a.order.length - b.order.length;
  };
  const placeholderFiles = (logs: AcceptedLog[]) =>
    logs.toSorted(byOrder).map((log) => {
      const file = createTextFile([], log.name, log.lastModified);
      Object.defineProperty(file, "size", { value: log.size });
      return file;
    });
  const totalSize = (logs: AcceptedLog[]) => logs.reduce((sum, log) => sum + log.size, 0);
  const parses: Promise<void>[] = [];

  if (streaming) {
    if (mongoAccepted.length > 0) {
      setMongoFiles(placeholderFiles(mongoAccepted));
      parses.push(finishMongoStreams(mongoAccepted.length, totalSize(mongoAccepted)));
    } else {
      setMongoParsing(false);
    }
    if (pm2Accepted.length > 0) {
      const files = placeholderFiles(pm2Accepted);
      replacePm2Files(files);
      parses.push(
        finishPm2Streams(
          files.length === 1 ? files[0]!.name : `${files.length} files`,
          totalSize(pm2Accepted),
          files.length,
        ),
      );
    } else {
      setPm2Parsing(false);
    }
  } else {
    if (mongoResults.length > 0) {
      const files = mongoResults.map((item) =>
        createTextFile([item.buffer], item.name, item.lastModified),
      );
      const result = appendMongoFiles(files);
      if (result.length > 0) parses.push(parseMongoFiles(result));
    } else {
      setMongoParsing(false);
    }
    if (pm2Results.length === 0) {
      setPm2Parsing(false);
    } else {
      // Maintain deterministic sequential order across archives and entries
      pm2Results.sort((a, b) =>
        a.archiveIndex !== b.archiveIndex
          ? a.archiveIndex - b.archiveIndex
          : a.entryIndex - b.entryIndex,
      );
      const files = pm2Results.map((item) =>
        createTextFile([item.buffer], item.name, item.lastModified),
      );
      const result = appendPm2Files(files);
      if (result.length > 0) parses.push(parseFiles(result));
    }
  }

  if (pm2Count === 0 && mongoCount === 0 && nginxCount === 0) {
    setPm2Parsing(false);
    setMongoParsing(false);
    notify("No valid API, MongoDB or Nginx logs found in the selected files");
  } else if (nginxCount > 0 && nginxActive()) {
    if (!pm2Count && !mongoCount) setMode("nginx");
    notify(`Imported ${pm2Count} API, ${mongoCount} MongoDB and ${nginxCount} Nginx log(s).`);
    await Promise.all(nginxTasks.map((task) => task.catch(() => {})));
  } else if (pm2Count > 0 && mongoCount > 0) {
    notify(
      `Imported ${pm2Count} API log(s) and ${mongoCount} MongoDB log(s). Both tabs populated.`,
    );
  } else if (mongoCount > 0) {
    setMode("mongo");
  } else if (pm2Count > 0) {
    setMode("pm2");
  }
  if (unread.length > 0) {
    // Last, because every finished parse shows a message of its own.
    void Promise.allSettled([...parses, ...nginxTasks]).then(() => notify(unreadMessage(unread)));
  }
}
