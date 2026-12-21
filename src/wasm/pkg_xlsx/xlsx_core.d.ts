/* tslint:disable */
/* eslint-disable */

export class XlsxWriter {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Adds a choice to the column at `index`.
     */
    add_choice(index: number, text: string, style: number): void;
    /**
     * Starts a block of rows at `first_row`; columns are added next, left to right from A.
     */
    begin_rows(first_row: number, has_height: boolean): void;
    /**
     * CRC-32 of the first `len` input bytes, for an entry stored uncompressed.
     */
    checksum(len: number): number;
    /**
     * A column of repeated values: each row holds an index into the choices.
     */
    choice_column(): void;
    /**
     * Marks the output as copied out.
     */
    clear_out(): void;
    crc(): number;
    /**
     * Ends the entry: `crc` and `size` describe it, and the next write starts another.
     */
    end_entry(): void;
    /**
     * Pointer where JS writes up to `len` bytes for `write`, `write_rows` or `checksum`.
     */
    input_ptr(len: number): number;
    constructor();
    number_column(style: number): void;
    out_len(): number;
    out_ptr(): number;
    size(): number;
    text_column(style: number): void;
    /**
     * Appends the first `len` input bytes to the entry as they are.
     */
    write(len: number): void;
    /**
     * Writes `count` rows from the input: one little-endian f64 per row height, number and
     * choice cell in row order (NaN leaves the cell blank), then every text cell in row
     * order, each ended by a NUL.
     */
    write_rows(count: number, text_len: number): void;
}

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_xlsxwriter_free: (a: number, b: number) => void;
    readonly xlsxwriter_add_choice: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly xlsxwriter_begin_rows: (a: number, b: number, c: number) => void;
    readonly xlsxwriter_checksum: (a: number, b: number) => number;
    readonly xlsxwriter_choice_column: (a: number) => void;
    readonly xlsxwriter_clear_out: (a: number) => void;
    readonly xlsxwriter_crc: (a: number) => number;
    readonly xlsxwriter_end_entry: (a: number) => void;
    readonly xlsxwriter_input_ptr: (a: number, b: number) => number;
    readonly xlsxwriter_new: () => number;
    readonly xlsxwriter_number_column: (a: number, b: number) => void;
    readonly xlsxwriter_out_len: (a: number) => number;
    readonly xlsxwriter_out_ptr: (a: number) => number;
    readonly xlsxwriter_size: (a: number) => number;
    readonly xlsxwriter_text_column: (a: number, b: number) => void;
    readonly xlsxwriter_write: (a: number, b: number) => void;
    readonly xlsxwriter_write_rows: (a: number, b: number, c: number) => void;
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
