import { Core, type ReadCallback, type WasmCore, type WasmObject } from "./core";
import url from "./zip_core.wasm?url";

/** Gets the logs of an archive one after the other. */
export type EntryCallbacks = [
  begin: (path: string, size: number) => void,
  /** The bytes can be used until it returns. */
  chunk: (bytes: Uint8Array<ArrayBuffer>) => void,
  commit: () => void,
  /** Gets the entries that are no logs. */
  skipped: (path: string) => void,
];

export type FastDecompressor = WasmObject & {
  /** These return where the output is. */
  decompress_deflate(compressed: Uint8Array, size: number): number;
  decompress_gzip(compressed: Uint8Array): number;
  decompress_lzma2(compressed: Uint8Array, size: number): number;
  output_len(): number;
  output_crc(offset: number, length: number): number;
  clear(): void;
};

export type InflateStream = WasmObject & {
  input_ptr(length: number): number;
  end_input(): void;
  /** Returns 0 if it needs input, 1 if the output window is full, and 2 at the end. */
  pump(): number;
  output_ptr(): number;
  output_len(): number;
  reset_output(): void;
};

/** See `wasm/zip-core/src/chunk_inflate.rs`. */
export type ChunkInflater = WasmObject & {
  input_ptr(length: number): number;
  window_ptr(): number;
  speculate(stopBit: number, hint: number): boolean;
  decode(first: boolean, fromBit: number, stopBit: number, hint: number, limit: number): boolean;
  start(): number;
  end(): number;
  last(): boolean;
  output_len(): number;
  next_window(): number;
  resolve(): void;
  head_ptr(): number;
  head_len(): number;
  tail_ptr(): number;
  crc32(): number;
};

export type BzipScanner = WasmObject & {
  scan(bytes: Uint8Array): void;
  /** Lists what looks like the start of a block or the end of a stream, as JSON. */
  markers(): string;
};

export type BzipBlockDecoder = WasmObject & {
  /** Returns where the output is. */
  decode(input: Uint8Array, startBit: number): number;
  output_len(): number;
  crc(): number;
  end_bit(): number;
  block_length(): number;
};

export type XzBlockDecoder = WasmObject & {
  /** Returns where the output is. */
  decode(input: Uint8Array, check: number, size: number): number;
};

export type TarStream = WasmObject & {
  feed(bytes: Uint8Array): void;
  /** Returns how many bytes the logs had. */
  finish(): number;
};

export type ZipCore = WasmCore & {
  FastDecompressor: new () => FastDecompressor;
  InflateStream: new (gzip: boolean, outputCapacity: number) => InflateStream;
  ChunkInflater: new () => ChunkInflater;
  BzipScanner: new () => BzipScanner;
  BzipBlockDecoder: new () => BzipBlockDecoder;
  XzBlockDecoder: new () => XzBlockDecoder;
  TarStream: new (...callbacks: EntryCallbacks) => TarStream;

  /** The CRC-32 of the bytes after those that `previous` is the CRC-32 of. */
  crc32(bytes: Uint8Array, previous: number): number;
  classify_log_name_or_content(name: string, sample: Uint8Array): string;
  /** Returns how many bytes the logs had. */
  extract_archive_stream(
    length: number,
    format: string,
    read: ReadCallback,
    ...callbacks: [...EntryCallbacks, onManifest: (json: string) => void]
  ): number;
  /** These list what is in an archive, as JSON. */
  inspect_tar_blob(length: number, read: ReadCallback): string;
  inspect_xz_blob(length: number, read: ReadCallback): string | undefined;
  inspect_sevenz(
    signature: Uint8Array,
    tail: Uint8Array,
    tailOffset: number,
    length: number,
  ): string | undefined;
  sevenz_crc_combine(left: number, right: number, rightLength: number): number;
};

export const zipCore = new Core<ZipCore>(url);
