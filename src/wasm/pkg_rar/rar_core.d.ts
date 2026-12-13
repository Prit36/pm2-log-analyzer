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
}

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_rarextractor_free: (a: number, b: number) => void;
    readonly rarextractor_extract: (a: number, b: number, c: any) => [number, number, number];
    readonly rarextractor_manifest: (a: number) => [number, number];
    readonly rarextractor_new: (a: number, b: any) => [number, number, number];
    readonly rarextractor_skip: (a: number, b: number) => [number, number];
    readonly rarextractor_solid: (a: number) => number;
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
