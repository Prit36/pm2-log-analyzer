import { isIgnoredFile, logKind, logKindByName, type LogKind } from "./kind";

/** What a file is before it is read, from its name alone. */
export type NamedKind = LogKind | "archive" | "skip" | "unknown";

export const ARCHIVE_EXTENSIONS = ["zip", "gz", "rar", "7z", "tar", "tgz", "tbz", "tbz2", "txz"];

/** The files that a file picker offers. */
export const LOG_ACCEPT =
  ".log,.log1,.log2,.log3,.log4,.log5,.log6,.log7,.log8,.log9,.log10,.txt,.json,.out,.err,.1,.2,.3,.4,.5,.6,.7,.8,.9,text/plain,.zip,.gz,.rar,.7z,.tar,.tgz,.tar.gz,.tar.bz2,.tbz,.tbz2,.tar.xz,.txz,application/zip,application/x-zip-compressed,application/gzip,application/x-rar-compressed,application/vnd.rar,application/x-7z-compressed,application/x-tar";

export function isArchiveName(name: string): boolean {
  return /\.(?:zip|gz|rar|7z|tar|tgz|tbz2?|txz|tar\.bz2|tar\.xz)$/i.test(name);
}

export function isMultiFormatArchive(name: string): boolean {
  return /\.(?:rar|7z|tar|tgz|tbz2?|txz|tar\.(?:gz|bz2|xz))$/i.test(name);
}

const text = (letters: string) => [...letters].map((letter) => letter.charCodeAt(0));

/** What archives have at their start, and TAR files at the end of their first header. */
const SIGNATURES: [suffix: string, bytes: number[], offset?: number][] = [
  [".zip", [...text("PK"), 3, 4]],
  [".gz", [0x1f, 0x8b]],
  [".rar", text("Rar!")],
  [".7z", [...text("7z"), 0xbc, 0xaf, 0x27, 0x1c]],
  [".bz2", text("BZh")],
  [".xz", [0xfd, ...text("7zXZ"), 0]],
  [".tar", text("ustar"), 257],
];

/** The suffix that an archive with these first bytes should have. */
export function archiveSuffix(head: Uint8Array): string | undefined {
  return SIGNATURES.find(([, bytes, offset = 0]) =>
    bytes.every((byte, index) => head[offset + index] === byte),
  )?.[0];
}

export function baseName(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

export function namedKind(path: string): NamedKind {
  return isIgnoredFile(path) ? "skip" : (logKindByName(path) ?? "unknown");
}

/**
 * What a decoded file is. An archive gets the suffix that its name lacks, and the PM2 parser gets
 * every log that no rule knows.
 */
export function identifyFile(
  name: string,
  head: Uint8Array,
): { name: string; kind: LogKind | "archive" } {
  if (isArchiveName(name)) return { name, kind: "archive" };
  const suffix = archiveSuffix(head);
  if (suffix) return { name: name + suffix, kind: "archive" };
  return { name, kind: logKind(name, head) ?? "pm2" };
}
