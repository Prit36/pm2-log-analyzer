import { Core, type ReadCallback, type WasmCore, type WasmObject } from "./core";
import url from "./rar_core.wasm?url";

/** Gets decoded bytes, which it can use until it returns. */
type WriteCallback = (bytes: Uint8Array<ArrayBuffer>) => void;

export type RarExtractor = WasmObject & {
  /** Lists the members as JSON. */
  manifest(): string;
  solid(): boolean;
  skip(index: number): void;
  extract(index: number, write: WriteCallback): number;

  /** Offset and length of a plain stored member's raw bytes, or nothing. */
  stored_range(index: number): Float64Array;
  /** Offset, length and version of a member that can be decoded in segments, or nothing. */
  split_range(index: number): Float64Array;
  split_begin(index: number): void;
  split_apply(words: Uint32Array, literals: Uint8Array, write: WriteCallback): void;
  split_decode(input: Uint8Array, length: number, write: WriteCallback): void;
  split_end(write: WriteCallback): number;
};

export type RarSegmentDecoder = WasmObject & {
  decode(input: Uint8Array, length: number, version: number): void;
  words_ptr(): number;
  words_len(): number;
  literals_ptr(): number;
  literals_len(): number;
};

export type RarCore = WasmCore & {
  RarExtractor: new (length: number, read: ReadCallback) => RarExtractor;
  RarSegmentDecoder: new () => RarSegmentDecoder;
  rar_segment_padding(): number;
};

export const rarCore = new Core<RarCore>(url);
