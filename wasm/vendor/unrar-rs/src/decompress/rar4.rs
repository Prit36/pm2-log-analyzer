//! RAR4 (v29) LZ decompressor.
//!
//! Implements the Unpack29 algorithm used by RAR 3.x/4.x archives.
//!
//! Symbol interpretation (LD table, 299 symbols):
//! - 0-255: literal bytes
//! - 256: end of block
//! - 257: VM filter code (only recognized standard filters are applied)
//! - 258: repeat previous match (`last_length`, `dist_cache[0]`)
//! - 259-262: repeat distance cache references (new length from RD table)
//! - 263-270: short distance matches (length=2)
//! - 271-298: inline length codes with extra bits (distance from DD/LDD tables)

use std::io::Write;

use super::lz::bitstream::{BitRead, BitReader, LzSpan, StreamingBitReader};
use super::lz::block_reader::{BitCursor, cursor_read_bits, cursor_refill};
use super::lz::huffman::HuffmanTable;
use super::lz::window::Window;
use crate::error::{RarError, RarResult};
use ppmd_turbo::{
    ErrorKind as PpmErrorKind, Params as PpmParams, RarPpmd, RarStatus, Symbol as PpmSymbol,
};

/// Coder initialization bytes at the start of a PPMd block.
const PPM_INIT_BYTES: usize = 4;

/// The input for one [`RarPpmd`] step: the reader's own buffered bytes from
/// the cursor, lent in place ([`BitRead::byte_span`]), and whether they run
/// to the end of the packed data.
///
/// The decoder keeps no input between calls, so a call that is not the last
/// must be offered a whole symbol's worth of bytes; this asks the reader for
/// that plus the block's init bytes, which a streaming reader meets by
/// gathering the end of one fill with the start of the next. The caller
/// commits what the step consumed with [`BitRead::consume_byte_span`], so
/// the reader ends exactly where the coder stopped.
///
/// RAR3 PPMd data starts on a byte boundary: the reader is byte-aligned
/// before the block header and every header field after the PPM flag bit
/// fills out whole bytes.
#[inline]
fn ppm_input<'r, R: BitRead>(reader: &'r mut R, ppm: &RarPpmd) -> RarResult<(&'r [u8], bool)> {
    match reader.byte_span(ppm.max_input_per_symbol() + PPM_INIT_BYTES)? {
        Some(span) => Ok(span),
        None => Err(RarError::CorruptArchive {
            detail: "RAR4: PPMd data is not byte-aligned".into(),
        }),
    }
}

/// Reads one model symbol, as `SafePPMDecodeChar` does for the command
/// bytes after an escape. `Ok(None)` is unrar's `-1`: the model's end
/// marker, which the caller answers with CleanUp. `symbols` counts the
/// symbols decoded since the block started, as the decoder does.
fn ppm_symbol<R: BitRead>(
    ppm: &mut RarPpmd,
    symbols: &mut u64,
    reader: &mut R,
    output_size: u64,
) -> RarResult<Option<u8>> {
    loop {
        let (input, input_is_last) = ppm_input(reader, ppm)?;
        let offered = input.len();
        match ppm.next_symbol(input, input_is_last) {
            Ok((consumed, symbol)) => {
                reader.consume_byte_span(consumed);
                match symbol {
                    PpmSymbol::Byte(byte) => {
                        *symbols += 1;
                        return Ok(Some(byte));
                    }
                    PpmSymbol::ModelEnd => return Ok(None),
                    // Only the block's init bytes went; go again with the
                    // symbol's worth `ppm_input` offers after them.
                    PpmSymbol::NeedInput if consumed != 0 => {}
                    PpmSymbol::NeedInput => {
                        return Err(RarError::CorruptArchive {
                            detail: format!(
                                "RAR4: PPMd decode stalled at output offset {output_size}"
                            ),
                        });
                    }
                }
            }
            Err(err) => {
                ppm_fault(ppm, err, output_size)?;
                reader.consume_byte_span(offered);
                return Ok(None);
            }
        }
    }
}

/// Sorts a [`RarPpmd`] error for `Unpack29`.
///
/// `Ok(())` is unrar's `-1` from `DecodeChar`: the model's end marker met on
/// the zeros the coder reads past the last input, which the decoder reports
/// as truncation while the padding is within its allowance. The coder then
/// took the whole input it was offered.
///
/// Past the allowance it is the error a stream running on into invented
/// zeros has always raised; see [`PPM_MAX_ZERO_BYTES_PAST_EOF`]. Everything
/// else is [`ppm_error`].
#[cold]
fn ppm_fault(ppm: &RarPpmd, err: ppmd_turbo::Error, output_size: u64) -> RarResult<()> {
    if !matches!(err.kind, PpmErrorKind::Truncated) {
        return Err(ppm_error(err));
    }
    let padding = ppm.padding_used();
    if padding <= PPM_MAX_ZERO_BYTES_PAST_EOF {
        return Ok(());
    }
    Err(RarError::CorruptArchive {
        detail: format!(
            "RAR4 PPMd stream ran {padding} bytes past the end of the packed data \
             at output offset {output_size}"
        ),
    })
}

/// A PPMd model refused for its memory is a resource limit; any other model
/// or coder fault is a corrupt archive. Converted here rather than through
/// `From`, so `ppmd-turbo` stays out of the public API.
#[cold]
fn ppm_error(err: ppmd_turbo::Error) -> RarError {
    match err.kind {
        PpmErrorKind::MemoryLimit { .. } | PpmErrorKind::AllocationFailed { .. } => {
            RarError::ResourceLimit {
                detail: format!("RAR4: {err}"),
            }
        }
        _ => RarError::CorruptArchive {
            detail: format!("RAR4: {err}"),
        },
    }
}

/// A PPMd decoder with RAR's padding allowance.
fn new_ppm() -> RarPpmd {
    let mut ppm = RarPpmd::new();
    ppm.set_padding_allowance(PPM_MAX_ZERO_BYTES_PAST_EOF);
    ppm
}

/// RAR4 Huffman table sizes.
const NC: usize = 299; // Literal/Length codes
const DC: usize = 60; // Distance codes
const LDC: usize = 17; // Low distance codes
const RC: usize = 28; // Repeat/Length codes
const BC: usize = 20; // Bit length codes

/// Total symbols across all tables (for delta encoding persistence).
const HUFF_TABLE_SIZE: usize = NC + DC + LDC + RC;

/// Length decode base values (28 entries).
const LDECODE: [u16; 28] = [
    0, 1, 2, 3, 4, 5, 6, 7, 8, 10, 12, 14, 16, 20, 24, 28, 32, 40, 48, 56, 64, 80, 96, 112, 128,
    160, 192, 224,
];

/// Length extra bits (28 entries).
const LBITS: [u8; 28] = [
    0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5,
];

/// Short distance decode base values (8 entries, for symbols 263-270).
const SDDECODE: [u16; 8] = [0, 4, 8, 16, 32, 64, 128, 192];

/// Short distance extra bits.
const SDBITS: [u8; 8] = [2, 2, 3, 4, 5, 6, 6, 6];

/// DBitLengthCounts for building DDecode/DBits tables.
const DBIT_LENGTH_COUNTS: [usize; 19] = [4, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 14, 0, 12];

/// Low distance repeat count.
const LOW_DIST_REP_COUNT: usize = 16;

const VM_MEM_SIZE: usize = 0x40000;
/// `VM_MEMMASK` (rarvm.hpp:5). The VM reports `FilteredDataSize` as
/// `InitR[4] & VM_MEMMASK` (rarvm.cpp:29-30), so a filter covering exactly
/// `VM_MEM_SIZE` bytes emits nothing at all.
const VM_MEM_MASK: usize = VM_MEM_SIZE - 1;
const MAX3_UNPACK_FILTERS: usize = 8192;
const MAX3_UNPACK_CHANNELS: u32 = 1024;
const MAX3_INC_LZ_MATCH: usize = 0x104;

/// Maximum number of bytes to accumulate before flushing decoded output.
const UNPACK_MAX_WRITE: usize = 0x400000;

/// Zero bytes the PPMd range decoder may be fed past the end of the input
/// before the member is called corrupt.
///
/// The range decoder is fed zeros past the end of its input (the range-coder
/// convention), which keeps the decoder producing plausible symbols forever;
/// unrar tolerates a single such byte at the tail of a well-formed member.
/// The allowance here is deliberately far above that — the range coder carries
/// four bytes of lookahead and normalization can pull a few more while the
/// last real symbols drain — because the point is only to make an endless
/// stream of invented input terminate, not to police the tail byte-exactly.
const PPM_MAX_ZERO_BYTES_PAST_EOF: u32 = 64;

/// Consecutive `esc,3` (VM code) escapes that may pass without the PPMd loop
/// emitting a single output byte.
///
/// Sized to the queued-filter ceiling: a legitimate stream cannot stack more
/// than `MAX3_UNPACK_FILTERS` filters at one output position without
/// `add_vm_code` rejecting it first, so this can only fire on a stream that is
/// producing VM escapes and nothing else.
const PPM_MAX_ZERO_OUTPUT_VM_ESCAPES: usize = MAX3_UNPACK_FILTERS;

/// Stall detector for the three outer decode loops in this file.
///
/// Those loops are `while output_size < self.decode_limit()` around one full
/// `decode_lz_symbols` / `decode_ppm_symbols` round, guarded only by
/// `reader.bits_remaining() < 1`. At EOF `bits_remaining()` can stay non-zero
/// on a stale accumulator while the inner round returns immediately without
/// consuming a bit or emitting a byte — the round is deterministic, so the
/// loop then repeats it forever. That is fuzz reproducers `timeout-3b5f5167`,
/// `timeout-7cbe702a` and `timeout-93aa06f4`, whose profile is ~68% inside
/// `bits_remaining -> refill -> refill_slow`.
///
/// The check is per *round*, not per symbol: an iteration of those loops
/// already decodes up to a flush threshold's worth of output and calls
/// `bits_remaining()` and `unflushed_bytes()`, so two `u64` compares alongside
/// are not measurable. Nothing is added inside `decode_lz_symbols` or
/// `decode_ppm_symbols`.
struct Rar4RoundProgress {
    output_size: u64,
    input_bit: usize,
    stalled: u32,
}

impl Rar4RoundProgress {
    /// Rounds that may neither consume input nor emit output before the member
    /// is called corrupt.
    ///
    /// A stalled round is deterministic, so one is already proof; the small
    /// allowance is only so a future round that legitimately does its work
    /// entirely in decoder state cannot be mistaken for a hang.
    const MAX_STALLED_ROUNDS: u32 = 4;

    fn new<R: BitRead>(reader: &R, output_size: u64) -> Self {
        Self {
            output_size,
            input_bit: reader.position(),
            stalled: 0,
        }
    }

    /// Record the end of one decode round.
    #[inline]
    fn round<R: BitRead>(&mut self, reader: &R, output_size: u64) -> RarResult<()> {
        let input_bit = reader.position();
        if output_size != self.output_size || input_bit != self.input_bit {
            self.output_size = output_size;
            self.input_bit = input_bit;
            self.stalled = 0;
            return Ok(());
        }
        self.stalled += 1;
        if self.stalled > Self::MAX_STALLED_ROUNDS {
            return Err(RarError::CorruptArchive {
                detail: format!(
                    "RAR4 decode made no progress at output offset {output_size} \
                     with the input exhausted"
                ),
            });
        }
        Ok(())
    }
}

/// Block type: LZ or PPMd.
#[derive(Clone, Copy, PartialEq, Eq)]
enum BlockType {
    Lz,
    Ppm,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Rar4StandardFilter {
    /// Non-standard VM bytecode. Unknown programs leave `VMSF_NONE` with
    /// `FilteredDataSize == 0`, so the covered block is suppressed.
    None,
    E8,
    E8E9,
    Itanium,
    Delta,
    Rgb,
    Audio,
}

#[derive(Clone, Debug)]
struct Rar4VmFilterDefinition {
    filter_type: Rar4StandardFilter,
    last_block_length: usize,
}

#[derive(Clone, Debug)]
struct Rar4PendingVmFilter {
    filter_type: Rar4StandardFilter,
    block_start_total: u64,
    block_length: usize,
    init_regs: [u32; 7],
}

/// Distance decode base values (computed from DBIT_LENGTH_COUNTS).
fn build_ddecode_tables() -> ([u32; DC], [u8; DC]) {
    let mut ddecode = [0u32; DC];
    let mut dbits = [0u8; DC];
    let mut dist: u32 = 0;
    let mut slot: usize = 0;
    for (bit_length, &count) in (0u8..).zip(DBIT_LENGTH_COUNTS.iter()) {
        for _ in 0..count {
            if slot < DC {
                ddecode[slot] = dist;
                dbits[slot] = bit_length;
                dist += 1u32 << bit_length;
                slot += 1;
            }
        }
    }
    (ddecode, dbits)
}

/// A table the decoder expected to have been built by `read_tables`.
///
/// Outlined so the symbol loop carries the branch but not the construction:
/// the oracle's equivalent is a plain `&BlockTables.LD` with no failure case
/// at all (unpack30.cpp:139).
#[cold]
#[inline(never)]
fn missing_table(name: &str) -> RarError {
    RarError::CorruptArchive {
        detail: format!("RAR4: missing {name} table"),
    }
}

/// A Huffman decode that ran out of input mid-symbol.
///
/// Outlined for the same reason as [`missing_table`]: `format!` in the
/// per-symbol path keeps its arguments live and inflates the loop even though
/// the oracle simply `break`s (unpack30.cpp:58-59).
#[cold]
#[inline(never)]
fn decode_failed(name: &str, err: &RarError) -> RarError {
    RarError::CorruptArchive {
        detail: format!("RAR4: {name} decode failed: {err}"),
    }
}

/// [`decode_failed`] for the two sites that also report the output position.
#[cold]
#[inline(never)]
fn decode_failed_at(name: &str, output_size: u64, err: &RarError) -> RarError {
    RarError::CorruptArchive {
        detail: format!("RAR4: {name} decode failed at output_size={output_size}: {err}"),
    }
}

/// The Huffman and distance tables a leased span decodes against.
///
/// Borrowed once per lease instead of being re-reached through
/// `self.ld_table.as_ref().ok_or_else(..)?` on every symbol, which is where
/// UnRAR simply has `&BlockTables.LD` (unpack30.cpp:139).
struct Rar4FastTables<'a> {
    ld: &'a HuffmanTable,
    dd: &'a HuffmanTable,
    ldd: &'a HuffmanTable,
    rd: &'a HuffmanTable,
    ddecode: &'a [u32; DC],
    dbits: &'a [u8; DC],
}

/// The mutable decoder state a leased span keeps in locals.
///
/// UnRAR holds `OldDist`, `LastLength`, `LowDistRepCount` and `PrevLowDist` as
/// `Unpack` members, but `Unpack29` is one function over them, so a release
/// build keeps them in registers across the whole symbol loop. rarpar reaches
/// them through `&mut Rar4LzDecoder`, so they are copied in here for the span
/// and written back at every exit from it.
#[derive(Clone, Copy)]
struct Rar4FastState {
    dist_cache: [usize; 4],
    last_length: usize,
    low_dist_rep_count: usize,
    prev_low_dist: usize,
}

/// Why the leased-span loop handed control back.
enum Rar4FastExit {
    /// The cursor reached the span border; the caller takes a fresh lease or
    /// falls back to the per-symbol path for the buffer tail.
    Border,
    /// `output_size` reached `unpacked_size`.
    Complete,
    /// The unflushed-output threshold was crossed and a flush can progress.
    Yield,
    /// Symbol 256 or 257 was decoded and consumed; the caller runs its arm.
    Cold(usize),
}

/// `flush_is_pinned_by_pending_head` over the state a leased span can see.
///
/// Symbol 257 exits the span, so the pending-filter queue cannot change while
/// one runs and its head is captured once per lease.
#[inline]
fn fast_flush_is_pinned(window: &Window, pending_head: Option<(u64, usize)>) -> bool {
    let Some((block_start_total, block_length)) = pending_head else {
        return false;
    };
    block_start_total == window.total_flushed()
        && block_start_total.saturating_add(block_length as u64) > window.total_written()
        && window.unflushed_bytes() <= window.dict_size() as u64
}

/// Where [`run_fast_symbols`] puts the operations it decodes: straight into the
/// sliding window.
struct Rar4WindowSink<'a> {
    window: &'a mut Window,
    yield_threshold: Option<usize>,
    pending_head: Option<(u64, usize)>,
}

impl Rar4WindowSink<'_> {
    /// Apply a run of `n` literals (1..=8) packed so literal `i` occupies bits
    /// `8 * i`, which is the byte order [`Window::put_literal_batch`] stores.
    #[inline(always)]
    fn put_literals(&mut self, packed: u64, n: usize) {
        self.window.put_literal_batch(&packed.to_le_bytes(), n);
    }

    /// Apply a match of `length` bytes at `distance`.
    ///
    /// Nothing here knows about the declared unpacked size: `Unpack29` copies
    /// whole matches into the window and the write layer decides what of it
    /// reaches the caller (unpack30.cpp:200-247, unpack50.cpp:538-548).
    #[inline(always)]
    fn copy_match(&mut self, distance: usize, length: usize) -> RarResult<()> {
        self.window.copy(distance, length)
    }

    /// Cheap pre-test: is the unflushed span (plus `pending_literals` still in
    /// the register run) at or past the caller's flush threshold?
    #[inline(always)]
    fn yield_armed(&mut self, pending_literals: usize) -> bool {
        match self.yield_threshold {
            Some(threshold) => {
                self.window.unflushed_bytes() as usize + pending_literals >= threshold
            }
            None => false,
        }
    }

    /// Full test, run only after the pending literal run has been applied:
    /// would a flush right now actually move the write border?
    #[inline(always)]
    fn yield_now(&mut self) -> bool {
        !fast_flush_is_pinned(self.window, self.pending_head)
    }
}

/// `Rar4LzDecoder::decode_distance` driven off the register cursor.
///
/// Line for line the same shape as the oracle's inline distance decode
/// (unpack30.cpp:154-190); only the bit source differs.
#[inline(always)]
fn fast_decode_distance(
    cursor: &mut BitCursor,
    data: &[u8],
    end_bit: usize,
    tables: &Rar4FastTables<'_>,
    state: &mut Rar4FastState,
) -> usize {
    let (dist_number, _) = tables.dd.decode_cursor(cursor, data, end_bit);
    let dist_number = dist_number as usize;
    // The DD table is built from exactly `DC` code lengths, and
    // `decode_cursor` cannot return a symbol at or past `num_symbols`.
    debug_assert!(
        dist_number < DC,
        "distance code out of range: {dist_number}"
    );

    let mut distance = tables.ddecode[dist_number] as usize + 1;
    let bits = tables.dbits[dist_number];

    if bits > 0 {
        if dist_number > 9 {
            if bits > 4 {
                distance += (cursor_read_bits(cursor, data, end_bit, bits - 4) as usize) << 4;
            }

            if state.low_dist_rep_count > 0 {
                state.low_dist_rep_count -= 1;
                distance += state.prev_low_dist;
            } else {
                let (low_dist, _) = tables.ldd.decode_cursor(cursor, data, end_bit);
                let low_dist = low_dist as usize;
                if low_dist == 16 {
                    state.low_dist_rep_count = LOW_DIST_REP_COUNT - 1;
                    distance += state.prev_low_dist;
                } else {
                    distance += low_dist;
                    state.prev_low_dist = low_dist;
                }
            }
        } else {
            distance += cursor_read_bits(cursor, data, end_bit, bits) as usize;
        }
    }

    distance
}

/// Decode RAR4 LZ symbols across one leased input span.
///
/// This is the loop the whole restructure exists for. Everything it touches
/// per symbol is a local or a table load: the bit cursor is a `BitCursor`
/// copy, the distance/length state is `Rar4FastState`, the tables are
/// borrowed once, and the input has [`LZ_SPAN_SLACK_BYTES`] of guaranteed
/// slack so no read needs a bounds or availability test — the same three
/// properties that make UnRAR's `Unpack29` loop cheap.
///
/// Returns the bit offset in `span.data` it stopped at, which the reader uses
/// to re-establish its own cursor, plus why it stopped.
///
/// [`LZ_SPAN_SLACK_BYTES`]: super::lz::bitstream::LZ_SPAN_SLACK_BYTES
fn run_fast_symbols(
    span: &LzSpan<'_>,
    tables: &Rar4FastTables<'_>,
    state: &mut Rar4FastState,
    sink: &mut Rar4WindowSink<'_>,
    decode_limit: u64,
    output_size: &mut u64,
) -> (usize, RarResult<Rar4FastExit>) {
    let data = span.data;
    let end_bit = data.len() * 8;
    let mut cursor = BitCursor {
        acc: 0,
        acc_bits: 0,
        pos: span.start_bit,
    };
    cursor_refill(&mut cursor, data, end_bit);

    let mut out = *output_size;

    // Pending literal run, packed so that literal `i` occupies bits `8 * i` —
    // the byte order `Window::put_literal_batch` stores. Accumulating in a
    // register and storing eight at a time replaces eight
    // store/increment/wrap-compare/counter sequences with one 8-byte store.
    let mut lit_packed: u64 = 0;
    let mut lit_len: usize = 0;

    // Every window read has to see the literals decoded before it, so the run
    // is applied before any match copy, before the flush bookkeeping is
    // consulted, and before the loop hands control back.
    macro_rules! apply_literals {
        () => {
            if lit_len != 0 {
                sink.put_literals(lit_packed, lit_len);
                lit_packed = 0;
                lit_len = 0;
            }
        };
    }

    macro_rules! copy_match {
        ($distance:expr, $length:expr) => {{
            apply_literals!();
            let length = $length;
            if let Err(err) = sink.copy_match($distance, length) {
                *output_size = out;
                return (cursor.pos, Err(err));
            }
            out += length as u64;
        }};
    }

    let exit = loop {
        if out >= decode_limit {
            break Rar4FastExit::Complete;
        }
        // UnRAR's `Inp.InAddr > ReadBorder` (unpack30.cpp:56), in bits.
        if cursor.pos >= span.border_bit {
            break Rar4FastExit::Border;
        }

        let (number, _) = tables.ld.decode_cursor(&mut cursor, data, end_bit);
        let number = number as usize;
        let mut produced_output = false;

        if number < 256 {
            // Literal byte (most common — first).
            lit_packed |= (number as u64) << (8 * lit_len);
            lit_len += 1;
            out += 1;
            if lit_len == 8 {
                sink.put_literals(lit_packed, 8);
                lit_packed = 0;
                lit_len = 0;
            }
            produced_output = true;
        } else if number >= 271 {
            // Regular match: decode length then distance.
            let length_idx = number - 271;
            debug_assert!(
                length_idx < LDECODE.len(),
                "length index out of range: {length_idx}"
            );
            let mut length = LDECODE[length_idx] as usize + 3;
            let lbits = LBITS[length_idx];
            if lbits > 0 {
                length += cursor_read_bits(&mut cursor, data, end_bit, lbits) as usize;
            }

            let distance = fast_decode_distance(&mut cursor, data, end_bit, tables, state);

            // Distance-based length adjustment.
            if distance >= 0x2000 {
                length += 1;
                if distance >= 0x40000 {
                    length += 1;
                }
            }

            state.dist_cache[3] = state.dist_cache[2];
            state.dist_cache[2] = state.dist_cache[1];
            state.dist_cache[1] = state.dist_cache[0];
            state.dist_cache[0] = distance;
            state.last_length = length;
            copy_match!(distance, length);
            produced_output = true;
        } else if number == 256 || number == 257 {
            // End of block and VM filter code both need the reader itself.
            apply_literals!();
            break Rar4FastExit::Cold(number);
        } else if number == 258 {
            // Repeat previous match.
            if state.last_length != 0 {
                copy_match!(state.dist_cache[0], state.last_length);
                produced_output = true;
            }
        } else if number < 263 {
            // Repeat distance from cache (259-262).
            let cache_idx = number - 259;
            let distance = state.dist_cache[cache_idx];

            // Rotate cache.
            for j in (1..=cache_idx).rev() {
                state.dist_cache[j] = state.dist_cache[j - 1];
            }
            state.dist_cache[0] = distance;

            // Decode length from RD table.
            let (length_number, _) = tables.rd.decode_cursor(&mut cursor, data, end_bit);
            let length_number = length_number as usize;
            debug_assert!(
                length_number < LDECODE.len(),
                "RD length index out of range: {length_number}"
            );
            let mut length = LDECODE[length_number] as usize + 2; // +2 for cache refs
            let lbits = LBITS[length_number];
            if lbits > 0 {
                length += cursor_read_bits(&mut cursor, data, end_bit, lbits) as usize;
            }

            state.last_length = length;
            copy_match!(distance, length);
            produced_output = true;
        } else if number < 272 {
            // Short match (263-270): length=2, decode short distance.
            let sd_idx = number - 263;
            let mut distance = SDDECODE[sd_idx] as usize + 1;
            let sd_bits = SDBITS[sd_idx];
            if sd_bits > 0 {
                distance += cursor_read_bits(&mut cursor, data, end_bit, sd_bits) as usize;
            }

            state.dist_cache[3] = state.dist_cache[2];
            state.dist_cache[2] = state.dist_cache[1];
            state.dist_cache[1] = state.dist_cache[0];
            state.dist_cache[0] = distance;
            state.last_length = 2;
            copy_match!(distance, 2);
            produced_output = true;
        } else {
            // Unreachable for the same reason as the per-symbol path: the LD
            // table has 299 symbols and 256..=298 are covered above.
            debug_assert!(false, "invalid symbol: {number}");
        }

        if produced_output && sink.yield_armed(lit_len) {
            // The pin test reads the window's write/flush borders, so the
            // pending literals have to be in the window before it runs.
            apply_literals!();
            if sink.yield_now() {
                break Rar4FastExit::Yield;
            }
        }
    };

    // `Cold` and `Yield` already applied their run before breaking; `Border`
    // and `Complete` land here with one still pending.
    if lit_len != 0 {
        sink.put_literals(lit_packed, lit_len);
    }
    *output_size = out;
    (cursor.pos, Ok(exit))
}

/// State for the RAR4 LZ decompressor.
pub struct Rar4LzDecoder {
    /// Sliding window / ring buffer.
    window: Window,
    /// Last-distance cache (4 entries for repeat matches).
    dist_cache: [usize; 4],
    /// Last match length (for symbol 258 repeat).
    last_length: usize,
    /// `OldDistPtr` and `LastDist` from the shared `Unpack` object.
    ///
    /// `Unpack29` reads neither — it indexes `OldDist` directly and repeats
    /// `OldDist[0]` (unpack30.cpp:204-217, 227-231) — but both live in the same
    /// object as the window and survive a solid unpack-version switch
    /// (unpack.cpp:194-206), so this decoder carries them for whichever 1.5 or
    /// 2.0 member the archive switches to next. See
    /// [`Rar4Decoder::shared_lz_state`](super::rar4_old::Rar4Decoder).
    carried_old_dist_ptr: usize,
    carried_last_dist: usize,
    /// Huffman tables.
    ld_table: Option<HuffmanTable>,
    dd_table: Option<HuffmanTable>,
    ldd_table: Option<HuffmanTable>,
    rd_table: Option<HuffmanTable>,
    /// Code lengths for delta encoding persistence across blocks.
    code_lengths: Vec<u8>,
    /// Distance decode tables (built once).
    ddecode: [u32; DC],
    dbits: [u8; DC],
    /// Low distance state.
    low_dist_rep_count: usize,
    prev_low_dist: usize,
    /// Current block type (LZ or PPMd).
    block_type: BlockType,
    /// PPMd model and coder (persist across PPMd blocks and solid members).
    ppm: RarPpmd,
    /// Largest model arena, in bytes, a PPMd block header may declare.
    ppm_arena_limit: u64,
    /// Model arena, in bytes, the reset header behind the live PPMd model
    /// declared (0 without a model). A model continued across a member
    /// boundary is checked against the limit in force for the new member.
    ppm_arena_declared: u64,
    /// Symbols decoded since the PPMd block started, counted as `ppm` counts
    /// them for its error positions.
    ppm_block_symbols: u64,
    /// PPMd escape character (default 2).
    ppm_esc_char: u8,
    /// Whether the RAR3 Huffman tables have been read.
    tables_read: bool,
    /// Reusable VM filter definitions within the current filter scope.
    vm_filters: Vec<Rar4VmFilterDefinition>,
    /// Pending filters waiting for their output block to become flushable.
    pending_vm_filters: Vec<Rar4PendingVmFilter>,
    /// Last referenced VM filter slot.
    last_vm_filter: usize,
    /// Absolute window position where the current file started.
    current_file_base_total: u64,
    /// `Unpack::WrittenFileSize` for the member being decoded.
    ///
    /// This is the oracle's counter, not a count of emitted bytes:
    /// `UnpWriteData` advances it by the *full* span it was handed even when it
    /// clamped the write to the declared size, and stops advancing it once it
    /// has reached that size (unpack50.cpp:538-548). It seeds the VM's `R[6]`
    /// (unpack30.cpp:624-628) and it is what the decode loop's size stop tests
    /// (unpack30.cpp:59-70).
    current_file_written_size: u64,
    /// Bytes this member has actually handed to the writer.
    ///
    /// Distinct from `current_file_written_size` on exactly the streams this
    /// module's size handling is about: a clamped raw span advances the counter
    /// without emitting, and a filtered block emits without being clamped.
    current_file_emitted: u64,
    /// The member's declared unpacked size, i.e. the oracle's `DestUnpSize`.
    current_file_unpacked_size: u64,
    /// Set when a solid member's output ends inside a PPMd block. One coder
    /// stays alive across solid members: only PPMd block headers
    /// re-initialize it, so the next member resumes the coder `ppm` holds
    /// instead of consuming init bytes.
    ppm_resume: bool,
    /// Set when the LZ loop hit a stop condition that ends this member.
    ///
    /// Symbol 256 signalling "new file" and a truncated VM code packet both
    /// `break` out of `Unpack29`'s main loop (unpack30.cpp:204-215), which
    /// flushes what was decoded and returns. Without this the outer loop would
    /// re-enter `decode_lz_symbols` and keep decoding against stale tables.
    member_decode_done: bool,
    /// Staging buffer holding the VM filter's input block, reused for every
    /// filtered block instead of being allocated per block.
    filter_scratch: Vec<u8>,
    /// Destination buffer for the media filters (DELTA/RGB/AUDIO). It is
    /// swapped with `filter_scratch` when a filter completes, so a chain of
    /// filters over one block ping-pongs between two long-lived allocations.
    media_scratch: Vec<u8>,
    /// Highest `base + output_size` a pending filter has been queued at, used
    /// only to assert that the decoder-owned half of a filter start never moves
    /// backwards (see the push site in `add_vm_code`).
    #[cfg(debug_assertions)]
    last_pending_filter_base: u64,
    /// Recycled `StreamingBitReader` input buffer (512 KiB).
    ///
    /// Every streaming decode entry point builds a fresh `StreamingBitReader`
    /// (each member's data area is an independent byte-aligned bitstream), but
    /// the 512 KiB backing allocation has no per-member state, so it is parked
    /// here between members instead of being allocated and zeroed again. See
    /// `StreamingBitReader::with_buffer` for why reuse needs no zeroing.
    input_buffer: Option<Box<[u8]>>,
}

impl Rar4LzDecoder {
    /// Set the largest model arena, in bytes, a PPMd block header may
    /// declare. A header above it fails before the arena is allocated.
    pub(crate) fn set_ppm_arena_limit(&mut self, bytes: u64) {
        self.ppm_arena_limit = bytes;
    }

    /// Fallibly create a new RAR4 LZ decoder with the specified dictionary size.
    pub fn try_new(dict_size: usize) -> RarResult<Self> {
        let (ddecode, dbits) = build_ddecode_tables();
        Ok(Self {
            window: Window::try_new(dict_size)?,
            dist_cache: [usize::MAX; 4],
            last_length: 0,
            carried_old_dist_ptr: 0,
            carried_last_dist: usize::MAX,
            ld_table: None,
            dd_table: None,
            ldd_table: None,
            rd_table: None,
            code_lengths: vec![0u8; HUFF_TABLE_SIZE],
            ddecode,
            dbits,
            low_dist_rep_count: 0,
            prev_low_dist: 0,
            block_type: BlockType::Lz,
            ppm: new_ppm(),
            ppm_arena_limit: crate::limits::RAR_PPMD_MAX_ARENA_SIZE,
            ppm_arena_declared: 0,
            ppm_block_symbols: 0,
            ppm_esc_char: 2,
            tables_read: false,
            vm_filters: Vec::new(),
            pending_vm_filters: Vec::new(),
            last_vm_filter: 0,
            current_file_base_total: 0,
            current_file_written_size: 0,
            current_file_emitted: 0,
            current_file_unpacked_size: 0,
            ppm_resume: false,
            member_decode_done: false,
            filter_scratch: Vec::new(),
            media_scratch: Vec::new(),
            #[cfg(debug_assertions)]
            last_pending_filter_base: 0,
            input_buffer: None,
        })
    }

    /// Borrow the recycled streaming input buffer, allocating on first use.
    fn take_input_buffer(&mut self) -> Box<[u8]> {
        self.input_buffer
            .take()
            .unwrap_or_else(StreamingBitReader::<std::io::Empty>::alloc_buffer)
    }

    fn recycle_input_buffer(&mut self, buf: Box<[u8]>) {
        self.input_buffer = Some(buf);
    }

    fn flush_threshold(&self) -> usize {
        self.window
            .dict_size()
            .saturating_sub(MAX3_INC_LZ_MATCH)
            .clamp(1, UNPACK_MAX_WRITE)
    }

    fn begin_file_decode(&mut self, unpacked_size: u64) {
        self.pending_vm_filters.clear();
        // Filter starts are only monotonic within one filter scope: a
        // non-solid member restarts both the window and the base, so the
        // push-side baseline restarts with it.
        #[cfg(debug_assertions)]
        {
            self.last_pending_filter_base = 0;
        }
        self.current_file_base_total = self.window.total_written();
        self.current_file_written_size = 0;
        self.current_file_emitted = 0;
        self.current_file_unpacked_size = unpacked_size;
        self.member_decode_done = false;
        self.window.mark_flushed(self.current_file_base_total);
    }

    /// How far past the file start this member may decode.
    ///
    /// `Unpack29` has no size-driven loop bound at all: it decodes until the
    /// end-of-file marker or the end of the packed area, and it stops early
    /// only when a mid-loop flush has already pushed `WrittenFileSize` past
    /// `DestUnpSize` (unpack30.cpp:59-70) -- which is [`Self::size_stop_reached`],
    /// not this. That flush fires when the window's write border is about to be
    /// overrun, i.e. once every [`Self::flush_threshold`] bytes, so the oracle
    /// decodes up to one write window past the declared size and every VM
    /// filter queued inside that window still runs. Filtered blocks are written
    /// without a clamp (unpack30.cpp:597-599), so what it decodes there can
    /// still reach the output.
    ///
    /// rarpar keeps the declared size as the bound, because everything the
    /// oracle decodes past it that is *not* under a filter is dropped by
    /// `UnpWriteData` and cannot change one output byte — and stopping there
    /// keeps a corrupt stream from being decoded for output nobody will see.
    /// What the bound has to add is the reach of the blocks already queued: a
    /// block is written whole or not at all, so cutting the decode inside one
    /// would drop it. The reach is capped one dictionary past the declared
    /// size, which is the furthest the oracle can still apply a block — beyond
    /// that the ring has overwritten the block's own bytes.
    ///
    /// The residual: a filter queued *entirely* past the declared size, with
    /// nothing queued before it to carry the bound there, is never seen. The
    /// oracle would reach it inside its write window. No writer emits one —
    /// RAR queues a filter before the data it covers, which is exactly the
    /// case the reach term keeps.
    fn decode_limit(&self) -> u64 {
        let base = self.current_file_base_total;
        let declared = self.current_file_unpacked_size;
        let mut limit = declared;
        for filter in &self.pending_vm_filters {
            let end = filter
                .block_start_total
                .saturating_add(filter.block_length as u64);
            limit = limit.max(end.saturating_sub(base));
        }
        limit.min(declared.saturating_add(self.window.dict_size() as u64))
    }

    /// `UnpWriteData` over the window span `[total_flushed, advance_to)`
    /// (unpack50.cpp:538-548, shared by the v29 and v5 write paths).
    ///
    /// Nothing is emitted once `WrittenFileSize` has reached the declared size,
    /// the emitted part is clamped to what is left of it, and the counter
    /// advances by the whole span either way. The window's own border always
    /// advances by the whole span, because the oracle's `WrittenBorder` does.
    fn write_raw_span<W: Write + ?Sized>(
        &mut self,
        advance_to: u64,
        writer: &mut W,
    ) -> RarResult<()> {
        let border = self.window.total_flushed();
        let advance_to = advance_to.min(self.window.total_written());
        if advance_to <= border {
            return Ok(());
        }
        let span = advance_to - border;
        if self.current_file_written_size < self.current_file_unpacked_size {
            let left = self.current_file_unpacked_size - self.current_file_written_size;
            let emitted = self
                .window
                .flush_visible_until(border.saturating_add(span.min(left)), writer)
                .map_err(RarError::Io)?;
            self.current_file_emitted = self.current_file_emitted.saturating_add(emitted);
            self.current_file_written_size = self.current_file_written_size.saturating_add(span);
        }
        self.window.mark_flushed(advance_to);
        Ok(())
    }

    fn reset_vm_filter_state(&mut self) {
        self.pending_vm_filters.clear();
        self.vm_filters.clear();
        self.last_vm_filter = 0;
    }

    fn ensure_vm_filter_definition(&mut self, filter_pos: usize, new_filter: bool) {
        if new_filter {
            debug_assert_eq!(filter_pos, self.vm_filters.len());
            self.vm_filters.push(Rar4VmFilterDefinition {
                filter_type: Rar4StandardFilter::None,
                last_block_length: 0,
            });
        }
    }

    fn read_vm_data(reader: &mut BitReader<'_>) -> RarResult<u32> {
        let bits_avail = reader.bits_remaining();
        if bits_avail == 0 {
            return Err(RarError::CorruptArchive {
                detail: "RAR4: unexpected end of VM code".into(),
            });
        }
        let peek_count = 16.min(bits_avail) as u8;
        let raw = reader.peek_bits(peek_count)?;
        let data = if peek_count < 16 {
            raw << (16 - peek_count)
        } else {
            raw
        };
        match data & 0xC000 {
            0 => {
                reader.consume_bits(6)?;
                Ok((data >> 10) & 0x0F)
            }
            0x4000 => {
                if (data & 0x3C00) == 0 {
                    reader.consume_bits(14)?;
                    Ok(0xFFFF_FF00 | ((data >> 2) & 0xFF))
                } else {
                    reader.consume_bits(10)?;
                    Ok((data >> 6) & 0xFF)
                }
            }
            0x8000 => {
                reader.consume_bits(2)?;
                reader.read_bits(16)
            }
            _ => {
                reader.consume_bits(2)?;
                let high = reader.read_bits(16)?;
                let low = reader.read_bits(16)?;
                Ok((high << 16) | low)
            }
        }
    }

    fn decode_vm_code_length<F>(first_byte: u8, mut read_byte: F) -> RarResult<usize>
    where
        F: FnMut() -> RarResult<u8>,
    {
        let mut length = (first_byte & 7) as usize + 1;
        if length == 7 {
            length = read_byte()? as usize + 7;
        } else if length == 8 {
            let high = read_byte()? as usize;
            let low = read_byte()? as usize;
            length = (high << 8) | low;
        }

        if length == 0 {
            return Err(RarError::CorruptArchive {
                detail: "RAR4: VM code length is 0".into(),
            });
        }

        Ok(length)
    }

    fn standard_vm_filter(code: &[u8]) -> Option<Rar4StandardFilter> {
        if code.is_empty() {
            return None;
        }

        let xor_sum = code[1..].iter().fold(0u8, |acc, byte| acc ^ byte);
        if xor_sum != code[0] {
            return None;
        }

        match (code.len(), crc32fast::hash(code)) {
            (53, 0xAD57_6887) => Some(Rar4StandardFilter::E8),
            (57, 0x3CD7_E57E) => Some(Rar4StandardFilter::E8E9),
            (120, 0x3769_893F) => Some(Rar4StandardFilter::Itanium),
            (29, 0x0E06_077D) => Some(Rar4StandardFilter::Delta),
            (149, 0x1C2C_5DC8) => Some(Rar4StandardFilter::Rgb),
            (216, 0xBC85_E701) => Some(Rar4StandardFilter::Audio),
            _ => None,
        }
    }

    fn vm_u32_to_usize(value: u32, field: &str) -> RarResult<usize> {
        usize::try_from(value).map_err(|_| RarError::CorruptArchive {
            detail: format!("RAR4: {field} value {value} does not fit usize"),
        })
    }

    fn add_vm_code(&mut self, first_byte: u8, code: &[u8], output_size: u64) -> RarResult<()> {
        let mut vm_reader = BitReader::new(code);

        let filter_pos = if (first_byte & 0x80) != 0 {
            let value = Self::vm_u32_to_usize(Self::read_vm_data(&mut vm_reader)?, "filter slot")?;
            if value == 0 {
                self.reset_vm_filter_state();
                0
            } else {
                value - 1
            }
        } else {
            self.last_vm_filter
        };

        if filter_pos > self.vm_filters.len() || filter_pos > MAX3_UNPACK_FILTERS {
            return Err(RarError::CorruptArchive {
                detail: format!("RAR4: VM filter slot {filter_pos} is out of range"),
            });
        }

        let new_filter = filter_pos == self.vm_filters.len();
        self.ensure_vm_filter_definition(filter_pos, new_filter);
        let mut block_start =
            Self::vm_u32_to_usize(Self::read_vm_data(&mut vm_reader)?, "block start")?;
        if (first_byte & 0x40) != 0 {
            block_start = block_start.saturating_add(258);
        }

        let block_length = if (first_byte & 0x20) != 0 {
            let length =
                Self::vm_u32_to_usize(Self::read_vm_data(&mut vm_reader)?, "block length")?;
            if let Some(existing) = self.vm_filters.get_mut(filter_pos) {
                existing.last_block_length = length;
            }
            length
        } else if let Some(existing) = self.vm_filters.get(filter_pos) {
            existing.last_block_length
        } else {
            0
        };

        let mut init_regs = [0u32; 7];
        init_regs[4] = block_length as u32;
        if (first_byte & 0x10) != 0 {
            let init_mask = vm_reader.read_bits(7)? as u8;
            for (index, register) in init_regs.iter_mut().enumerate() {
                if (init_mask & (1 << index)) != 0 {
                    *register = Self::read_vm_data(&mut vm_reader)?;
                }
            }
        }

        let filter_type = if new_filter {
            let code_size =
                Self::vm_u32_to_usize(Self::read_vm_data(&mut vm_reader)?, "VM code size")?;
            if code_size == 0 || code_size >= 0x10000 {
                return Err(RarError::CorruptArchive {
                    detail: format!("RAR4: invalid VM code size {code_size}"),
                });
            }
            if !vm_reader.has_exact_bits(code_size.saturating_mul(8))? {
                return Err(RarError::CorruptArchive {
                    detail: format!("RAR4: VM code size {code_size} exceeds filter packet"),
                });
            }

            let mut vm_code = Vec::with_capacity(code_size);
            for _ in 0..code_size {
                vm_code.push(vm_reader.read_bits(8)? as u8);
            }

            let filter_type =
                Self::standard_vm_filter(&vm_code).unwrap_or(Rar4StandardFilter::None);

            self.vm_filters[filter_pos].filter_type = filter_type;
            filter_type
        } else {
            self.vm_filters[filter_pos].filter_type
        };

        // `PrgStack` is bounded the same way `Filters30` is (unpack30.cpp:
        // 426-430). The oracle answers an overflow with `return false`, which
        // ends the member decode; rarpar is stricter and surfaces it, matching
        // how every other RAR4 resource bound in this decoder behaves.
        if self.pending_vm_filters.len() > MAX3_UNPACK_FILTERS {
            return Err(RarError::CorruptArchive {
                detail: format!(
                    "RAR4: queued VM filter blocks exceed maximum {MAX3_UNPACK_FILTERS}"
                ),
            });
        }

        self.last_vm_filter = filter_pos;
        // Why `flush_ready_output_to_writer` may look at the queue head alone:
        // a filter's start is `base + output_size + block_start`, where `base`
        // only advances between members, `output_size` only grows inside the
        // decode loop, and the stream-supplied `block_start` is a non-negative
        // delta from that point. A stream written by RAR therefore queues
        // filters in non-decreasing start order, so the head is the earliest
        // block and the drain can stop as soon as the head is not flushable.
        //
        // Only the `base + output_size` half of that is an invariant this
        // decoder can enforce, and it is what the assert below pins. The
        // `block_start` delta comes from the archive and a corrupt stream can
        // make it jump backwards, so out-of-order arrival stays *handled*
        // rather than assumed: the drain drops a head that already sits behind
        // the write border (see the `next_start < written_border` arm).
        // Asserting the composed total here would turn that hostile-input path
        // into a debug-build panic.
        #[cfg(debug_assertions)]
        {
            let base = self.current_file_base_total + output_size;
            debug_assert!(
                base >= self.last_pending_filter_base,
                "RAR4 filter base moved backwards: {base} < {}",
                self.last_pending_filter_base
            );
            self.last_pending_filter_base = base;
        }

        self.pending_vm_filters.push(Rar4PendingVmFilter {
            filter_type,
            block_start_total: self.current_file_base_total + output_size + block_start as u64,
            block_length,
            init_regs,
        });
        Ok(())
    }

    /// The oracle addresses an Itanium bundle through a flat `byte *Data`
    /// (rarvm.cpp:335-364), so neither of its bit helpers pays for a bounds
    /// check. This port keeps the safety but pays the check once per bundle by
    /// viewing the bundle as a fixed-size array: the widest reach is slot 2's
    /// opcode read at bit 124, i.e. byte 15, and both helpers touch 4 bytes
    /// from there, so byte 18 is the highest index either can reach. 22 is what
    /// the loop condition `cur_pos + 21 < data_size` already proves addressable,
    /// so forming the view can never fail and the inner accesses are all
    /// statically in range.
    const ITANIUM_BUNDLE_WINDOW: usize = 22;

    /// The 4 bytes `bit_pos` addresses, as one bounds-checked window.
    ///
    /// `in_addr` is at most 15 (bit 124), so `in_addr + 4 <= 19` is always
    /// within [`Self::ITANIUM_BUNDLE_WINDOW`] and this slice cannot panic.
    #[inline(always)]
    fn itanium_word_range(bit_pos: u32) -> std::ops::Range<usize> {
        let in_addr = (bit_pos / 8) as usize;
        in_addr..in_addr + 4
    }

    #[inline(always)]
    fn itanium_get_bits(
        data: &[u8; Self::ITANIUM_BUNDLE_WINDOW],
        bit_pos: u32,
        bit_count: u32,
    ) -> u32 {
        let in_bit = bit_pos & 7;
        let word: [u8; 4] = data[Self::itanium_word_range(bit_pos)]
            .try_into()
            .expect("4-byte itanium window");
        // Little-endian assembly of the four bytes, matching the oracle's
        // byte-at-a-time `BitField |= Data[InAddr++] << N`.
        let bit_field = u32::from_le_bytes(word);
        (bit_field >> in_bit) & (0xFFFF_FFFFu32 >> (32 - bit_count))
    }

    #[inline(always)]
    fn itanium_set_bits(
        data: &mut [u8; Self::ITANIUM_BUNDLE_WINDOW],
        bit_field: u32,
        bit_pos: u32,
        bit_count: u32,
    ) {
        let in_bit = bit_pos & 7;
        let mut and_mask = !(0xFFFF_FFFFu32 >> (32 - bit_count) << in_bit);
        let mut bit_field = bit_field << in_bit;

        let word: &mut [u8; 4] = (&mut data[Self::itanium_word_range(bit_pos)])
            .try_into()
            .expect("4-byte itanium window");
        for byte in word.iter_mut() {
            *byte &= and_mask as u8;
            *byte |= bit_field as u8;
            and_mask = (and_mask >> 8) | 0xFF00_0000;
            bit_field >>= 8;
        }
    }

    /// Stage a media filter's destination buffer inside `scratch`.
    ///
    /// The returned slice is deliberately **not** zeroed. Every media filter
    /// below writes `dest[channel], dest[channel + channels], ...` for each
    /// channel, which partitions `0..data_size` exactly, so no byte of the
    /// returned slice is read before it is written. `scratch` only ever grows,
    /// so the `resize` zero-fill is paid once per high-water mark rather than
    /// once per filtered block.
    fn media_scratch(scratch: &mut Vec<u8>, data_size: usize) -> &mut [u8] {
        if scratch.len() < data_size {
            scratch.resize(data_size, 0);
        }
        &mut scratch[..data_size]
    }

    /// Publish a media filter's result: swap the staged destination into
    /// `data` and hand the now-stale input buffer back as the scratch.
    fn commit_media_scratch(data: &mut Vec<u8>, scratch: &mut Vec<u8>, data_size: usize) {
        std::mem::swap(data, scratch);
        data.truncate(data_size);
    }

    /// Run one standard filter over the VM's memory.
    ///
    /// `data_size` is the oracle's `DataSize = R[4]`, taken unmasked from
    /// `InitR[4]` (rarvm.cpp:24 copies `InitR` into `R`, then rarvm.cpp:130,
    /// 165, 202, 218 and 262 read `R[4]`). It is **not** the length of `data`:
    /// `data` is the VM memory window, which holds `min(R[4], VM_MEM_SIZE)`
    /// bytes, while `R[4]` itself is a full 32-bit value that a crafted stream
    /// can push past `VM_MEM_SIZE` to make every filter bail out. Each arm
    /// range-checks `data_size` exactly like the oracle before touching
    /// `data`, and every surviving bound is `<= VM_MEM_SIZE`, so the slices
    /// below are always inside the buffer.
    fn execute_standard_filter(
        filter: &Rar4PendingVmFilter,
        data_size: usize,
        written_file_size: u64,
        data: &mut Vec<u8>,
        scratch: &mut Vec<u8>,
    ) -> RarResult<()> {
        debug_assert_eq!(data.len(), data_size.min(VM_MEM_SIZE));
        let file_offset = written_file_size as u32;

        match filter.filter_type {
            Rar4StandardFilter::None => {}
            Rar4StandardFilter::E8 | Rar4StandardFilter::E8E9 => {
                if !(4..=VM_MEM_SIZE).contains(&data_size) {
                    return Ok(());
                }

                if filter.filter_type == Rar4StandardFilter::E8E9 {
                    super::lz::filter::apply_rar4_e8e9(&mut data[..data_size], file_offset);
                } else {
                    super::lz::filter::apply_rar4_e8(&mut data[..data_size], file_offset);
                }
            }
            Rar4StandardFilter::Itanium => {
                if !(21..=VM_MEM_SIZE).contains(&data_size) {
                    return Ok(());
                }

                let masks = [4u8, 4, 6, 6, 0, 0, 7, 7, 4, 4, 0, 0, 4, 4, 0, 0];
                let mut file_offset = file_offset >> 4;
                let mut cur_pos = 0usize;
                while cur_pos + 21 < data_size {
                    let byte = (data[cur_pos] & 0x1F) as i32 - 0x10;
                    if byte >= 0 {
                        let cmd_mask = masks[byte as usize];
                        if cmd_mask != 0 {
                            // One bounds check for the whole bundle. The loop
                            // condition above proves `cur_pos + 22 <= data_size`.
                            let bundle: &mut [u8; Self::ITANIUM_BUNDLE_WINDOW] = (&mut data
                                [cur_pos..cur_pos + Self::ITANIUM_BUNDLE_WINDOW])
                                .try_into()
                                .expect("itanium bundle window");
                            for slot in 0..=2u32 {
                                if (cmd_mask & (1 << slot)) != 0 {
                                    let start_pos = slot * 41 + 5;
                                    let op_type = Self::itanium_get_bits(bundle, start_pos + 37, 4);
                                    if op_type == 5 {
                                        let offset =
                                            Self::itanium_get_bits(bundle, start_pos + 13, 20);
                                        Self::itanium_set_bits(
                                            bundle,
                                            offset.wrapping_sub(file_offset) & 0x0F_FFFF,
                                            start_pos + 13,
                                            20,
                                        );
                                    }
                                }
                            }
                        }
                    }
                    cur_pos += 16;
                    file_offset = file_offset.wrapping_add(1);
                }
            }
            Rar4StandardFilter::Delta => {
                let channels = filter.init_regs[0];
                if data_size > VM_MEM_SIZE / 2 || channels == 0 || channels > MAX3_UNPACK_CHANNELS {
                    return Ok(());
                }

                let channels = channels as usize;
                let dest = Self::media_scratch(scratch, data_size);

                // Each channel consumes a contiguous run of the source and
                // writes one strided lane of the destination. Splitting the
                // source per channel and zipping the two exact-size iterators
                // keeps the per-byte load and store out of bounds-check
                // territory: neither side can outrun the other.
                let mut src = &data[..data_size];
                for channel in 0..channels {
                    let lane_len = data_size.saturating_sub(channel).div_ceil(channels);
                    let (lane, rest) = src.split_at(lane_len.min(src.len()));
                    src = rest;

                    let mut prev_byte = 0u8;
                    for (out, &cur) in dest.iter_mut().skip(channel).step_by(channels).zip(lane) {
                        prev_byte = prev_byte.wrapping_sub(cur);
                        *out = prev_byte;
                    }
                }

                Self::commit_media_scratch(data, scratch, data_size);
            }
            Rar4StandardFilter::Rgb => {
                let width = filter.init_regs[0].wrapping_sub(3) as usize;
                let pos_r = filter.init_regs[1] as usize;
                if !(3..=VM_MEM_SIZE / 2).contains(&data_size) || width > data_size || pos_r > 2 {
                    return Ok(());
                }

                const CHANNELS: usize = 3;
                let dest = Self::media_scratch(scratch, data_size);
                // Unlike DELTA and AUDIO this filter reads `dest` back, at
                // `index - width` and `index - width - 3`. Both are congruent
                // to `index` modulo 3 exactly when the row stride is a whole
                // number of RGB pixels, and are then earlier entries of the
                // lane currently being written, i.e. already initialized. A
                // stride that is not a multiple of 3 only occurs in malformed
                // streams — the oracle reads whatever its VM memory happens to
                // hold there — so zero the staging buffer in that case to keep
                // rarpar's output deterministic rather than dependent on the
                // previous block's leftovers.
                if !width.is_multiple_of(CHANNELS) {
                    dest.fill(0);
                }

                let mut src = &data[..data_size];
                for channel in 0..CHANNELS {
                    let lane_len = data_size.saturating_sub(channel).div_ceil(CHANNELS);
                    let (lane, rest) = src.split_at(lane_len.min(src.len()));
                    src = rest;

                    let mut prev_byte = 0u8;
                    let mut index = channel;
                    for &cur in lane {
                        let predicted = if index >= width + 3 {
                            let prev = u32::from(prev_byte);
                            let upper = u32::from(dest[index - width]);
                            let upper_left = u32::from(dest[index - width - 3]);
                            let mut predicted = prev.wrapping_add(upper).wrapping_sub(upper_left);
                            let pa = (predicted.wrapping_sub(prev) as i32).abs();
                            let pb = (predicted.wrapping_sub(upper) as i32).abs();
                            let pc = (predicted.wrapping_sub(upper_left) as i32).abs();
                            if pa <= pb && pa <= pc {
                                predicted = prev;
                            } else if pb <= pc {
                                predicted = upper;
                            } else {
                                predicted = upper_left;
                            }
                            predicted
                        } else {
                            u32::from(prev_byte)
                        };

                        let value = (predicted as u8).wrapping_sub(cur);
                        dest[index] = value;
                        prev_byte = value;
                        index += CHANNELS;
                    }
                }

                let border = data_size.saturating_sub(2);
                let mut index = pos_r;
                while index < border {
                    let g = dest[index + 1];
                    dest[index] = dest[index].wrapping_add(g);
                    dest[index + 2] = dest[index + 2].wrapping_add(g);
                    index += CHANNELS;
                }

                Self::commit_media_scratch(data, scratch, data_size);
            }
            Rar4StandardFilter::Audio => {
                let channels = filter.init_regs[0] as usize;
                if data_size > VM_MEM_SIZE / 2 || channels == 0 || channels > 128 {
                    return Ok(());
                }

                let dest = Self::media_scratch(scratch, data_size);
                let mut src_pos = 0usize;
                for channel in 0..channels {
                    let mut prev_byte = 0u32;
                    let mut prev_delta = 0i32;
                    let mut dif = [0i32; 7];
                    let (mut d1, mut d2) = (0i32, 0i32);
                    let (mut k1, mut k2, mut k3) = (0i32, 0i32, 0i32);
                    let mut byte_count = 0usize;
                    let mut index = channel;

                    while index < data_size {
                        let d3 = d2;
                        d2 = prev_delta - d1;
                        d1 = prev_delta;

                        let predicted = 8u32
                            .wrapping_mul(prev_byte)
                            .wrapping_add((k1 * d1) as u32)
                            .wrapping_add((k2 * d2) as u32)
                            .wrapping_add((k3 * d3) as u32)
                            >> 3
                            & 0xff;

                        let cur_byte = data[src_pos];
                        src_pos += 1;

                        let decoded_raw = predicted.wrapping_sub(u32::from(cur_byte));
                        let decoded = decoded_raw as u8;
                        dest[index] = decoded;
                        prev_delta = (decoded_raw.wrapping_sub(prev_byte) as u8) as i8 as i32;
                        prev_byte = decoded_raw;

                        let d = (cur_byte as i8 as i32) << 3;
                        dif[0] += d.abs();
                        dif[1] += (d - d1).abs();
                        dif[2] += (d + d1).abs();
                        dif[3] += (d - d2).abs();
                        dif[4] += (d + d2).abs();
                        dif[5] += (d - d3).abs();
                        dif[6] += (d + d3).abs();

                        if (byte_count & 0x1F) == 0 {
                            // A constant-trip indexed loop over the fixed-size
                            // array, not an iterator chain: LLVM unrolls this
                            // and keeps `dif` scalarized in registers across
                            // the whole channel instead of spilling it to a
                            // stack slot for `iter_mut` to walk.
                            let mut min_dif = dif[0];
                            let mut min_index = 0usize;
                            dif[0] = 0;
                            #[allow(clippy::needless_range_loop)]
                            for candidate in 1..dif.len() {
                                if dif[candidate] < min_dif {
                                    min_dif = dif[candidate];
                                    min_index = candidate;
                                }
                                dif[candidate] = 0;
                            }
                            match min_index {
                                1 if k1 >= -16 => k1 -= 1,
                                2 if k1 < 16 => k1 += 1,
                                3 if k2 >= -16 => k2 -= 1,
                                4 if k2 < 16 => k2 += 1,
                                5 if k3 >= -16 => k3 -= 1,
                                6 if k3 < 16 => k3 += 1,
                                _ => {}
                            }
                        }

                        byte_count += 1;
                        index += channels;
                    }
                }

                Self::commit_media_scratch(data, scratch, data_size);
            }
        }

        Ok(())
    }

    fn flush_ready_output_to_writer<W: Write + ?Sized>(
        &mut self,
        writer: &mut W,
        final_flush: bool,
    ) -> RarResult<()> {
        loop {
            let written_border = self.window.total_flushed();
            let total_written = self.window.total_written();

            if self.pending_vm_filters.is_empty() {
                let total_written = self.window.total_written();
                // Kept from the `flush_to_writer` this replaced: an unflushed
                // span wider than the dictionary means the ring has already
                // overwritten output nobody has read.
                if total_written - written_border > self.window.dict_size() as u64 {
                    return Err(RarError::Io(std::io::Error::new(
                        std::io::ErrorKind::InvalidData,
                        format!(
                            "window overrun: {} unflushed bytes exceeds dictionary size {}",
                            total_written - written_border,
                            self.window.dict_size()
                        ),
                    )));
                }
                self.write_raw_span(total_written, writer)?;
                return Ok(());
            }

            let next_start = self.pending_vm_filters[0].block_start_total;
            if next_start < written_border {
                // A later same-start filter can remain after a VMSF_NONE program
                // suppresses the block to zero bytes. Once the raw block has
                // been flushed, the later filter is inert.
                self.pending_vm_filters.remove(0);
                continue;
            }

            let raw_len = next_start.saturating_sub(written_border);
            if raw_len > 0 {
                self.write_raw_span(next_start, writer)?;
                if self.window.total_flushed() == written_border {
                    // The prefix is not in the window yet; nothing moved, so
                    // looping again would spin.
                    return Ok(());
                }
                continue;
            }

            let block_length = self.pending_vm_filters[0].block_length as u64;
            let block_end =
                next_start
                    .checked_add(block_length)
                    .ok_or_else(|| RarError::CorruptArchive {
                        detail: "RAR4: VM filter block end overflow".into(),
                    })?;
            if block_end > total_written {
                if final_flush {
                    // Leave the write border at the incomplete filter so damaged
                    // streams surface later through size/CRC validation instead
                    // of a filter-specific error.
                    return Ok(());
                }
                return Ok(());
            }

            let filter_block_length = self.pending_vm_filters[0].block_length;
            // `VM_MEM_SIZE` itself is in range: the VM copies the block into
            // its memory unmasked and only the *reported* filtered size is
            // masked, so a `0x40000` block is staged, transformed and then
            // emitted as zero bytes.
            if filter_block_length > VM_MEM_SIZE {
                return Err(RarError::CorruptArchive {
                    detail: format!(
                        "RAR4: VM filter block length {filter_block_length} exceeds maximum {VM_MEM_SIZE}"
                    ),
                });
            }

            // Staged through the decoder's own scratch: a filtered block is
            // copied out of the window, transformed and written without any
            // per-block allocation.
            self.window.copy_output_into(
                next_start,
                filter_block_length,
                &mut self.filter_scratch,
            )?;
            let mut chain_len = 0usize;
            while chain_len < self.pending_vm_filters.len() {
                let filter = &self.pending_vm_filters[chain_len];
                if filter.block_start_total != next_start
                    || filter.block_length != self.filter_scratch.len()
                {
                    break;
                }
                if filter.filter_type == Rar4StandardFilter::None {
                    self.filter_scratch.clear();
                } else {
                    // The VM sizes both the transform and its output from
                    // `InitR[4]`, not from the staged block. `ReadVMCode` seeds
                    // `InitR[4]` with `BlockLength` (unpack30.cpp:462) and then
                    // lets the `FirstByte & 0x10` init-mask loop overwrite any
                    // of `R0..R6` — index 4 included (unpack30.cpp:464-471) —
                    // so a crafted stream decouples the two. `RarVM::Execute`
                    // then runs the filter on `R[4]` bytes and reports
                    // `InitR[4] & VM_MEMMASK` as the filtered size
                    // (rarvm.cpp:24-36). Real RAR encoders only ever set R0/R1,
                    // which is why the two agree on every archive a writer
                    // produces.
                    let vm_data_size = filter.init_regs[4] as usize;
                    // `VM.SetMemory` copied `BlockLength` bytes to offset 0 and
                    // left the rest of the VM's `Mem` buffer alone
                    // (rarvm.cpp:107-117), so an `R[4]` beyond the staged block
                    // reads VM memory the oracle never initialized. rarpar
                    // defines those bytes as zero to stay deterministic.
                    self.filter_scratch.resize(vm_data_size.min(VM_MEM_SIZE), 0);
                    Self::execute_standard_filter(
                        filter,
                        vm_data_size,
                        self.current_file_written_size,
                        &mut self.filter_scratch,
                        &mut self.media_scratch,
                    )?;
                    // Only the emitted span is masked; the next filter in the
                    // chain is matched against this masked size, exactly as the
                    // oracle matches `NextFilter->BlockLength` against
                    // `FilteredDataSize` (unpack30.cpp:578-580).
                    self.filter_scratch.truncate(vm_data_size & VM_MEM_MASK);
                }
                chain_len += 1;
            }

            // No clamp: the oracle hands `FilteredDataSize` straight to
            // `UnpWrite` and adds all of it to `WrittenFileSize`
            // (unpack30.cpp:597-599), so a filtered block is emitted in full
            // even when it carries the member past its declared size.
            writer
                .write_all(&self.filter_scratch)
                .map_err(RarError::Io)?;
            self.current_file_emitted = self
                .current_file_emitted
                .saturating_add(self.filter_scratch.len() as u64);
            self.current_file_written_size = self
                .current_file_written_size
                .saturating_add(self.filter_scratch.len() as u64);
            self.window.mark_flushed(block_end);
            self.pending_vm_filters.drain(..chain_len);
        }
    }

    pub fn decompress_reader_to_writer<Rd: std::io::Read, W: Write>(
        &mut self,
        input: Rd,
        unpacked_size: u64,
        writer: &mut W,
    ) -> RarResult<u64> {
        if unpacked_size == 0 {
            return Ok(0);
        }

        // Each solid member's data area is an independent byte-aligned
        // bitstream: reset the bit input for every file (solid or not) and
        // discard any leftover from the previous area.
        // Only decoder state (window, tables, block type, PPM model and its
        // range coder registers) persists.
        //
        // The reader is new per member but its 512 KiB buffer is recycled: it
        // is taken here and handed back on every exit path, error included.
        let buf = self.take_input_buffer();
        let mut reader = StreamingBitReader::with_buffer(input, buf);
        let result = self.decompress_to_writer_with_reader(&mut reader, unpacked_size, writer);
        self.recycle_input_buffer(reader.into_buffer());
        result
    }

    fn decompress_to_writer_with_reader<R: BitRead, W: Write>(
        &mut self,
        reader: &mut R,
        unpacked_size: u64,
        writer: &mut W,
    ) -> RarResult<u64> {
        if unpacked_size == 0 {
            return Ok(0);
        }

        if !self.tables_read {
            self.read_tables(reader)?;
        }

        self.begin_file_decode(unpacked_size);
        let mut output_size: u64 = 0;
        let flush_threshold = self.flush_threshold();
        let mut progress = Rar4RoundProgress::new(reader, output_size);
        'member: loop {
            while output_size < self.decode_limit() {
                if reader.bits_remaining() < 1 {
                    break;
                }

                match self.block_type {
                    BlockType::Lz => {
                        let limit = self.decode_limit();
                        output_size = self.decode_lz_symbols(
                            reader,
                            limit,
                            output_size,
                            Some(flush_threshold),
                        )?;
                    }
                    BlockType::Ppm => {
                        let limit = self.decode_limit();
                        output_size = self.decode_ppm_symbols(
                            reader,
                            limit,
                            output_size,
                            Some(flush_threshold),
                            writer,
                        )?;
                    }
                }
                progress.round(reader, output_size)?;

                if self.window.unflushed_bytes() as usize >= flush_threshold {
                    self.flush_ready_output_to_writer(writer, false)?;
                }

                if self.member_decode_done || self.size_stop_reached() {
                    break;
                }
            }

            if self.member_decode_done || output_size < unpacked_size {
                break 'member;
            }
            if !self.consume_solid_end_marker(reader)? {
                break 'member;
            }
        }
        self.flush_ready_output_to_writer(writer, true)?;
        Ok(self.current_file_emitted)
    }

    /// The oracle's post-flush size stop: `WrittenFileSize > DestUnpSize`
    /// ends the member's decode (unpack30.cpp:64-65).
    ///
    /// It is *strictly* greater, so a member whose output lands exactly on the
    /// declared size keeps decoding and reaches its end-of-file marker, which
    /// is what leaves `tables_read` right for the next solid member.
    fn size_stop_reached(&self) -> bool {
        self.current_file_written_size > self.current_file_unpacked_size
    }

    /// Read Huffman tables from the bitstream (ReadTables30 equivalent).
    ///
    /// Byte-aligns first, then reads:
    /// 1. Block type flag (PPM or LZ)
    /// 2. Table inheritance flag
    /// 3. BC code lengths (20 x 4-bit, with 15+zero_count special case)
    /// 4. Main code lengths using BC table (delta encoded)
    /// 5. Builds LD, DD, LDD, RD tables
    fn read_tables<R: BitRead>(&mut self, reader: &mut R) -> RarResult<()> {
        let build_table = |name: &str, lengths: &[u8]| {
            HuffmanTable::build(lengths).map_err(|err| RarError::CorruptArchive {
                detail: format!("RAR4: invalid {name} table: {err}"),
            })
        };

        // Align to byte boundary.
        reader.align_byte()?;

        if reader.bits_remaining() < 2 {
            return Err(RarError::CorruptArchive {
                detail: "RAR4: not enough data for table header".into(),
            });
        }

        // Bit 0: PPM flag (1=PPM block, 0=LZ block).
        let ppm_flag = reader.read_bits(1)?;
        if ppm_flag != 0 {
            self.block_type = BlockType::Ppm;
            return self.init_ppm(reader);
        }

        self.block_type = BlockType::Lz;

        // Bit 1: inherit previous tables (1=keep, 0=reset).
        let inherit = reader.read_bits(1)?;
        if inherit == 0 {
            self.code_lengths.fill(0);
        }

        // Reset low distance state on new tables.
        self.prev_low_dist = 0;
        self.low_dist_rep_count = 0;

        // Read BC table: 20 x 4-bit lengths.
        let mut bc_lengths = [0u8; BC];
        let mut i = 0;
        while i < BC {
            if reader.bits_remaining() < 4 {
                return Err(RarError::CorruptArchive {
                    detail: "RAR4: truncated BC table".into(),
                });
            }
            let length = reader.read_bits(4)? as u8;
            if length == 15 {
                let zero_count = reader.read_bits(4)? as usize;
                if zero_count == 0 {
                    // Literal 15.
                    bc_lengths[i] = 15;
                } else {
                    // Zero fill: zero_count + 2 entries.
                    let fill = zero_count + 2;
                    for _ in 0..fill {
                        if i < BC {
                            bc_lengths[i] = 0;
                            i += 1;
                        }
                    }
                    continue; // i already advanced
                }
            } else {
                bc_lengths[i] = length;
            }
            i += 1;
        }
        let bc_table = build_table("BC", &bc_lengths)?;

        // Read main code lengths using BC table (delta encoded).
        let mut i = 0;
        while i < HUFF_TABLE_SIZE {
            if reader.bits_remaining() < 1 {
                // Fail the whole table read when input runs out mid-table;
                // building from a partial array would leak stale lengths from
                // the previous block's tables (same hardening as the RAR5
                // reader in huffman.rs).
                return Err(RarError::CorruptArchive {
                    detail: format!(
                        "RAR4: truncated main code length table: {i} of {HUFF_TABLE_SIZE} lengths"
                    ),
                });
            }
            let number = bc_table
                .decode(reader)
                .map_err(|err| RarError::CorruptArchive {
                    detail: format!(
                        "RAR4: BC decode failed at total_written={}: {err}",
                        self.window.total_written()
                    ),
                })? as usize;
            if number < 16 {
                // Delta: add to previous value mod 16.
                self.code_lengths[i] = ((self.code_lengths[i] as usize + number) & 0xF) as u8;
                i += 1;
            } else if number < 18 {
                // Repeat previous value.
                let count = if number == 16 {
                    reader.read_bits(3)? as usize + 3
                } else {
                    reader.read_bits(7)? as usize + 11
                };
                if i == 0 {
                    return Err(RarError::CorruptArchive {
                        detail: "RAR4: repeat-previous at position 0".into(),
                    });
                }
                let prev = self.code_lengths[i - 1];
                for _ in 0..count {
                    if i >= HUFF_TABLE_SIZE {
                        break;
                    }
                    self.code_lengths[i] = prev;
                    i += 1;
                }
            } else {
                // Zero fill.
                let count = if number == 18 {
                    reader.read_bits(3)? as usize + 3
                } else {
                    reader.read_bits(7)? as usize + 11
                };
                for _ in 0..count {
                    if i >= HUFF_TABLE_SIZE {
                        break;
                    }
                    self.code_lengths[i] = 0;
                    i += 1;
                }
            }
        }

        // Build the four main tables.
        let mut offset = 0;
        self.ld_table = Some(build_table("LD", &self.code_lengths[offset..offset + NC])?);
        offset += NC;
        self.dd_table = Some(build_table("DD", &self.code_lengths[offset..offset + DC])?);
        offset += DC;
        self.ldd_table = Some(build_table(
            "LDD",
            &self.code_lengths[offset..offset + LDC],
        )?);
        offset += LDC;
        self.rd_table = Some(build_table("RD", &self.code_lengths[offset..offset + RC])?);

        self.tables_read = true;
        Ok(())
    }

    /// Consume the code that follows a member's last output symbol.
    ///
    /// The oracle's size check is strictly `WrittenFileSize > DestUnpSize`
    /// (unpack30.cpp:64), so after the final output symbol it still decodes the
    /// next code. Two things live there:
    ///
    /// * code 256, whose new-file/new-table flags decide whether the next
    ///   member re-reads Huffman tables. Skipping it leaves `tables_read` stale
    ///   and desyncs every later solid member.
    /// * code 257, a VM filter packet. A block queued here covers data past the
    ///   declared size, and the oracle still applies it, so the caller has to
    ///   resume decoding far enough to complete the block.
    ///
    /// Returns whether that block moved the decode bound, i.e. whether the
    /// caller should re-enter its decode loop. A failed decode is not an error:
    /// at the true end of the stream there may be no code here at all.
    fn consume_solid_end_marker<R: BitRead>(&mut self, reader: &mut R) -> RarResult<bool> {
        if !matches!(self.block_type, BlockType::Lz) || !self.tables_read {
            return Ok(false);
        }
        let number = {
            let Some(ld) = self.ld_table.as_ref() else {
                return Ok(false);
            };
            match ld.decode(reader) {
                Ok(number) => number as usize,
                Err(_) => return Ok(false),
            }
        };
        if number == 256 {
            self.read_end_of_block(reader)?;
            return Ok(false);
        }
        if number == 257 {
            let before = self.decode_limit();
            if !self.read_vm_code(
                reader,
                self.window.total_written() - self.current_file_base_total,
            )? {
                self.member_decode_done = true;
                return Ok(false);
            }
            return Ok(self.decode_limit() > before);
        }
        Ok(false)
    }

    /// Decode symbols out of one leased input span, if the reader can lend one.
    ///
    /// Borrows the tables and the window as disjoint fields, copies the small
    /// mutable state into locals, and writes everything back before returning
    /// — including on the error path, so a failed match leaves the decoder
    /// exactly where the per-symbol path would have left it.
    fn lease_fast_symbols<R: BitRead>(
        &mut self,
        reader: &mut R,
        decode_limit: u64,
        output_size: &mut u64,
        yield_threshold: Option<usize>,
    ) -> RarResult<Option<Rar4FastExit>> {
        // A missing table is an error the per-symbol path already reports with
        // the table's name; do not duplicate that here. This guard and the
        // reader's own span test are all the per-symbol fallback pays.
        if self.ld_table.is_none()
            || self.dd_table.is_none()
            || self.ldd_table.is_none()
            || self.rd_table.is_none()
        {
            return Ok(None);
        }

        // Everything below runs only once a span has actually been lent, so
        // declining a lease costs nothing beyond the guard above.
        let leased = reader.lease_lz_span(|span| {
            let mut state = Rar4FastState {
                dist_cache: self.dist_cache,
                last_length: self.last_length,
                low_dist_rep_count: self.low_dist_rep_count,
                prev_low_dist: self.prev_low_dist,
            };
            let pending_head = self
                .pending_vm_filters
                .first()
                .map(|filter| (filter.block_start_total, filter.block_length));

            let outcome = {
                let tables = Rar4FastTables {
                    ld: self.ld_table.as_ref().expect("LD table checked above"),
                    dd: self.dd_table.as_ref().expect("DD table checked above"),
                    ldd: self.ldd_table.as_ref().expect("LDD table checked above"),
                    rd: self.rd_table.as_ref().expect("RD table checked above"),
                    ddecode: &self.ddecode,
                    dbits: &self.dbits,
                };
                let mut sink = Rar4WindowSink {
                    window: &mut self.window,
                    yield_threshold,
                    pending_head,
                };
                run_fast_symbols(
                    span,
                    &tables,
                    &mut state,
                    &mut sink,
                    decode_limit,
                    output_size,
                )
            };

            self.dist_cache = state.dist_cache;
            self.last_length = state.last_length;
            self.low_dist_rep_count = state.low_dist_rep_count;
            self.prev_low_dist = state.prev_low_dist;
            outcome
        })?;

        match leased {
            None => Ok(None),
            Some(exit) => exit.map(Some),
        }
    }

    /// Run the arm for a symbol that needs the reader itself: 256 or 257.
    ///
    /// Shared by the per-symbol path and the leased-span path so the two
    /// cannot drift. Returns `false` when the member's decode ends here.
    fn handle_cold_symbol<R: BitRead>(
        &mut self,
        reader: &mut R,
        number: usize,
        output_size: u64,
    ) -> RarResult<bool> {
        if number == 256 {
            // End of block.
            let continue_decompressing = self.read_end_of_block(reader)?;
            if !continue_decompressing {
                // "New file" ends this member's decode; re-entering would
                // decode LZ symbols against the next member's stream.
                self.member_decode_done = true;
                return Ok(false);
            }
            return Ok(self.block_type == BlockType::Lz);
        }

        debug_assert_eq!(number, 257);
        if !self.read_vm_code(reader, output_size)? {
            // Truncated VM code packet: unpack30.cpp:210-215 breaks out
            // of the main loop and returns the partial output.
            self.member_decode_done = true;
            return Ok(false);
        }
        Ok(true)
    }

    /// `output_size` is the oracle's `UnpPtr` measured from the file start, so
    /// it counts every byte the match copies into the dictionary. What of it
    /// reaches the caller is the write layer's decision, not this loop's.
    fn decode_lz_symbols<R: BitRead>(
        &mut self,
        reader: &mut R,
        decode_limit: u64,
        mut output_size: u64,
        yield_threshold: Option<usize>,
    ) -> RarResult<u64> {
        'stream: while output_size < decode_limit {
            // Fast path: decode as many symbols as the reader can lend input
            // for. The per-symbol path below runs only for the last
            // `LZ_SPAN_SLACK_BYTES` of each buffer fill and for readers that
            // cannot lend a span at all.
            while let Some(exit) =
                self.lease_fast_symbols(reader, decode_limit, &mut output_size, yield_threshold)?
            {
                match exit {
                    // A fresh lease starts past the border and declines, which
                    // is what drops through to the per-symbol path.
                    Rar4FastExit::Border => continue,
                    Rar4FastExit::Complete | Rar4FastExit::Yield => break 'stream,
                    Rar4FastExit::Cold(number) => {
                        if !self.handle_cold_symbol(reader, number, output_size)? {
                            break 'stream;
                        }
                    }
                }
            }

            if !reader.has_bits() {
                break;
            }

            let number = self
                .ld_table
                .as_ref()
                .ok_or_else(|| missing_table("LD"))?
                .decode(reader)
                .map_err(|err| decode_failed_at("LD", output_size, &err))?
                as usize;
            let mut should_check_yield = false;

            if number < 256 {
                // Literal byte (most common — first).
                self.window.put_byte(number as u8);
                output_size += 1;
                should_check_yield = true;
            } else if number >= 271 {
                // Regular match: decode length then distance.
                let length_idx = number - 271;
                // The LD table is built from exactly `NC` (299) code lengths and
                // `HuffmanTable::decode` cannot return a symbol at or past
                // `num_symbols`, so `number - 271` is always below LDECODE's 28.
                debug_assert!(
                    length_idx < LDECODE.len(),
                    "length index out of range: {length_idx}"
                );
                let mut length = LDECODE[length_idx] as usize + 3;
                let lbits = LBITS[length_idx];
                if lbits > 0 {
                    length += reader.read_bits(lbits)? as usize;
                }

                let distance = self.decode_distance(reader)?;

                // Distance-based length adjustment.
                if distance >= 0x2000 {
                    length += 1;
                    if distance >= 0x40000 {
                        length += 1;
                    }
                }

                self.insert_old_dist(distance);
                self.last_length = length;
                self.window.copy(distance, length)?;
                output_size += length as u64;
                should_check_yield = true;
            } else if number == 256 || number == 257 {
                // End of block and VM filter code; shared with the fast path.
                if !self.handle_cold_symbol(reader, number, output_size)? {
                    break;
                }
            } else if number == 258 {
                // Repeat previous match.
                if self.last_length != 0 {
                    let distance = self.dist_cache[0];
                    self.window.copy(distance, self.last_length)?;
                    output_size += self.last_length as u64;
                    should_check_yield = true;
                }
            } else if number < 263 {
                // Repeat distance from cache (259-262).
                let cache_idx = number - 259;
                let distance = self.dist_cache[cache_idx];

                // Rotate cache.
                for j in (1..=cache_idx).rev() {
                    self.dist_cache[j] = self.dist_cache[j - 1];
                }
                self.dist_cache[0] = distance;

                // Decode length from RD table.
                let length_number = self
                    .rd_table
                    .as_ref()
                    .ok_or_else(|| missing_table("RD"))?
                    .decode(reader)
                    .map_err(|err| decode_failed_at("RD", output_size, &err))?
                    as usize;
                // The RD table is built from exactly `RC` (28) code lengths,
                // which is LDECODE's length, and `HuffmanTable::decode` cannot
                // return a symbol at or past `num_symbols`.
                debug_assert!(
                    length_number < LDECODE.len(),
                    "RD length index out of range: {length_number}"
                );
                let mut length = LDECODE[length_number] as usize + 2; // +2 for cache refs
                let lbits = LBITS[length_number];
                if lbits > 0 {
                    length += reader.read_bits(lbits)? as usize;
                }

                self.last_length = length;
                self.window.copy(distance, length)?;
                output_size += length as u64;
                should_check_yield = true;
            } else if number < 272 {
                // Short match (263-270): length=2, decode short distance.
                let sd_idx = number - 263;
                let mut distance = SDDECODE[sd_idx] as usize + 1;
                let sd_bits = SDBITS[sd_idx];
                if sd_bits > 0 {
                    distance += reader.read_bits(sd_bits)? as usize;
                }

                self.insert_old_dist(distance);
                self.last_length = 2;
                self.window.copy(distance, 2)?;
                output_size += 2;
                should_check_yield = true;
            } else {
                // Unreachable: `number` is below the LD table's 299 symbols,
                // 271..299 is taken by the match arm above, 256/257/258 are
                // explicit, and the two arms before this one cover 259..271.
                debug_assert!(false, "invalid symbol: {number}");
            }

            if should_check_yield
                && let Some(threshold) = yield_threshold
                && self.window.unflushed_bytes() as usize >= threshold
            {
                // Yielding here asks the caller to flush. While the queue head
                // pins the write border there is nothing for it to flush, and
                // the border can only move once this loop has decoded the rest
                // of the head's block — so the caller would flush nothing and
                // immediately re-enter, once per symbol. Keep decoding in
                // place instead; every other exit from this loop (end of
                // block, new file, truncated VM code, input exhaustion) is
                // untouched, and the yield fires as soon as a flush could
                // actually make progress.
                if self.flush_is_pinned_by_pending_head() {
                    continue;
                }
                break;
            }
        }

        Ok(output_size)
    }

    /// True exactly when a flush attempt right now would move nothing.
    ///
    /// Mirrors the three conditions under which
    /// [`Self::flush_ready_output_to_writer`] returns without writing: the
    /// queue is non-empty, its head starts precisely at the write border (a
    /// head *past* the border lets the prefix flush make progress, and one
    /// *behind* it is dropped), and the head's block is not fully decoded yet.
    ///
    /// The overrun bound keeps the corrupt-stream guard in the chunked caller
    /// (`unflushed > dict_size`) reachable at the same point it is today: past
    /// that size the loop yields normally and the caller raises the error.
    fn flush_is_pinned_by_pending_head(&self) -> bool {
        let Some(head) = self.pending_vm_filters.first() else {
            return false;
        };
        head.block_start_total == self.window.total_flushed()
            && head
                .block_start_total
                .saturating_add(head.block_length as u64)
                > self.window.total_written()
            && self.window.unflushed_bytes() <= self.window.dict_size() as u64
    }

    /// Decode a full distance value from DD and LDD tables.
    fn decode_distance<R: BitRead>(&mut self, reader: &mut R) -> RarResult<usize> {
        let dist_number = self
            .dd_table
            .as_ref()
            .ok_or_else(|| missing_table("DD"))?
            .decode(reader)
            .map_err(|err| decode_failed("DD", &err))? as usize;
        // The DD table is built from exactly `DC` (60) code lengths — the size
        // of `ddecode`/`dbits` — and `HuffmanTable::decode` cannot return a
        // symbol at or past `num_symbols`.
        debug_assert!(
            dist_number < DC,
            "distance code out of range: {dist_number}"
        );

        let mut distance = self.ddecode[dist_number] as usize + 1;
        let bits = self.dbits[dist_number];

        if bits > 0 {
            if dist_number > 9 {
                // Complex case: high bits from bitstream, low 4 bits from LDD table.
                if bits > 4 {
                    let high_bits = bits - 4;
                    distance += (reader.read_bits(high_bits)? as usize) << 4;
                }

                if self.low_dist_rep_count > 0 {
                    self.low_dist_rep_count -= 1;
                    distance += self.prev_low_dist;
                } else {
                    let low_dist = self
                        .ldd_table
                        .as_ref()
                        .ok_or_else(|| missing_table("LDD"))?
                        .decode(reader)
                        .map_err(|err| decode_failed("LDD", &err))?
                        as usize;
                    if low_dist == 16 {
                        // Repeat previous low distance.
                        self.low_dist_rep_count = LOW_DIST_REP_COUNT - 1;
                        distance += self.prev_low_dist;
                    } else {
                        distance += low_dist;
                        self.prev_low_dist = low_dist;
                    }
                }
            } else {
                // Simple case: just read extra bits directly.
                distance += reader.read_bits(bits)? as usize;
            }
        }

        Ok(distance)
    }

    /// Insert a new distance into the old distance cache (rotate right).
    fn insert_old_dist(&mut self, distance: usize) {
        self.dist_cache[3] = self.dist_cache[2];
        self.dist_cache[2] = self.dist_cache[1];
        self.dist_cache[1] = self.dist_cache[0];
        self.dist_cache[0] = distance;
    }

    /// Handle end-of-block marker (symbol 256).
    ///
    /// Returns true if decompression should continue (new tables read),
    /// false if this is the end of file.
    fn read_end_of_block<R: BitRead>(&mut self, reader: &mut R) -> RarResult<bool> {
        if reader.bits_remaining() < 1 {
            return Ok(false);
        }

        let bit = reader.read_bits(1)?;
        if bit != 0 {
            // "1" — no new file, new table immediately.
            self.tables_read = false;
            self.read_tables(reader)?;
            return Ok(true);
        }

        // "0x" — new file.
        if reader.bits_remaining() < 1 {
            return Ok(false);
        }
        let new_table_bit = reader.read_bits(1)?;
        self.tables_read = new_table_bit == 0;
        Ok(false)
    }

    /// Read VM filter code (symbol 257) and queue a standard filter block.
    ///
    /// Returns `false` when the packet is truncated. `ReadVMCode` answers input
    /// exhaustion with `return false`, which breaks the unpack loop and ends the
    /// member with whatever was already decoded (unpack30.cpp:210-215) — no
    /// error. Malformed VM *data* that `add_vm_code` rejects still errors:
    /// rarpar is deliberately stricter than the oracle there.
    fn read_vm_code<R: BitRead>(&mut self, reader: &mut R, output_size: u64) -> RarResult<bool> {
        if !reader.has_exact_bits(8)? {
            return Ok(false);
        }
        let first_byte = reader.read_bits(8)? as u8;
        // `decode_vm_code_length` consumes one further byte for the 7 form and
        // two for the 8 form; check them here so a short packet stops the
        // member instead of being mistaken for a malformed length.
        let extra_length_bytes: usize = match (first_byte & 7) + 1 {
            7 => 1,
            8 => 2,
            _ => 0,
        };
        if !reader.has_exact_bits(extra_length_bytes * 8)? {
            return Ok(false);
        }
        let length = Self::decode_vm_code_length(first_byte, || Ok(reader.read_bits(8)? as u8))?;
        let mut code = Vec::with_capacity(length);
        for _ in 0..length {
            if !reader.has_exact_bits(8)? {
                return Ok(false);
            }
            code.push(reader.read_bits(8)? as u8);
        }
        self.add_vm_code(first_byte, &code, output_size)?;
        Ok(true)
    }

    /// Initialize a PPMd block from the RAR3 DecodeInit header.
    ///
    /// The PPM flag bit has already been consumed. The remaining 7 bits of that
    /// byte plus subsequent bytes form the DecodeInit header:
    /// - Bits 0-4: max order value
    /// - Bit 5: reset flag (reinitialize model)
    /// - Bit 6: new escape character flag
    /// - If reset: next byte = allocator size in MB
    /// - If bit 6: next byte = new escape character
    /// - Then the range coder reads its init bytes from the stream
    fn init_ppm<R: BitRead>(&mut self, reader: &mut R) -> RarResult<()> {
        // A new PPMd block header always restarts the range coder, which
        // reads its init bytes after the header; nothing resumes.
        self.ppm_resume = false;

        // The PPM flag (bit 7) was consumed as 1 bit. Read remaining 7 bits
        // to reconstruct the MaxOrder byte (bit 7 is always 1 but unused).
        if reader.bits_remaining() < 7 {
            return Err(RarError::CorruptArchive {
                detail: "RAR4: truncated PPMd init header".into(),
            });
        }
        let max_order_byte = reader.read_bits(7)? as u8;

        let reset = (max_order_byte & 0x20) != 0;
        let new_esc = (max_order_byte & 0x40) != 0;

        let max_mb = if reset {
            reader.read_bits(8)? as usize
        } else {
            if !self.ppm.has_model() {
                return Err(RarError::CorruptArchive {
                    detail: "RAR4: PPMd block without model (no reset)".into(),
                });
            }
            0
        };

        if new_esc {
            self.ppm_esc_char = reader.read_bits(8)? as u8;
        }

        let params = if reset {
            let mut order = (max_order_byte & 0x1F) as usize + 1;
            if order > 16 {
                order = 16 + (order - 16) * 3;
            }
            if order < 2 {
                return Err(RarError::CorruptArchive {
                    detail: "RAR4: PPMd order too small".into(),
                });
            }
            let mem_mb = max_mb + 1;
            let arena = (mem_mb as u64) << 20;
            if arena > self.ppm_arena_limit {
                // Checked before `start_block`, which is where the arena is
                // allocated. Drop the model, as a failed restart poisons
                // `RarPpmd`, so that no later block continues it.
                return Err(self.reject_ppm_arena("block declares", arena));
            }
            self.ppm_arena_declared = arena;
            Some(PpmParams::rar(order as u32, mem_mb as u32).map_err(ppm_error)?)
        } else {
            None
        };
        self.ppm_block_symbols = 0;
        self.ppm.start_block(params).map_err(ppm_error)?;

        Ok(())
    }

    /// Drop the PPMd model, so that no later block continues it, and build
    /// the limit error for a `arena`-byte model arena.
    fn reject_ppm_arena(&mut self, what: &str, arena: u64) -> RarError {
        self.ppm.forget();
        self.ppm_arena_declared = 0;
        self.ppm_resume = false;
        RarError::ResourceLimit {
            detail: format!(
                "RAR4: PPMd {what} a {arena}-byte model arena, above the \
                 {}-byte max_ppmd_arena_size limit",
                self.ppm_arena_limit
            ),
        }
    }

    /// Decode PPMd symbols until block switch, EOF, or output complete.
    ///
    /// The model runs literals straight out of the reader's buffered input
    /// (see [`ppm_input`]) up to the escape character; the commands after an
    /// escape are read here one symbol at a time, as `Unpack29` does.
    ///
    /// The loop flushes ready output to `writer` itself whenever the
    /// unflushed window span reaches `yield_threshold`, and returns to the
    /// caller only when the block or the member ends.
    fn decode_ppm_symbols<R: BitRead, W: Write + ?Sized>(
        &mut self,
        reader: &mut R,
        decode_limit: u64,
        output_size: u64,
        yield_threshold: Option<usize>,
        writer: &mut W,
    ) -> RarResult<u64> {
        if !self.ppm_resume && reader.bits_remaining() < 32 {
            return Ok(output_size);
        }
        if !self.ppm.has_model() {
            self.block_type = BlockType::Lz;
            return Ok(output_size);
        }
        // The reset-header check in `init_ppm` bounds a model when it starts,
        // but a member can continue the previous member's model without one:
        // by resuming a block that member ended inside, or through a header
        // without the reset flag. Either way the model decodes nothing until
        // here, so the limit in force for this member bounds it here.
        if self.ppm_arena_declared > self.ppm_arena_limit {
            return Err(self.reject_ppm_arena("model continued with", self.ppm_arena_declared));
        }
        // A solid member boundary can fall inside a PPMd block; the decoder
        // keeps its coder registers across members, so the next member
        // resumes them instead of reading init bytes. Set again below only
        // when this member ends inside the block.
        self.ppm_resume = false;

        let mut ppm = std::mem::take(&mut self.ppm);
        let result = self.decode_ppm_run(
            &mut ppm,
            reader,
            decode_limit,
            output_size,
            yield_threshold,
            writer,
        );
        self.ppm = ppm;
        let (output_size, switch_to_lz_tables) = result?;

        if switch_to_lz_tables {
            self.read_tables(reader)?;
        }

        Ok(output_size)
    }

    /// The body of [`Self::decode_ppm_symbols`], over the decoder taken out
    /// of `self`. Returns the output size and whether an escape switched
    /// the stream to LZ.
    fn decode_ppm_run<R: BitRead, W: Write + ?Sized>(
        &mut self,
        ppm: &mut RarPpmd,
        reader: &mut R,
        decode_limit: u64,
        mut output_size: u64,
        yield_threshold: Option<usize>,
        writer: &mut W,
    ) -> RarResult<(u64, bool)> {
        let esc = self.ppm_esc_char;
        let mut switch_to_lz_tables = false;
        let mut end_marker_seen = false;
        let mut ppm_corrupt = false;
        let mut literals = [0u8; 4096];
        // F5 stall accounting, only touched inside the `esc,3` arm.
        let mut zero_output_vm_escapes = 0usize;
        let mut last_vm_escape_output: Option<u64> = None;

        while output_size < decode_limit {
            let mut room = (decode_limit - output_size).min(literals.len() as u64) as usize;
            if let Some(threshold) = yield_threshold {
                if self.window.unflushed_bytes() as usize >= threshold {
                    self.flush_ready_output_to_writer(writer, false)?;
                }
                // Literals stop at the threshold, so the window never holds
                // more than the threshold plus one escape command's copy.
                let unflushed = self.window.unflushed_bytes() as usize;
                room = room.min(threshold.saturating_sub(unflushed).max(1));
            }

            let (input, input_is_last) = ppm_input(reader, ppm)?;
            let offered = input.len();
            let step = match ppm.decode(input, input_is_last, &mut literals[..room], esc) {
                Ok(step) => step,
                Err(err) => {
                    ppm_fault(ppm, err, output_size)?;
                    // The end marker on the zeros past the last input: the
                    // coder took all of it, and the literals before the
                    // marker stand.
                    reader.consume_byte_span(offered);
                    // What the coder wrote before the marker is the front of
                    // the span it was given, and never more than that span.
                    let written = err.at.output.saturating_sub(self.ppm_block_symbols) as usize;
                    let span = &literals[..room];
                    let kept = span.get(..written).unwrap_or(span);
                    self.window.put_bytes(kept);
                    output_size += kept.len() as u64;
                    ppm_corrupt = true;
                    break;
                }
            };
            reader.consume_byte_span(step.consumed);
            if step.produced != 0 {
                self.window.put_bytes(&literals[..step.produced]);
                output_size += step.produced as u64;
                self.ppm_block_symbols += step.produced as u64;
            }
            match step.status {
                RarStatus::Escape => self.ppm_block_symbols += 1,
                RarStatus::ModelEnd => {
                    ppm_corrupt = true;
                    break;
                }
                _ if step.consumed == 0 && step.produced == 0 => {
                    // `ppm_input` always offers a whole symbol's worth of
                    // input, so a call that does nothing cannot recur.
                    return Err(RarError::CorruptArchive {
                        detail: format!("RAR4: PPMd decode stalled at output offset {output_size}"),
                    });
                }
                _ => continue,
            }

            // Escape sequence — decode the command byte.
            let Some(next_ch) = ppm_symbol(ppm, &mut self.ppm_block_symbols, reader, output_size)?
            else {
                ppm_corrupt = true;
                break;
            };

            match next_ch {
                0 => {
                    switch_to_lz_tables = true;
                    break;
                }
                2 => {
                    // "End of file in PPM mode" leaves `Unpack29`'s
                    // main loop outright (unpack30.cpp:88-89), exactly
                    // as symbol 256's new-file flag does on the LZ
                    // side. This member is done; re-entering would
                    // decode the next member's stream.
                    end_marker_seen = true;
                    self.member_decode_done = true;
                    break;
                }
                3 => {
                    // `read_vm_code_ppm` queues a filter; it never
                    // advances `output_size`. A stream of `esc,3` with
                    // zero-length VM code therefore spins this loop
                    // without ever reaching `output_size < decode_limit`
                    // again. Counted here, in the escape arm, so the
                    // literal and match paths pay nothing; the reset is
                    // implicit in comparing against the output offset of
                    // the previous escape rather than clearing a counter
                    // from the fast path.
                    if last_vm_escape_output == Some(output_size) {
                        zero_output_vm_escapes += 1;
                        if zero_output_vm_escapes > PPM_MAX_ZERO_OUTPUT_VM_ESCAPES {
                            return Err(RarError::CorruptArchive {
                                detail: format!(
                                    "RAR4 PPMd queued {zero_output_vm_escapes} VM filters \
                                     at output offset {output_size} without emitting a byte"
                                ),
                            });
                        }
                    } else {
                        zero_output_vm_escapes = 0;
                        last_vm_escape_output = Some(output_size);
                    }
                    if !self.read_vm_code_ppm(ppm, reader, output_size)? {
                        ppm_corrupt = true;
                        break;
                    }
                }
                4 => {
                    let mut distance: u32 = 0;
                    let mut length: u32 = 0;
                    let mut failed = false;
                    for i in 0..4 {
                        let Some(b) =
                            ppm_symbol(ppm, &mut self.ppm_block_symbols, reader, output_size)?
                        else {
                            failed = true;
                            break;
                        };
                        if i == 3 {
                            length = b as u32;
                        } else {
                            distance = (distance << 8) | u32::from(b);
                        }
                    }
                    if failed {
                        ppm_corrupt = true;
                        break;
                    }
                    let copy_len = (length + 32) as usize;
                    let copy_dist = (distance + 2) as usize;
                    self.window.copy(copy_dist, copy_len)?;
                    output_size += copy_len as u64;
                }
                5 => {
                    let Some(len_byte) =
                        ppm_symbol(ppm, &mut self.ppm_block_symbols, reader, output_size)?
                    else {
                        ppm_corrupt = true;
                        break;
                    };
                    let copy_len = usize::from(len_byte) + 4;
                    self.window.copy(1, copy_len)?;
                    output_size += copy_len as u64;
                }
                _ => {
                    // Any other command byte: the escape character itself
                    // is the literal, and the command byte is dropped.
                    self.window.put_bytes(&[esc]);
                    output_size += 1;
                }
            }
        }

        if ppm_corrupt {
            // SafePPMDecodeChar (unpack30.cpp:1-13, and the inlined copy at
            // unpack30.cpp:77-83): reset the possibly corrupt PPM structures
            // and fall back to the more fail-proof LZ mode. The oracle's
            // caller then breaks out of the unpack loop, so the member ends
            // with the output decoded so far instead of an error.
            ppm.cleanup().map_err(ppm_error)?;
            // `cleanup` restarts the model over a one-MiB arena.
            self.ppm_arena_declared = 1 << 20;
            self.block_type = BlockType::Lz;
            self.member_decode_done = true;
        }

        if !ppm_corrupt && !switch_to_lz_tables && matches!(self.block_type, BlockType::Ppm) {
            // The output check is strictly `Written > DestSize`, so
            // the esc,2 end-of-file marker following a member's last
            // output byte is consumed before its decode ends. Consume it
            // here when the loop stopped on exact output completion.
            if !end_marker_seen && output_size >= self.current_file_unpacked_size {
                let symbols = &mut self.ppm_block_symbols;
                if let Ok(Some(ch)) = ppm_symbol(ppm, symbols, reader, output_size) {
                    if ch == esc {
                        // Subcode 2 = end of file; anything else only
                        // occurs in malformed streams.
                        let _ = ppm_symbol(ppm, symbols, reader, output_size);
                    }
                }
            }

            // The member's output ended while the PPMd block continues;
            // the next solid member resumes the coder.
            self.ppm_resume = true;
        }

        Ok((output_size, switch_to_lz_tables))
    }

    /// Read VM filter code in PPM mode and queue a standard filter block.
    ///
    /// Returns `false` when the model reported corruption. `ReadVMCodePPM`
    /// reads every byte through `SafePPMDecodeChar` and answers its `-1` with
    /// `return false` (unpack30.cpp:104-131), which the caller turns into the
    /// same CleanUp + `BLOCK_LZ` + end-of-member handling a corrupt literal
    /// gets — not an archive error. Malformed VM *data* that `add_vm_code`
    /// rejects still errors: rarpar is deliberately stricter there, matching
    /// [`Self::read_vm_code`].
    fn read_vm_code_ppm<R: BitRead>(
        &mut self,
        ppm: &mut RarPpmd,
        reader: &mut R,
        output_size: u64,
    ) -> RarResult<bool> {
        let corrupt = std::cell::Cell::new(false);
        let symbols = &mut self.ppm_block_symbols;
        let mut read_model_byte = |ppm: &mut RarPpmd, reader: &mut R| -> RarResult<u8> {
            match ppm_symbol(ppm, symbols, reader, output_size)? {
                Some(byte) => Ok(byte),
                None => {
                    corrupt.set(true);
                    Ok(0)
                }
            }
        };

        let first_byte = read_model_byte(ppm, reader)?;
        if corrupt.get() {
            return Ok(false);
        }

        // A corrupt length byte reads back as 0, which can make the length
        // decode itself fail; that failure belongs to the corruption, not to
        // the stream, so it degrades rather than erroring.
        let length = match Self::decode_vm_code_length(first_byte, || read_model_byte(ppm, reader))
        {
            Ok(length) => length,
            Err(_) if corrupt.get() => return Ok(false),
            Err(err) => return Err(err),
        };
        if corrupt.get() {
            return Ok(false);
        }

        let mut code = Vec::with_capacity(length);
        for _ in 0..length {
            code.push(read_model_byte(ppm, reader)?);
            if corrupt.get() {
                return Ok(false);
            }
        }

        self.add_vm_code(first_byte, &code, output_size)?;
        Ok(true)
    }

    /// Prepare for solid continuation (keep window state, reset block state).
    ///
    /// `LowDistRepCount`/`PrevLowDist` are deliberately **not** cleared here:
    /// the oracle resets them only in the LZ branch of `ReadTables30`
    /// (unpack30.cpp:647-648), which [`Self::read_tables`] already mirrors. A
    /// solid member that inherits its tables also inherits this state.
    pub fn prepare_solid_continuation(&mut self) {
        // Tables are kept across solid continuation.
        // Window state is preserved.
        self.pending_vm_filters.clear();
        self.current_file_base_total = self.window.total_written();
        self.current_file_written_size = 0;
    }

    /// Prepare this cached decoder for the next member of the archive.
    ///
    /// Mirrors `Unpack::DoUnpack` dispatching on the per-file solid flag plus
    /// `UnpInitData(Solid)`/`UnpInitData30(Solid)` (unpack.cpp:192-228,
    /// unpack30.cpp:741-768). A non-solid member restarts every adaptive
    /// structure **without** giving up an allocation: the window is re-pointed
    /// through [`Window::reset_for_reuse`] (no memset), and the PPMd model is
    /// kept so its arena survives — the oracle likewise keeps `ModelPPM`
    /// across files, with `DecodeInit` restarting it and `StartSubAllocator`
    /// early-outing on an unchanged size (suballoc.cpp:79-83).
    pub fn prepare_member(&mut self, solid: bool, dict_size: usize) -> RarResult<()> {
        if solid {
            self.ensure_solid_dict_compat(dict_size)?;
            self.prepare_solid_continuation();
            return Ok(());
        }

        // No memset: `reset_for_reuse` documents why the window's own
        // first-window guard makes leftover bytes unreachable.
        self.window.reset_for_reuse(dict_size)?;

        self.dist_cache = [usize::MAX; 4];
        self.last_length = 0;
        self.carried_old_dist_ptr = 0;
        self.carried_last_dist = usize::MAX;
        self.ld_table = None;
        self.dd_table = None;
        self.ldd_table = None;
        self.rd_table = None;
        self.code_lengths.fill(0);
        self.tables_read = false;
        self.block_type = BlockType::Lz;
        self.ppm_esc_char = 2;
        // InitFilters30(false): filter definitions, their memos and the queued
        // blocks all go away for a non-solid member.
        self.reset_vm_filter_state();
        self.ppm_resume = false;
        // `ppm` is intentionally retained; see the doc comment.
        self.current_file_base_total = 0;
        self.current_file_written_size = 0;
        Ok(())
    }

    fn ensure_solid_dict_compat(&mut self, dict_size: usize) -> RarResult<()> {
        ensure_solid_window_dict(self.window.dict_size(), dict_size)
    }

    /// See [`Rar4Decoder::shared_lz_state`](super::rar4_old::Rar4Decoder).
    pub(crate) fn shared_lz_state(&mut self) -> super::rar4_old::Rar4SharedLzState<'_> {
        super::rar4_old::Rar4SharedLzState {
            window: &mut self.window,
            old_dist: &mut self.dist_cache,
            old_dist_ptr: &mut self.carried_old_dist_ptr,
            last_dist: &mut self.carried_last_dist,
            last_length: &mut self.last_length,
        }
    }
}

/// Reject a solid member that declares a dictionary larger than the live
/// window.
///
/// The window cannot grow mid-solid-stream without discarding the history the
/// member is entitled to reference — the oracle throws `bad_alloc` for exactly
/// this case (unpack.cpp:110-123) — so this mirrors
/// `LzDecoder::ensure_solid_member_compat`. A non-solid member is free to grow
/// through `Window::ensure_capacity`; it starts from an empty history.
pub(crate) fn ensure_solid_window_dict(live_dict_size: usize, dict_size: usize) -> RarResult<()> {
    if dict_size > live_dict_size {
        return Err(RarError::CorruptArchive {
            detail: format!(
                "solid member declares {dict_size} byte dictionary but the solid stream window is {live_dict_size} bytes"
            ),
        });
    }
    Ok(())
}
