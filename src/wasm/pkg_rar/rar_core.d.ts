/* tslint:disable */
/* eslint-disable */

export class RarExtractor {
    free(): void;
    [Symbol.dispose](): void;
    extract(index: number, callback: Function): number;
    /**
     * JSON list of the members, the `RarManifestEntry[]` of `archiveExtractWorker.ts`.
     * `packed` and `stored` (method 0, only copied) balance decoders; `crc32` is of the
     * unpacked bytes, and archives made with BLAKE2 checksums have none.
     */
    manifest(): string;
    constructor(length: number, read: Function);
    skip(index: number): void;
    /**
     * Whether members continue an earlier member's dictionary and must decode in order.
     */
    solid(): boolean;
    /**
     * Applies the next segment's tape from `RarSegmentDecoder`.
     */
    split_apply(words: Uint32Array | number[], literals: Uint8Array | number[], callback: Function): void;
    /**
     * Starts a member from `split_range`: its segments follow in order through
     * `split_apply` or `split_decode`, then `split_end`.
     */
    split_begin(index: number): void;
    /**
     * Decodes the next segment here: whole blocks `input[..length]`, then padding.
     */
    split_decode(input: Uint8Array | number[], length: number, callback: Function): void;
    /**
     * Writes the rest of the member and checks its size and checksum.
     */
    split_end(callback: Function): number;
    /**
     * `[offset, length, version]` of a member's packed data when other workers can
     * decode its blocks (`RarSegmentDecoder`), else nothing.
     */
    split_range(index: number): Float64Array;
}

/**
 * Turns segments of a member into tapes for `RarExtractor.split_apply`.
 */
export class RarSegmentDecoder {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Decodes whole blocks `input[..length]`, then padding; `version` is from `split_range`.
     * The tape stays readable at `words_ptr` and `literals_ptr` until the next call.
     */
    decode(input: Uint8Array | number[], length: number, version: number): void;
    literals_len(): number;
    literals_ptr(): number;
    constructor();
    words_len(): number;
    words_ptr(): number;
}

/**
 * Bytes of any value that follow a segment's blocks in its buffer.
 */
export function rar_segment_padding(): number;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_rarextractor_free: (a: number, b: number) => void;
    readonly __wbg_rarsegmentdecoder_free: (a: number, b: number) => void;
    readonly rar_segment_padding: () => number;
    readonly rarextractor_extract: (a: number, b: number, c: any) => [number, number, number];
    readonly rarextractor_manifest: (a: number) => [number, number];
    readonly rarextractor_new: (a: number, b: any) => [number, number, number];
    readonly rarextractor_skip: (a: number, b: number) => [number, number];
    readonly rarextractor_solid: (a: number) => number;
    readonly rarextractor_split_apply: (a: number, b: number, c: number, d: number, e: number, f: any) => [number, number];
    readonly rarextractor_split_begin: (a: number, b: number) => [number, number];
    readonly rarextractor_split_decode: (a: number, b: number, c: number, d: number, e: any) => [number, number];
    readonly rarextractor_split_end: (a: number, b: any) => [number, number, number];
    readonly rarextractor_split_range: (a: number, b: number) => [number, number];
    readonly rarsegmentdecoder_decode: (a: number, b: number, c: number, d: number, e: number) => [number, number];
    readonly rarsegmentdecoder_literals_len: (a: number) => number;
    readonly rarsegmentdecoder_literals_ptr: (a: number) => number;
    readonly rarsegmentdecoder_new: () => number;
    readonly rarsegmentdecoder_words_len: (a: number) => number;
    readonly rarsegmentdecoder_words_ptr: (a: number) => number;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __wbindgen_exn_store: (a: number) => void;
    readonly __externref_table_alloc: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
