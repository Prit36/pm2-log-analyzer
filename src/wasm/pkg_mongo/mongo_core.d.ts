/* tslint:disable */
/* eslint-disable */

export class MongoEngine {
    free(): void;
    [Symbol.dispose](): void;
    clear(): void;
    /**
     * One shape, collection, client, user or index within the filters, as JSON.
     */
    detail(op: string, issue: string, min_duration_ms: number, collection: string, search: string, user: string, client: string, date: string, kind: string, key: string): string;
    /**
     * Encode shard data into compact transferable byte array for web worker messaging
     */
    encode_shard(): Uint8Array;
    /**
     * Finish shard (flush carry). Call after all feeds.
     */
    end_shard(): void;
    /**
     * Parse `len` bytes previously written at ingest_ptr; `abs_off` is file offset of those bytes.
     */
    feed(len: number, abs_off: number): number;
    /**
     * Grow ingest window to `len` bytes; returns pointer into Wasm memory for JS writes.
     */
    ingest_ptr(len: number): number;
    /**
     * The raw log line of a query (`"query"`) or event (`"event"`), as JSON.
     */
    log_line(kind: string, index: number): string;
    /**
     * Merge another MongoEngine into this one
     */
    merge(other: MongoEngine): void;
    /**
     * Merge shard byte array directly into this engine
     */
    merge_shard_bytes(data: Uint8Array | number[]): void;
    constructor();
    /**
     * The dashboard report for the queries that pass the filters, as JSON.
     */
    reaggregate(op: string, issue: string, min_duration_ms: number, collection: string, search: string, user: string, client: string, date: string, order: string): string;
    slow_query_count(): number;
    total_lines(): number;
    /**
     * What a user did in time order, one page of it, as JSON.
     */
    user_log(op: string, issue: string, min_duration_ms: number, collection: string, search: string, user: string, client: string, date: string, name: string, kind: string, oldest_first: boolean, offset: number, limit: number): string;
}

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_mongoengine_free: (a: number, b: number) => void;
    readonly mongoengine_clear: (a: number) => void;
    readonly mongoengine_detail: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number, o: number, p: number, q: number, r: number, s: number, t: number) => [number, number];
    readonly mongoengine_encode_shard: (a: number) => [number, number];
    readonly mongoengine_end_shard: (a: number) => void;
    readonly mongoengine_feed: (a: number, b: number, c: number) => number;
    readonly mongoengine_ingest_ptr: (a: number, b: number) => number;
    readonly mongoengine_log_line: (a: number, b: number, c: number, d: number) => [number, number];
    readonly mongoengine_merge: (a: number, b: number) => void;
    readonly mongoengine_merge_shard_bytes: (a: number, b: number, c: number) => void;
    readonly mongoengine_new: () => number;
    readonly mongoengine_reaggregate: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number, o: number, p: number, q: number, r: number) => [number, number];
    readonly mongoengine_slow_query_count: (a: number) => number;
    readonly mongoengine_total_lines: (a: number) => number;
    readonly mongoengine_user_log: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number, o: number, p: number, q: number, r: number, s: number, t: number, u: number, v: number, w: number) => [number, number];
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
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
