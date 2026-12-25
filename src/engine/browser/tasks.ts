import {
  baseName,
  isArchiveName,
  isMultiFormatArchive,
  namedKind,
  type NamedKind,
} from "../../logs/archives";
import { isIgnoredFile, type LogKind } from "../../logs/kind";
import type { LogOrder } from "../../logs/logOrder";
import type { EntryJob } from "../../workers/decoders/entryWorker";
import { fileContent, knownContent, type LogContent, UNIQUE, unreadContent } from "./contentClaims";
import { type Bytes, readBytes, readZipDirectory, sizeOf } from "./zipDirectory";

/** Where a file is among those of the import. */
export type Place = {
  order: LogOrder;
  /** How many archives it is in. */
  depth: number;
};

/** Something that may add logs to an import. */
export type Source = {
  /** The only kind that it can add to, once that is known. */
  holds?: LogKind;
};

type AnyTask = Source &
  Place & {
    /** Shown if it cannot be read. */
    name: string;
    /** What it is by its name. */
    kind: NamedKind;
    /** Compressed bytes. */
    weight: number;
    /** What it holds if it is a log. */
    content: LogContent;
    /** Set if no other file has to be compared with it. */
    isNew?: true;
  };

/** A log or an archive to decode. */
export type EntryTask = AnyTask & {
  type: "entry";
  bytes: () => Bytes;
  job: Omit<EntryJob, "source">;
};
/** A RAR, 7z or TAR file to go through. */
export type ArchiveTask = AnyTask & { type: "archive"; file: File };
export type Task = EntryTask | ArchiveTask;

/** What an archive holds, as far as that shows without decoding. */
type Listing = {
  tasks: Task[];
  /** Names of entries that cannot be decoded. */
  unread: string[];
};

const nameOfLog = (path: string) => baseName(path).replace(/\.gz$/i, "");

/** Lists the entries of a ZIP file, or gives one task for another file. */
export async function listArchive(
  name: string,
  source: File | ArrayBuffer,
  place: Place,
  /** What the archive itself is, if it was compared with other files. */
  own?: LogContent,
): Promise<Listing> {
  if (/\.zip$/i.test(name)) return listZip(source, place);
  const isGzip = /\.gz$/i.test(name) && !isMultiFormatArchive(name);
  const task = isGzip ? await gzipTask(name, source, place, own) : archiveTask(name, source, place);
  return { tasks: [task], unread: [] };
}

async function listZip(source: Bytes, { order, depth }: Place): Promise<Listing> {
  const listing: Listing = { tasks: [], unread: [] };
  for (const [index, entry] of (await readZipDirectory(source)).entries()) {
    const { path, size, crc32, compressedSize, isDeflated } = entry;
    const name = baseName(path);
    if (entry.isFolder || size === 0 || isIgnoredFile(path)) continue;
    if (!entry.isReadable) listing.unread.push(name);
    else {
      const isArchive = isMultiFormatArchive(path) || /\.zip$/i.test(path);
      listing.tasks.push({
        type: "entry",
        name,
        kind: isArchive ? "archive" : namedKind(path),
        order: [...order, index],
        depth,
        weight: compressedSize,
        content: knownContent(crc32, size),
        bytes: () => source.slice(entry.start, entry.end),
        job: {
          name: nameOfLog(path),
          format: isDeflated ? "deflate" : "stored",
          compressedSize,
          size,
          crc32,
        },
      });
    }
  }
  return listing;
}

function archiveTask(name: string, source: File | ArrayBuffer, place: Place): ArchiveTask {
  const file = source instanceof ArrayBuffer ? new File([source], name) : source;
  // Its entries are compared, not the archive.
  return {
    type: "archive",
    name: baseName(name),
    kind: "archive",
    ...place,
    weight: file.size,
    content: UNIQUE,
    isNew: true,
    file,
  };
}

async function gzipTask(
  path: string,
  source: File | ArrayBuffer,
  place: Place,
  own: LogContent | undefined,
): Promise<EntryTask> {
  const name = nameOfLog(path);
  const weight = sizeOf(source);
  const task = {
    type: "entry",
    name: baseName(path),
    kind: namedKind(name),
    ...place,
    weight,
  } as const;
  const decode = (size: number) => ({
    bytes: () => source,
    job: { name, format: "gzip" as const, size },
  });
  if (weight < 18) return { ...task, content: UNIQUE, ...decode(0) };
  const trailer = new DataView(await readBytes(source, -8));
  /** Of the last member, and modulo 2^32. */
  const size = trailer.getUint32(4, true);
  const content = knownContent(trailer.getUint32(0, true), size);
  if (source instanceof File) {
    // Telling several members apart reads the whole file, so that waits for a matching size.
    const find = async () =>
      hasLaterGzipMember(new Uint8Array(await source.arrayBuffer()))
        ? fileContent(source)
        : content;
    return { ...task, content: unreadContent([size, weight], find), ...decode(size) };
  }
  return own && hasLaterGzipMember(new Uint8Array(source))
    ? { ...task, content: own, isNew: true, ...decode(weight) }
    : { ...task, content, ...decode(size) };
}

/**
 * Whether another member follows the first in a gzip file. Its trailer then describes only the
 * last one, so the file is identified by its own bytes, like the ZIP entry that holds a copy of it.
 * Compressed data matches all the checked header fields by chance about once in 200 GB.
 */
function hasLaterGzipMember(bytes: Uint8Array): boolean {
  for (let at = bytes.indexOf(0x1f, 1); at !== -1; at = bytes.indexOf(0x1f, at + 1)) {
    if (bytes[at + 1] !== 0x8b || bytes[at + 2] !== 8 || bytes[at + 3]! >= 0x20) continue;
    const os = bytes[at + 9]!;
    if ([0, 2, 4].includes(bytes[at + 8]!) && (os <= 13 || os === 255)) return true;
  }
  return false;
}

const FILE_TYPES = new Set([
  "application/zip",
  "application/x-zip-compressed",
  "application/gzip",
  "application/x-gzip",
  "application/vnd.rar",
  "application/x-rar-compressed",
  "application/x-7z-compressed",
  "application/x-tar",
]);

/** Whether a file is worth a look. One from a folder has to have the name of a log. */
export const mayBeLog = (file: File) =>
  /\.(?:log(?:\.\d+)?|txt|json|out|err|\d+)$/i.test(file.name) ||
  (!file.webkitRelativePath && (file.type === "" || file.type === "text/plain"));

/** Whether the browser or the name says that a file is an archive. */
export const isArchiveFile = (file: File) => isArchiveName(file.name) || FILE_TYPES.has(file.type);
