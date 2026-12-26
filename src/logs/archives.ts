import { logKind, logKindByName, type LogKind } from "./kind";

/** What a file is before it is read, from its name alone. */
export type NamedKind = LogKind | "archive" | "skip" | "unknown";

const MULTI = ["rar", "7z", "tar", "tgz", "tbz", "tbz2", "txz", "tar.gz", "tar.bz2", "tar.xz"];
const ARCHIVES = ["zip", "gz", ...MULTI];
const LOGS = ["log", "txt", "json", "out", "err"];
const TYPES = new Set([
  "application/zip",
  "application/x-zip-compressed",
  "application/gzip",
  "application/x-gzip",
  "application/vnd.rar",
  "application/x-rar-compressed",
  "application/x-7z-compressed",
  "application/x-tar",
]);

/** The native picker accepts only final extensions, including those of compressed TARs. */
export const FILE_EXTENSIONS = [
  ...new Set([...LOGS, ...ARCHIVES.map((ext) => ext.split(".").at(-1)!)]),
];

const rotations = Array.from({ length: 10 }, (_, i) => String(i + 1));
export const LOG_ACCEPT = [
  ...[...LOGS, ...rotations.map((n) => "log" + n), ...rotations, ...ARCHIVES].map(
    (ext) => "." + ext,
  ),
  "text/plain",
  ...TYPES,
].join(",");

function hasExtension(name: string, extensions: string[]): boolean {
  const lower = name.toLowerCase();
  return extensions.some((ext) => lower.endsWith("." + ext));
}

export const isArchiveName = (name: string) => hasExtension(name, ARCHIVES);
export const isMultiFormatArchive = (name: string) => hasExtension(name, MULTI);

/** Match desktop folder enumeration. A selected file may have an arbitrary name. */
export function isListed(name: string): boolean {
  return isArchiveName(name) || hasExtension(name, LOGS) || /\.(?:log)?\d+$/i.test(name);
}

export function mayBeLog(file: File): boolean {
  if (isIgnoredFile(file.name)) return false;
  if (!file.webkitRelativePath) return true;
  // Match list_folder, which never descends into hidden or metadata directories.
  return isListed(file.name) && !/(?:^|\/)(?:\.|__macosx)/i.test(file.webkitRelativePath);
}

/** Skip metadata and error logs. A container's name says nothing about its individual logs. */
export function isIgnoredFile(path: string): boolean {
  const name = baseName(path).toLowerCase();
  return (
    /^(?:\.|__macosx)/.test(name) ||
    /^__macosx[\\/]/i.test(path) ||
    (name.includes("error") && !name.endsWith(".zip") && !isMultiFormatArchive(name))
  );
}

const text = (letters: string) => [...letters].map((letter) => letter.charCodeAt(0));

/** Signatures of compressed archives. */
const SIGNATURES: [suffix: string, bytes: number[]][] = [
  [".zip", [...text("PK"), 3, 4]],
  [".gz", [0x1f, 0x8b]],
  [".rar", [...text("Rar!"), 0x1a, 7]],
  [".7z", [...text("7z"), 0xbc, 0xaf, 0x27, 0x1c]],
  [".bz2", text("BZh")],
  [".xz", [0xfd, ...text("7zXZ"), 0]],
];

/** The suffix that an archive with these first bytes should have. */
export function archiveSuffix(head: Uint8Array): string | undefined {
  const signature = SIGNATURES.find(([, bytes]) => bytes.every((byte, i) => head[i] === byte));
  if (signature) return signature[0];
  // As in archive-core, recognize a plain TAR by its header checksum, including pre-ustar files.
  if (head.length < 512) return;
  const field = head.subarray(148, 156);
  let expected = 0;
  if (field[0]! & 0x80) {
    expected = field[0]! & 0x7f;
    for (const byte of field.subarray(1)) expected = expected * 256 + byte;
  } else {
    const octal = String.fromCharCode(...field)
      .split("\0", 1)[0]!
      .trim();
    if (!/^[0-7]+$/.test(octal)) return;
    expected = parseInt(octal, 8);
  }
  let sum = 8 * 32;
  for (let i = 0; i < 512; i++) if (i < 148 || i >= 156) sum += head[i]!;
  return sum === expected ? ".tar" : undefined;
}

/** Offset of compressed data from a ZIP local header, shared by both decoding paths. */
export function zipDataStart(header: ArrayBuffer): number {
  if (header.byteLength < 30) throw new Error("Truncated ZIP entry");
  const view = new DataView(header);
  if (view.getUint32(0, true) !== 0x04034b50) throw new Error("Invalid ZIP local header");
  return 30 + view.getUint16(26, true) + view.getUint16(28, true);
}

export function baseName(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

export function namedKind(path: string): NamedKind {
  return isIgnoredFile(path) ? "skip" : (logKindByName(path) ?? "unknown");
}

/** A chosen file can fall back to the open dashboard. Unknown entries inside an archive are skipped. */
export function identifyFile(
  name: string,
  head: Uint8Array,
  mime?: string,
): { name: string; kind: LogKind | "archive" | "unknown" } {
  if (isArchiveName(name)) return { name, kind: "archive" };
  const suffix = archiveSuffix(head);
  if (suffix) return { name: name + suffix, kind: "archive" };
  if (mime && TYPES.has(mime)) return { name, kind: "archive" };
  return { name, kind: logKind(name, head) ?? "unknown" };
}
