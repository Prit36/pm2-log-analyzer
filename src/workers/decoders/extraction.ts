import { isIgnoredFile } from "../../logs/archives";
import type { Bytes, ReadCallback } from "../../wasm/core";
import type { ZipCore } from "../../wasm/zipCore";
import type { ArchivePass, EntrySink } from "./entrySink";

export type ArchiveJob = {
  file: File;
  /** Threads that this archive may use. */
  threads: number;
  /** The RAR members to decode, from a "split". */
  members?: number[] | undefined;
  pass?: ArchivePass | undefined;
};

/** The CRC-32s of entries by their ids, from a pass for those. */
export type Checksums = [id: number, crc32: number][];

/** What the decoders of all formats need. */
export type Extraction = ArchiveJob & {
  zip: ZipCore;
  sink: EntrySink;
  /** Gets how much of the whole archive this decoder is done with, from 0 to 1. */
  onProgress: (share: number) => void;
  /** Gets the RAR members that other decoders should take. */
  onSplit: (groups: number[][]) => void;
};

export type ArchiveEntry = { name: string; size: number; directory: boolean };

/** The largest array that every browser can make. */
export const MAX_ENTRY_BYTES = 0x7fffffff;

/** Whether an entry can hold a log or an archive. */
export const isWanted = (entry: ArchiveEntry) =>
  !entry.directory && entry.size > 0 && !isIgnoredFile(entry.name);

/** Workers have this to read files without waiting for a later task. */
declare const FileReaderSync: {
  new (): { readAsArrayBuffer: (file: Blob) => ArrayBuffer };
};

let reader: { readAsArrayBuffer: (file: Blob) => ArrayBuffer } | undefined;

/** The bytes of a file from `start` to `end`, which have to be there. */
export function readNow(file: Blob, start: number, end: number): Bytes {
  reader ??= new FileReaderSync();
  const bytes = new Uint8Array(reader.readAsArrayBuffer(file.slice(start, end)));
  if (bytes.length !== end - start) throw new Error("Truncated archive input");
  return bytes;
}

export const readerOf =
  (file: Blob): ReadCallback =>
  (offset, target) =>
    target.set(readNow(file, offset, offset + target.length));
