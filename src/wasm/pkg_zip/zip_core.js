/* @ts-self-types="./zip_core.d.ts" */

export class BzipBlockDecoder {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        BzipBlockDecoderFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_bzipblockdecoder_free(ptr, 0);
    }
    /**
     * @returns {number}
     */
    block_length() {
        const ret = wasm.bzipblockdecoder_block_length(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * @returns {number}
     */
    crc() {
        const ret = wasm.bzipblockdecoder_crc(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * @param {Uint8Array | number[]} input
     * @param {number} start_bit
     * @returns {number}
     */
    decode(input, start_bit) {
        const val2 = +start_bit;
        const ptr0 = passArray8ToWasm0(input, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.bzipblockdecoder_decode(this.__wbg_ptr, ptr0, len0, val2);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0] >>> 0;
    }
    /**
     * @returns {number}
     */
    end_bit() {
        const ret = wasm.bzipblockdecoder_end_bit(this.__wbg_ptr);
        return ret;
    }
    constructor() {
        const ret = wasm.bzipblockdecoder_new();
        this.__wbg_ptr = ret;
        BzipBlockDecoderFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
    /**
     * @returns {number}
     */
    output_len() {
        const ret = wasm.bzipblockdecoder_output_len(this.__wbg_ptr);
        return ret >>> 0;
    }
}
if (Symbol.dispose) BzipBlockDecoder.prototype[Symbol.dispose] = BzipBlockDecoder.prototype.free;

export class BzipScanner {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        BzipScannerFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_bzipscanner_free(ptr, 0);
    }
    /**
     * @returns {string}
     */
    markers() {
        let deferred1_0;
        let deferred1_1;
        try {
            const ret = wasm.bzipscanner_markers(this.__wbg_ptr);
            deferred1_0 = ret[0];
            deferred1_1 = ret[1];
            return getStringFromWasm0(ret[0], ret[1]);
        } finally {
            wasm.__wbindgen_free(deferred1_0, deferred1_1, 1);
        }
    }
    constructor() {
        const ret = wasm.bzipscanner_new();
        this.__wbg_ptr = ret;
        BzipScannerFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
    /**
     * @param {Uint8Array | number[]} bytes
     */
    scan(bytes) {
        const ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.bzipscanner_scan(this.__wbg_ptr, ptr0, len0);
    }
}
if (Symbol.dispose) BzipScanner.prototype[Symbol.dispose] = BzipScanner.prototype.free;

/**
 * Decodes chunks from the middle of a raw deflate stream. Per chunk, JS writes the
 * compressed bytes to `input_ptr`, calls `speculate`, writes the 32 KiB before the chunk
 * to `window_ptr`, calls `decode` if the chunk did not start where the one before it
 * ended, hands `next_window` to the next chunk's worker, and copies the output that
 * `resolve` leaves at `head_ptr` and `tail_ptr`.
 */
export class ChunkInflater {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        ChunkInflaterFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_chunkinflater_free(ptr, 0);
    }
    /**
     * CRC-32 of the resolved output.
     * @returns {number}
     */
    crc32() {
        const ret = wasm.chunkinflater_crc32(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * Decode from bit `from` with the window known, or with none at the stream's start.
     * Fails on invalid data, also when a block continues past the input or the output
     * passes `limit`.
     * @param {boolean} first
     * @param {number} from
     * @param {number} stop
     * @param {number} hint
     * @param {number} limit
     * @returns {boolean}
     */
    decode(first, from, stop, hint, limit) {
        const ret = wasm.chunkinflater_decode(this.__wbg_ptr, first, from, stop, hint, limit);
        return ret !== 0;
    }
    /**
     * Bit after the decoded blocks.
     * @returns {number}
     */
    end() {
        const ret = wasm.chunkinflater_end(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * @returns {number}
     */
    head_len() {
        const ret = wasm.chunkinflater_head_len(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * @returns {number}
     */
    head_ptr() {
        const ret = wasm.chunkinflater_head_ptr(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * @param {number} len
     * @returns {number}
     */
    input_ptr(len) {
        const ret = wasm.chunkinflater_input_ptr(this.__wbg_ptr, len);
        return ret >>> 0;
    }
    /**
     * Whether the stream's final block was decoded.
     * @returns {boolean}
     */
    last() {
        const ret = wasm.chunkinflater_last(this.__wbg_ptr);
        return ret !== 0;
    }
    constructor() {
        const ret = wasm.chunkinflater_new();
        this.__wbg_ptr = ret;
        ChunkInflaterFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
    /**
     * Replace the window by the one after this chunk and return its pointer.
     * @returns {number}
     */
    next_window() {
        const ret = wasm.chunkinflater_next_window(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * @returns {number}
     */
    output_len() {
        const ret = wasm.chunkinflater_output_len(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * Replace the markers by the window's bytes. Call after `next_window`.
     */
    resolve() {
        wasm.chunkinflater_resolve(this.__wbg_ptr);
    }
    /**
     * Decode from the first plausible block start before bit `stop`, up to the first
     * block at or after it, without knowing the window. `hint` is the expected output.
     * @param {number} stop
     * @param {number} hint
     * @returns {boolean}
     */
    speculate(stop, hint) {
        const ret = wasm.chunkinflater_speculate(this.__wbg_ptr, stop, hint);
        return ret !== 0;
    }
    /**
     * Bit where the decoded blocks start.
     * @returns {number}
     */
    start() {
        const ret = wasm.chunkinflater_start(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * @returns {number}
     */
    tail_ptr() {
        const ret = wasm.chunkinflater_tail_ptr(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * @returns {number}
     */
    window_ptr() {
        const ret = wasm.chunkinflater_window_ptr(this.__wbg_ptr);
        return ret >>> 0;
    }
}
if (Symbol.dispose) ChunkInflater.prototype[Symbol.dispose] = ChunkInflater.prototype.free;

/**
 * Zero-copy fast streaming decompressor for worker threads
 */
export class FastDecompressor {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        FastDecompressorFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_fastdecompressor_free(ptr, 0);
    }
    /**
     * Release linear memory allocated for output buffer immediately.
     */
    clear() {
        wasm.fastdecompressor_clear(this.__wbg_ptr);
    }
    /**
     * Decompress raw deflate bytes directly into linear memory.
     * Returns raw pointer in Wasm memory to avoid intermediate copies.
     * @param {Uint8Array | number[]} compressed
     * @param {number} uncompressed_size
     * @returns {number}
     */
    decompress_deflate(compressed, uncompressed_size) {
        const val2 = +uncompressed_size;
        const ptr0 = passArray8ToWasm0(compressed, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.fastdecompressor_decompress_deflate(this.__wbg_ptr, ptr0, len0, val2);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0] >>> 0;
    }
    /**
     * Decompress Gzip bytes directly into linear memory.
     * @param {Uint8Array | number[]} gz_bytes
     * @returns {number}
     */
    decompress_gzip(gz_bytes) {
        const ptr0 = passArray8ToWasm0(gz_bytes, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.fastdecompressor_decompress_gzip(this.__wbg_ptr, ptr0, len0);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0] >>> 0;
    }
    /**
     * Decode a dictionary-reset LZMA2 range into a reusable worker output window.
     * @param {Uint8Array | number[]} compressed
     * @param {number} dict_size
     * @param {number} output_size
     * @returns {number}
     */
    decompress_lzma2(compressed, dict_size, output_size) {
        const val2 = +dict_size;
        const val3 = +output_size;
        const ptr0 = passArray8ToWasm0(compressed, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.fastdecompressor_decompress_lzma2(this.__wbg_ptr, ptr0, len0, val2, val3);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0] >>> 0;
    }
    constructor() {
        const ret = wasm.fastdecompressor_new();
        this.__wbg_ptr = ret;
        FastDecompressorFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
    /**
     * @param {number} offset
     * @param {number} length
     * @returns {number}
     */
    output_crc(offset, length) {
        const ret = wasm.fastdecompressor_output_crc(this.__wbg_ptr, offset, length);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0] >>> 0;
    }
    /**
     * @returns {number}
     */
    output_len() {
        const ret = wasm.fastdecompressor_output_len(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * @returns {number}
     */
    output_ptr() {
        const ret = wasm.fastdecompressor_output_ptr(this.__wbg_ptr);
        return ret >>> 0;
    }
}
if (Symbol.dispose) FastDecompressor.prototype[Symbol.dispose] = FastDecompressor.prototype.free;

/**
 * Resumable raw-deflate or gzip inflater with bounded Wasm memory: JS writes compressed
 * input into a small window and copies each filled output window out, so neither the
 * whole compressed entry nor its decoded output lives in linear memory. Uses sirocco's
 * table-driven decoder, about 17% faster than zlib-rs's streaming inflate in Wasm.
 */
export class InflateStream {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        InflateStreamFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_inflatestream_free(ptr, 0);
    }
    /**
     * Tell the stream that no input follows. Returns false when it is cut off.
     * @returns {boolean}
     */
    end_input() {
        const ret = wasm.inflatestream_end_input(this.__wbg_ptr);
        return ret !== 0;
    }
    /**
     * Pointer where JS writes the next `len` compressed bytes. Call only after `pump`
     * returned 0, which means the previous input was consumed.
     * @param {number} len
     * @returns {number}
     */
    input_ptr(len) {
        const ret = wasm.inflatestream_input_ptr(this.__wbg_ptr, len);
        return ret >>> 0;
    }
    /**
     * `gzip` selects a gzip file of one or more members; otherwise the input is raw deflate (ZIP method 8).
     * @param {boolean} gzip
     * @param {number} output_capacity
     */
    constructor(gzip, output_capacity) {
        const ret = wasm.inflatestream_new(gzip, output_capacity);
        this.__wbg_ptr = ret;
        InflateStreamFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
    /**
     * @returns {number}
     */
    output_len() {
        const ret = wasm.inflatestream_output_len(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * @returns {number}
     */
    output_ptr() {
        const ret = wasm.inflatestream_output_ptr(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * Inflate pending input into the output window. Returns 0 when more input is
     * needed, 1 when the output window is full, and 2 at the end of the stream.
     * @returns {number}
     */
    pump() {
        const ret = wasm.inflatestream_pump(this.__wbg_ptr);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0];
    }
    /**
     * Mark the output window as copied out. The decoder's history moves to the front
     * of the buffer, so the next window starts right after it.
     */
    reset_output() {
        wasm.inflatestream_reset_output(this.__wbg_ptr);
    }
}
if (Symbol.dispose) InflateStream.prototype[Symbol.dispose] = InflateStream.prototype.free;

export class TarStream {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        TarStreamFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_tarstream_free(ptr, 0);
    }
    /**
     * @param {Uint8Array | number[]} bytes
     */
    feed(bytes) {
        const ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.tarstream_feed(this.__wbg_ptr, ptr0, len0);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * @returns {number}
     */
    finish() {
        const ret = wasm.tarstream_finish(this.__wbg_ptr);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0];
    }
    /**
     * @param {Function} begin
     * @param {Function} chunk
     * @param {Function} commit
     * @param {Function} skipped
     */
    constructor(begin, chunk, commit, skipped) {
        const ret = wasm.tarstream_new(begin, chunk, commit, skipped);
        this.__wbg_ptr = ret;
        TarStreamFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
}
if (Symbol.dispose) TarStream.prototype[Symbol.dispose] = TarStream.prototype.free;

export class XzBlockDecoder {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        XzBlockDecoderFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_xzblockdecoder_free(ptr, 0);
    }
    /**
     * @param {Uint8Array | number[]} input
     * @param {number} check
     * @param {number} unpadded
     * @param {number} size
     * @returns {number}
     */
    decode(input, check, unpadded, size) {
        const val2 = +check;
        const val3 = +unpadded;
        const val4 = +size;
        const ptr0 = passArray8ToWasm0(input, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.xzblockdecoder_decode(this.__wbg_ptr, ptr0, len0, val2, val3, val4);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0] >>> 0;
    }
    constructor() {
        const ret = wasm.xzblockdecoder_new();
        this.__wbg_ptr = ret;
        XzBlockDecoderFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
    /**
     * @returns {number}
     */
    output_len() {
        const ret = wasm.xzblockdecoder_output_len(this.__wbg_ptr);
        return ret >>> 0;
    }
}
if (Symbol.dispose) XzBlockDecoder.prototype[Symbol.dispose] = XzBlockDecoder.prototype.free;

/**
 * Fast classifier for standalone files or buffers
 * @param {string} name
 * @param {Uint8Array | number[]} sample
 * @returns {string}
 */
export function classify_log_name_or_content(name, sample) {
    let deferred3_0;
    let deferred3_1;
    try {
        let ptr0, len0, ptr1, len1;
        try {
            ptr0 = passStringToWasm0(name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            len0 = WASM_VECTOR_LEN;
            ptr1 = passArray8ToWasm0(sample, wasm.__wbindgen_malloc);
            len1 = WASM_VECTOR_LEN;
        } catch (e) {
            if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 1, 1); }
            if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 1, 1); }
            throw e;
        }
        const ret = wasm.classify_log_name_or_content(ptr0, len0, ptr1, len1);
        deferred3_0 = ret[0];
        deferred3_1 = ret[1];
        return getStringFromWasm0(ret[0], ret[1]);
    } finally {
        wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
    }
}

/**
 * CRC-32 of `bytes`, continuing from the CRC-32 of the bytes before them (0 at the start).
 * @param {Uint8Array | number[]} bytes
 * @param {number} previous
 * @returns {number}
 */
export function crc32(bytes, previous) {
    const val2 = +previous;
    const ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.crc32(ptr0, len0, val2);
    return ret >>> 0;
}

/**
 * @param {number} length
 * @param {string} format
 * @param {Function} read
 * @param {Function} begin
 * @param {Function} chunk
 * @param {Function} commit
 * @param {Function} skipped
 * @param {Function} on_manifest
 * @returns {number}
 */
export function extract_archive_stream(length, format, read, begin, chunk, commit, skipped, on_manifest) {
    const val2 = +length;
    const ptr0 = passStringToWasm0(format, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.extract_archive_stream(val2, ptr0, len0, read, begin, chunk, commit, skipped, on_manifest);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0];
}

/**
 * Returns a metadata-only LZMA2 plan, or undefined when the general decoder is required.
 * @param {Uint8Array | number[]} signature
 * @param {Uint8Array | number[]} tail
 * @param {number} tail_offset
 * @param {number} length
 * @returns {string | undefined}
 */
export function inspect_sevenz(signature, tail, tail_offset, length) {
    const val3 = +tail_offset;
    const val4 = +length;
    let ptr0, len0, ptr1, len1;
    try {
        ptr0 = passArray8ToWasm0(signature, wasm.__wbindgen_malloc);
        len0 = WASM_VECTOR_LEN;
        ptr1 = passArray8ToWasm0(tail, wasm.__wbindgen_malloc);
        len1 = WASM_VECTOR_LEN;
    } catch (e) {
        if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 1, 1); }
        if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 1, 1); }
        throw e;
    }
    const ret = wasm.inspect_sevenz(ptr0, len0, ptr1, len1, val3, val4);
    let v5;
    if (ret[0] !== 0) {
        v5 = getStringFromWasm0(ret[0], ret[1]);
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
    }
    return v5;
}

/**
 * @param {number} length
 * @param {Function} read
 * @returns {string}
 */
export function inspect_tar_blob(length, read) {
    let deferred2_0;
    let deferred2_1;
    try {
        const ret = wasm.inspect_tar_blob(length, read);
        var ptr1 = ret[0];
        var len1 = ret[1];
        if (ret[3]) {
            ptr1 = 0; len1 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred2_0 = ptr1;
        deferred2_1 = len1;
        return getStringFromWasm0(ptr1, len1);
    } finally {
        wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
    }
}

/**
 * @param {number} length
 * @param {Function} read
 * @returns {string | undefined}
 */
export function inspect_xz_blob(length, read) {
    const ret = wasm.inspect_xz_blob(length, read);
    if (ret[3]) {
        throw takeFromExternrefTable0(ret[2]);
    }
    let v1;
    if (ret[0] !== 0) {
        v1 = getStringFromWasm0(ret[0], ret[1]);
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
    }
    return v1;
}

/**
 * @param {number} left
 * @param {number} right
 * @param {number} right_length
 * @returns {number}
 */
export function sevenz_crc_combine(left, right, right_length) {
    const ret = wasm.sevenz_crc_combine(left, right, right_length);
    return ret >>> 0;
}
function __wbg_get_imports() {
    const import0 = {
        __proto__: null,
        __wbg___wbindgen_string_get_7ce8eee7fd327545: function(arg0, arg1) {
            const obj = arg1;
            const ret = typeof(obj) === 'string' ? obj : undefined;
            var ptr1 = isLikeNone(ret) ? 0 : passStringToWasm0(ret, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            var len1 = WASM_VECTOR_LEN;
            getDataViewMemory0().setInt32((arg0 >>> 0) + 4 * 1, len1, true);
            getDataViewMemory0().setInt32((arg0 >>> 0) + 4 * 0, ptr1, true);
        },
        __wbg___wbindgen_throw_4c88d8bf264fd984: function(arg0, arg1) {
            throw new Error(getStringFromWasm0(arg0, arg1));
        },
        __wbg_call_275b78b3b6520b92: function() { return handleError(function (arg0, arg1, arg2, arg3, arg4) {
            const ret = arg0.call(arg1, arg2, arg3, arg4);
            return ret;
        }, arguments); },
        __wbg_call_40b008ba32f73991: function() { return handleError(function (arg0, arg1) {
            const ret = arg0.call(arg1);
            return ret;
        }, arguments); },
        __wbg_call_a410eb4b59ed5965: function() { return handleError(function (arg0, arg1, arg2) {
            const ret = arg0.call(arg1, arg2);
            return ret;
        }, arguments); },
        __wbg_call_fc92fee6137d452d: function() { return handleError(function (arg0, arg1, arg2, arg3) {
            const ret = arg0.call(arg1, arg2, arg3);
            return ret;
        }, arguments); },
        __wbindgen_generic_0000000000000001: function(arg0) {
            // Cast intrinsic for `F64 -> Externref`.
            const ret = arg0;
            return ret;
        },
        __wbindgen_generic_0000000000000002: function(arg0, arg1) {
            // Cast intrinsic for `Ref(String) -> Externref`.
            const ret = getStringFromWasm0(arg0, arg1);
            return ret;
        },
        __wbindgen_init_externref_table: function() {
            const table = wasm.__wbindgen_externrefs;
            table.set(0, undefined);
            table.set(1024, undefined);
            table.set(1025, null);
            table.set(1026, true);
            table.set(1027, false);
        },
    };
    return {
        __proto__: null,
        "./zip_core_bg.js": import0,
    };
}

const BzipBlockDecoderFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_bzipblockdecoder_free(ptr, 1));
const BzipScannerFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_bzipscanner_free(ptr, 1));
const ChunkInflaterFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_chunkinflater_free(ptr, 1));
const FastDecompressorFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_fastdecompressor_free(ptr, 1));
const InflateStreamFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_inflatestream_free(ptr, 1));
const TarStreamFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_tarstream_free(ptr, 1));
const XzBlockDecoderFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_xzblockdecoder_free(ptr, 1));

function addToExternrefTable0(obj) {
    const idx = wasm.__externref_table_alloc();
    wasm.__wbindgen_externrefs.set(idx, obj);
    return idx;
}

let cachedDataViewMemory0 = null;
function getDataViewMemory0() {
    if (cachedDataViewMemory0 === null || cachedDataViewMemory0.buffer.detached === true || (cachedDataViewMemory0.buffer.detached === undefined && cachedDataViewMemory0.buffer !== wasm.memory.buffer)) {
        cachedDataViewMemory0 = new DataView(wasm.memory.buffer);
    }
    return cachedDataViewMemory0;
}

function getStringFromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return decodeText(getUint8ArrayMemory0().subarray(ptr, ptr + len));
}

let cachedUint8ArrayMemory0 = null;
function getUint8ArrayMemory0() {
    if (cachedUint8ArrayMemory0 === null || cachedUint8ArrayMemory0.byteLength === 0) {
        cachedUint8ArrayMemory0 = new Uint8Array(wasm.memory.buffer);
    }
    return cachedUint8ArrayMemory0;
}

function handleError(f, args) {
    try {
        return f.apply(this, args);
    } catch (e) {
        const idx = addToExternrefTable0(e);
        wasm.__wbindgen_exn_store(idx);
    }
}

function isLikeNone(x) {
    return x === undefined || x === null;
}

function passArray8ToWasm0(arg, malloc) {
    const ptr = malloc(arg.length * 1, 1) >>> 0;
    getUint8ArrayMemory0().set(arg, ptr / 1);
    WASM_VECTOR_LEN = arg.length;
    return ptr;
}

function passStringToWasm0(arg, malloc, realloc) {
    if (realloc === undefined) {
        const buf = cachedTextEncoder.encode(arg);
        const ptr = malloc(buf.length, 1) >>> 0;
        getUint8ArrayMemory0().subarray(ptr, ptr + buf.length).set(buf);
        WASM_VECTOR_LEN = buf.length;
        return ptr;
    }

    let len = arg.length;
    let ptr = malloc(len, 1) >>> 0;

    const mem = getUint8ArrayMemory0();

    let offset = 0;

    for (; offset < len; offset++) {
        const code = arg.charCodeAt(offset);
        if (code > 0x7F) break;
        mem[ptr + offset] = code;
    }
    if (offset !== len) {
        if (offset !== 0) {
            arg = arg.slice(offset);
        }
        ptr = realloc(ptr, len, len = offset + arg.length * 3, 1) >>> 0;
        const view = getUint8ArrayMemory0().subarray(ptr + offset, ptr + len);
        const ret = cachedTextEncoder.encodeInto(arg, view);

        offset += ret.written;
        ptr = realloc(ptr, len, offset, 1) >>> 0;
    }

    WASM_VECTOR_LEN = offset;
    return ptr;
}

function takeFromExternrefTable0(idx) {
    const value = wasm.__wbindgen_externrefs.get(idx);
    wasm.__externref_table_dealloc(idx);
    return value;
}

let cachedTextDecoder = new TextDecoder('utf-8', { ignoreBOM: true });
cachedTextDecoder.decode();
const MAX_SAFARI_DECODE_BYTES = 2146435072;
let numBytesDecoded = 0;
function decodeText(bytes) {
    numBytesDecoded += bytes.length;
    if (numBytesDecoded >= MAX_SAFARI_DECODE_BYTES) {
        cachedTextDecoder = new TextDecoder('utf-8', { ignoreBOM: true });
        cachedTextDecoder.decode();
        numBytesDecoded = bytes.length;
    }
    return cachedTextDecoder.decode(bytes);
}

const cachedTextEncoder = new TextEncoder();

if (!('encodeInto' in cachedTextEncoder)) {
    cachedTextEncoder.encodeInto = function (arg, view) {
        const buf = cachedTextEncoder.encode(arg);
        view.set(buf);
        return {
            read: arg.length,
            written: buf.length
        };
    };
}

let WASM_VECTOR_LEN = 0;

let wasmModule, wasmInstance, wasm;
function __wbg_finalize_init(instance, module) {
    wasmInstance = instance;
    wasm = instance.exports;
    wasmModule = module;
    cachedDataViewMemory0 = null;
    cachedUint8ArrayMemory0 = null;
    wasm.__wbindgen_start();
    return wasm;
}

async function __wbg_load(module, imports) {
    if (typeof Response === 'function' && module instanceof Response) {
        if (!module.ok) {
            throw new Error(`failed to fetch Wasm: ${module.status} ${module.statusText} fetching '${module.url}'`);
        }

        if (typeof WebAssembly.instantiateStreaming === 'function') {
            try {
                return await WebAssembly.instantiateStreaming(module, imports);
            } catch (e) {
                const validResponse = expectedResponseType(module.type);

                if (validResponse && module.headers.get('Content-Type') !== 'application/wasm') {
                    console.warn("`WebAssembly.instantiateStreaming` failed because your server does not serve Wasm with `application/wasm` MIME type. Falling back to `WebAssembly.instantiate` which is slower. Original error:\n", e);

                } else { throw e; }
            }
        }

        const bytes = await module.arrayBuffer();
        return await WebAssembly.instantiate(bytes, imports);
    } else {
        const instance = await WebAssembly.instantiate(module, imports);

        if (instance instanceof WebAssembly.Instance) {
            return { instance, module };
        } else {
            return instance;
        }
    }

    function expectedResponseType(type) {
        switch (type) {
            case 'basic': case 'cors': case 'default': return true;
        }
        return false;
    }
}

function initSync(module) {
    if (wasm !== undefined) return wasm;


    if (module !== undefined) {
        if (Object.getPrototypeOf(module) === Object.prototype) {
            ({module} = module)
        } else {
            console.warn('using deprecated parameters for `initSync()`; pass a single object instead')
        }
    }

    const imports = __wbg_get_imports();
    if (!(module instanceof WebAssembly.Module)) {
        module = new WebAssembly.Module(module);
    }
    const instance = new WebAssembly.Instance(module, imports);
    return __wbg_finalize_init(instance, module);
}

let __wbg_init_promise;
async function __wbg_init(module_or_path) {
    if (wasm !== undefined) return wasm;
    if (__wbg_init_promise === undefined) {
        __wbg_init_promise = __wbg_init_once(module_or_path);
        __wbg_init_promise.catch(() => { __wbg_init_promise = undefined; });
    }
    return __wbg_init_promise;
}

async function __wbg_init_once(module_or_path) {

    if (module_or_path !== undefined) {
        if (Object.getPrototypeOf(module_or_path) === Object.prototype) {
            ({module_or_path} = module_or_path)
        } else {
            console.warn('using deprecated parameters for the initialization function; pass a single object instead')
        }
    }

    if (module_or_path === undefined) {
        throw new Error('zip_core: pass WebAssembly.Module or bytes (embedded wasm)');
    }
    const imports = __wbg_get_imports();

    if (typeof module_or_path === 'string' || (typeof Request === 'function' && module_or_path instanceof Request) || (typeof URL === 'function' && module_or_path instanceof URL)) {
        module_or_path = fetch(module_or_path);
    }

    const { instance, module } = await __wbg_load(await module_or_path, imports);

    return __wbg_finalize_init(instance, module);
}

export { initSync, __wbg_init as default };
