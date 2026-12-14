/* tslint:disable */
/* eslint-disable */

export class BzipBlockDecoder {
    free(): void;
    [Symbol.dispose](): void;
    block_length(): number;
    crc(): number;
    decode(input: Uint8Array | number[], start_bit: number): number;
    end_bit(): number;
    constructor();
    output_len(): number;
}

export class BzipScanner {
    free(): void;
    [Symbol.dispose](): void;
    markers(): string;
    constructor();
    scan(bytes: Uint8Array | number[]): void;
}

/**
 * Decodes chunks from the middle of a raw deflate stream. Per chunk, JS writes the
 * compressed bytes to `input_ptr`, calls `speculate`, writes the 32 KiB before the chunk
 * to `window_ptr`, calls `decode` if the chunk did not start where the one before it
 * ended, hands `next_window` to the next chunk's worker, and copies the output that
 * `resolve` leaves at `head_ptr` and `tail_ptr`.
 */
export class ChunkInflater {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * CRC-32 of the resolved output.
     */
    crc32(): number;
    /**
     * Decode from bit `from` with the window known, or with none at the stream's start.
     * Fails on invalid data, also when a block continues past the input or the output
     * passes `limit`.
     */
    decode(first: boolean, from: number, stop: number, hint: number, limit: number): boolean;
    /**
     * Bit after the decoded blocks.
     */
    end(): number;
    head_len(): number;
    head_ptr(): number;
    input_ptr(len: number): number;
    /**
     * Whether the stream's final block was decoded.
     */
    last(): boolean;
    constructor();
    /**
     * Replace the window by the one after this chunk and return its pointer.
     */
    next_window(): number;
    output_len(): number;
    /**
     * Replace the markers by the window's bytes. Call after `next_window`.
     */
    resolve(): void;
    /**
     * Decode from the first plausible block start before bit `stop`, up to the first
     * block at or after it, without knowing the window. `hint` is the expected output.
     */
    speculate(stop: number, hint: number): boolean;
    /**
     * Bit where the decoded blocks start.
     */
    start(): number;
    tail_ptr(): number;
    window_ptr(): number;
}

/**
 * Zero-copy fast streaming decompressor for worker threads
 */
export class FastDecompressor {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Release linear memory allocated for output buffer immediately.
     */
    clear(): void;
    /**
     * Decompress raw deflate bytes directly into linear memory.
     * Returns raw pointer in Wasm memory to avoid intermediate copies.
     */
    decompress_deflate(compressed: Uint8Array | number[], uncompressed_size: number): number;
    /**
     * Decompress Gzip bytes directly into linear memory.
     */
    decompress_gzip(gz_bytes: Uint8Array | number[]): number;
    /**
     * Decode a dictionary-reset LZMA2 range into a reusable worker output window.
     */
    decompress_lzma2(compressed: Uint8Array | number[], dict_size: number, output_size: number): number;
    constructor();
    output_crc(offset: number, length: number): number;
    output_len(): number;
    output_ptr(): number;
}

/**
 * Resumable raw-deflate or gzip inflater with bounded Wasm memory: JS writes compressed
 * input into a small window and copies each filled output window out, so neither the
 * whole compressed entry nor its decoded output lives in linear memory. Uses sirocco's
 * table-driven decoder, about 17% faster than zlib-rs's streaming inflate in Wasm.
 */
export class InflateStream {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Tell the stream that no input follows. Returns false when it is cut off.
     */
    end_input(): boolean;
    /**
     * Pointer where JS writes the next `len` compressed bytes. Call only after `pump`
     * returned 0, which means the previous input was consumed.
     */
    input_ptr(len: number): number;
    /**
     * `gzip` selects a gzip file of one or more members; otherwise the input is raw deflate (ZIP method 8).
     */
    constructor(gzip: boolean, output_capacity: number);
    output_len(): number;
    output_ptr(): number;
    /**
     * Inflate pending input into the output window. Returns 0 when more input is
     * needed, 1 when the output window is full, and 2 at the end of the stream.
     */
    pump(): number;
    /**
     * Mark the output window as copied out. The decoder's history moves to the front
     * of the buffer, so the next window starts right after it.
     */
    reset_output(): void;
}

export class TarStream {
    free(): void;
    [Symbol.dispose](): void;
    feed(bytes: Uint8Array | number[]): void;
    finish(): number;
    constructor(begin: Function, chunk: Function, commit: Function, skipped: Function);
}

export class XzBlockDecoder {
    free(): void;
    [Symbol.dispose](): void;
    decode(input: Uint8Array | number[], check: number, unpadded: number, size: number): number;
    constructor();
    output_len(): number;
}

/**
 * Fast classifier for standalone files or buffers
 */
export function classify_log_name_or_content(name: string, sample: Uint8Array | number[]): string;

/**
 * CRC-32 of `bytes`, continuing from the CRC-32 of the bytes before them (0 at the start).
 */
export function crc32(bytes: Uint8Array | number[], previous: number): number;

export function extract_archive_stream(length: number, format: string, read: Function, begin: Function, chunk: Function, commit: Function, skipped: Function, on_manifest: Function): number;

/**
 * Returns a metadata-only LZMA2 plan, or undefined when the general decoder is required.
 */
export function inspect_sevenz(signature: Uint8Array | number[], tail: Uint8Array | number[], tail_offset: number, length: number): string | undefined;

export function inspect_tar_blob(length: number, read: Function): string;

export function inspect_xz_blob(length: number, read: Function): string | undefined;

export function sevenz_crc_combine(left: number, right: number, right_length: number): number;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_bzipblockdecoder_free: (a: number, b: number) => void;
    readonly __wbg_bzipscanner_free: (a: number, b: number) => void;
    readonly __wbg_chunkinflater_free: (a: number, b: number) => void;
    readonly __wbg_fastdecompressor_free: (a: number, b: number) => void;
    readonly __wbg_inflatestream_free: (a: number, b: number) => void;
    readonly __wbg_tarstream_free: (a: number, b: number) => void;
    readonly __wbg_xzblockdecoder_free: (a: number, b: number) => void;
    readonly bzipblockdecoder_block_length: (a: number) => number;
    readonly bzipblockdecoder_crc: (a: number) => number;
    readonly bzipblockdecoder_decode: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly bzipblockdecoder_end_bit: (a: number) => number;
    readonly bzipblockdecoder_new: () => number;
    readonly bzipblockdecoder_output_len: (a: number) => number;
    readonly bzipscanner_markers: (a: number) => [number, number];
    readonly bzipscanner_new: () => number;
    readonly bzipscanner_scan: (a: number, b: number, c: number) => void;
    readonly chunkinflater_crc32: (a: number) => number;
    readonly chunkinflater_decode: (a: number, b: number, c: number, d: number, e: number, f: number) => number;
    readonly chunkinflater_end: (a: number) => number;
    readonly chunkinflater_head_len: (a: number) => number;
    readonly chunkinflater_head_ptr: (a: number) => number;
    readonly chunkinflater_input_ptr: (a: number, b: number) => number;
    readonly chunkinflater_last: (a: number) => number;
    readonly chunkinflater_new: () => number;
    readonly chunkinflater_next_window: (a: number) => number;
    readonly chunkinflater_output_len: (a: number) => number;
    readonly chunkinflater_resolve: (a: number) => void;
    readonly chunkinflater_speculate: (a: number, b: number, c: number) => number;
    readonly chunkinflater_start: (a: number) => number;
    readonly chunkinflater_tail_ptr: (a: number) => number;
    readonly chunkinflater_window_ptr: (a: number) => number;
    readonly classify_log_name_or_content: (a: number, b: number, c: number, d: number) => [number, number];
    readonly crc32: (a: number, b: number, c: number) => number;
    readonly extract_archive_stream: (a: number, b: number, c: number, d: any, e: any, f: any, g: any, h: any, i: any) => [number, number, number];
    readonly fastdecompressor_clear: (a: number) => void;
    readonly fastdecompressor_decompress_deflate: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly fastdecompressor_decompress_gzip: (a: number, b: number, c: number) => [number, number, number];
    readonly fastdecompressor_decompress_lzma2: (a: number, b: number, c: number, d: number, e: number) => [number, number, number];
    readonly fastdecompressor_new: () => number;
    readonly fastdecompressor_output_crc: (a: number, b: number, c: number) => [number, number, number];
    readonly fastdecompressor_output_len: (a: number) => number;
    readonly fastdecompressor_output_ptr: (a: number) => number;
    readonly inflatestream_end_input: (a: number) => number;
    readonly inflatestream_input_ptr: (a: number, b: number) => number;
    readonly inflatestream_new: (a: number, b: number) => number;
    readonly inflatestream_output_len: (a: number) => number;
    readonly inflatestream_output_ptr: (a: number) => number;
    readonly inflatestream_pump: (a: number) => [number, number, number];
    readonly inflatestream_reset_output: (a: number) => void;
    readonly inspect_sevenz: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number];
    readonly inspect_tar_blob: (a: number, b: any) => [number, number, number, number];
    readonly inspect_xz_blob: (a: number, b: any) => [number, number, number, number];
    readonly sevenz_crc_combine: (a: number, b: number, c: number) => number;
    readonly tarstream_feed: (a: number, b: number, c: number) => [number, number];
    readonly tarstream_finish: (a: number) => [number, number, number];
    readonly tarstream_new: (a: any, b: any, c: any, d: any) => number;
    readonly xzblockdecoder_decode: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number];
    readonly xzblockdecoder_new: () => number;
    readonly xzblockdecoder_output_len: (a: number) => number;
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
