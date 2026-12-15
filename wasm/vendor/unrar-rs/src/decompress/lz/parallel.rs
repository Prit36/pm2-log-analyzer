//! Block-level parallel Huffman decode for RAR5 LZ decompression.
//!
//! Scans block headers sequentially to resolve Huffman table dependencies,
//! dispatches per-block symbol decoding to rayon worker threads, then applies
//! decoded items to the window serially.
//!
//! The parallelism is in the Huffman decode phase only — window writes,
//! distance cache updates, and filter application remain sequential because
//! they depend on running output state.
//!
//! Those two phases are, however, *software pipelined* across batches: batch
//! K+1's workers are dispatched while batch K's items are being applied on the
//! controller thread, so the serial apply hides under the next batch's decode
//! instead of adding to it. The only cross-batch dependency in the decode
//! direction is Huffman-table state, and that is resolved before the next
//! dispatch — see [`LzDecoder::run_block_controller`] for the full argument.

#[cfg(target_family = "wasm")]
use super::no_threads::{Scope, ThreadPool};
#[cfg(not(target_family = "wasm"))]
use rayon::{Scope, ThreadPool};
use std::sync::Arc;
use std::time::Instant;

use super::batch_plan::{self, Batch};
use super::bitstream::{BitRead, BitReader};
use super::block_reader::{self, BitCursor, BlockReader, LOOKAHEAD_BYTES};
use super::filter::{FilterType, PendingFilter};
use super::huffman::{self, HuffmanTable};
use super::phase_diagnostics::{self, Phase, SymbolKind, WorkerCounters};
use super::{LzDecoder, NUM_LENGTH_SLOTS};
use crate::error::{RarError, RarResult};

struct ScannedBlocks {
    blocks: Vec<BlockInfo>,
    consumed_bytes: usize,
    saw_last_block: bool,
}

/// A single block stays inline; two or more normal blocks use the worker pool.
const MIN_PARALLEL_BLOCKS: usize = 2;

/// Batches the controller can hold at once: one being applied on this thread,
/// one being decoded by the pool. Each needs its own item-buffer set and batch
/// scratch, so both recycling caches keep two entries.
const PIPELINE_DEPTH: usize = 2;

/// Per-block decoded item buffer size.
const DECODED_ITEMS_CAPACITY: usize = 256;

/// Maximum worker count to consider when sizing parallel decode batches.
const MAX_PARALLEL_THREADS: usize = 8;

/// Maximum compressed block size (in bits) for parallel decode.
/// Blocks exceeding this fall back to single-threaded inline decode.
const LARGE_BLOCK_BITS: i64 = 0x20000 * 8;

/// Upper bound on a block payload copied into the padded-decode scratch.
/// Matches the non-large block ceiling, so the copy stays bounded.
const MAX_PADDED_BLOCK_BYTES: usize = (LARGE_BLOCK_BITS as usize) / 8;

/// Maximum accepted filter block size.
const MAX_FILTER_BLOCK_SIZE: u32 = 0x400000;

// ─── Types ───────────────────────────────────────────────────────────────────

/// Recycled operation tape with byte-native literal runs. A worker only
/// accepts blocks up to LARGE_BLOCK_BITS, and each symbol consumes at least
/// one bit, bounding both vectors even for hostile Huffman tables. Two batches
/// retain at most the existing bounded worker/block count.
///
/// Each operation is a head word, `lits | length << 16 | kind << 29`, plus
/// the words its kind adds: first `lits` literal bytes taken in order from
/// `literals`, then the action. [`KIND_LITERALS`] has none (a literal run
/// longer than a head holds, or the literals that end a block),
/// [`KIND_MATCH`] is followed by its distance, [`KIND_REPEAT`] repeats the
/// last match, `KIND_CACHE + i` names distance cache entry `i`, and
/// [`KIND_ESCAPE`] holds the rare long match or filter in four more words, its
/// `length` field naming which. One head per match instead of a separate
/// literal word keeps the apply loop to one dispatch per match.
#[derive(Default)]
pub(super) struct DecodedItems {
    words: Vec<u32>,
    literals: Vec<u8>,
    /// Literals from here on belong to the next operation.
    pending: usize,
}

const KIND_LITERALS: u32 = 0;
const KIND_MATCH: u32 = 1;
const KIND_REPEAT: u32 = 2;
const KIND_CACHE: u32 = 3;
const KIND_ESCAPE: u32 = 7;
const ESCAPE_LONG_MATCH: u32 = 0;
const ESCAPE_FILTER: u32 = 1;
const LITS_MASK: u32 = 0xFFFF;
const LENGTH_SHIFT: u32 = 16;
/// RAR5 match lengths stay below 0x1005, so 13 bits hold every one.
const LENGTH_MASK: u32 = 0x1FFF;
const KIND_SHIFT: u32 = 29;

#[inline(always)]
fn head_lits(word: u32) -> usize {
    (word & LITS_MASK) as usize
}

#[inline(always)]
fn head_length(word: u32) -> usize {
    (word >> LENGTH_SHIFT & LENGTH_MASK) as usize
}

impl DecodedItems {
    fn with_capacity(capacity: usize) -> Self {
        Self {
            words: Vec::with_capacity(capacity * 2),
            literals: Vec::new(),
            pending: 0,
        }
    }
    pub(super) fn clear(&mut self) {
        self.words.clear();
        self.literals.clear();
        self.pending = 0;
    }
    pub(super) fn words(&self) -> &[u32] {
        &self.words
    }
    pub(super) fn literals(&self) -> &[u8] {
        &self.literals
    }
    fn capacity(&self) -> usize {
        self.words.capacity() / 2
    }
    fn reserve(&mut self, additional: usize) {
        self.words.reserve(additional * 2);
    }
    /// The head of the next operation, which takes the literals pushed since
    /// the previous one.
    #[inline(always)]
    fn head(&mut self, kind: u32, length: usize) -> u32 {
        let mut lits = self.literals.len() - self.pending;
        self.pending = self.literals.len();
        while lits > LITS_MASK as usize {
            self.words.push(LITS_MASK | KIND_LITERALS << KIND_SHIFT);
            lits -= LITS_MASK as usize;
        }
        debug_assert!(length <= LENGTH_MASK as usize);
        lits as u32 | (length as u32 & LENGTH_MASK) << LENGTH_SHIFT | kind << KIND_SHIFT
    }
    /// Ends the tape of a block with the literals no operation took.
    fn finish_literals(&mut self) {
        if self.literals.len() != self.pending {
            let head = self.head(KIND_LITERALS, 0);
            self.words.push(head);
        }
    }
    #[inline(always)]
    fn push_match(&mut self, length: usize, distance: usize) {
        if let Ok(short) = u32::try_from(distance) {
            let head = self.head(KIND_MATCH, length);
            self.words.push(head);
            self.words.push(short);
        } else {
            let distance = distance as u64;
            let head = self.head(KIND_ESCAPE, ESCAPE_LONG_MATCH as usize);
            self.words.extend_from_slice(&[
                head,
                length as u32,
                distance as u32,
                (distance >> 32) as u32,
                0,
            ]);
        }
    }
    #[inline(always)]
    fn push_repeat(&mut self) {
        let head = self.head(KIND_REPEAT, 0);
        self.words.push(head);
    }
    #[inline(always)]
    fn push_cache_ref(&mut self, cache_idx: u8, length: usize) {
        let head = self.head(KIND_CACHE + u32::from(cache_idx), length);
        self.words.push(head);
    }
    fn push_filter(
        &mut self,
        filter_type: u8,
        block_start_delta: u64,
        block_length: u32,
        channels: u8,
    ) {
        let head = self.head(KIND_ESCAPE, ESCAPE_FILTER as usize);
        self.words.extend_from_slice(&[
            head,
            u32::from(filter_type) | u32::from(channels) << 8,
            block_length,
            block_start_delta as u32,
            (block_start_delta >> 32) as u32,
        ]);
    }
}

/// Metadata for one LZ block, parsed during the sequential header scan.
#[derive(Clone)]
struct BlockInfo {
    /// Bit offset at the start of the complete block payload.
    payload_bit_offset: usize,
    /// Number of bits in the complete payload, including optional tables.
    payload_bits: usize,
    /// A table-present block starts a new dependency span.
    table_present: bool,
    /// Whether this block exceeds the large-block threshold.
    is_large: bool,
}

/// A set of Huffman tables shared by one or more blocks.
///
/// Tables are reference-counted: a batch shares one build with every worker
/// that inherits it, and installing a worker's final state back on the decoder
/// moves the handles instead of rebuilding four tables.
#[derive(Clone)]
struct TableSet {
    nc: Arc<HuffmanTable>,
    dc: Arc<HuffmanTable>,
    ldc: Arc<HuffmanTable>,
    rc: Arc<HuffmanTable>,
}

struct WorkerState {
    tables: Option<TableSet>,
    code_lengths: Vec<u8>,
    diagnostics: WorkerCounters,
}

type BlockAssignment = Batch;

struct DecodeFailure {
    block_index: usize,
    error: RarError,
}

struct AssignmentResult {
    final_state: WorkerState,
    failure: Option<DecodeFailure>,
}

/// Per-batch controller bookkeeping, owned by the decoder and recycled.
#[derive(Default)]
pub(super) struct BatchScratch {
    assignments: Vec<BlockAssignment>,
    results: Vec<Option<AssignmentResult>>,
}

impl BatchScratch {
    /// Move the table state of one completed assignment out of the scratch.
    fn take_final_state(&mut self, index: Option<usize>) -> Option<WorkerState> {
        let result = self.results.get_mut(index?)?.take()?;
        Some(result.final_state)
    }
}

struct ParallelDecodeOutcome {
    /// Assignment whose state may be installed, or `None` when the batch
    /// failed at its first block and no state is safe to keep.
    final_state_index: Option<usize>,
    first_failure: Option<DecodeFailure>,
}

#[derive(Clone, Copy)]
struct WorkerOptions {
    extra_dist: bool,
    diagnostics_enabled: bool,
}

/// Whether block-parallel decode is available for this process.
///
/// Deliberately *not* memoized in a `OnceLock`: the public differential suite
/// flips `UNRAR_RS_DISABLE_PARALLEL` between extractions inside one process
/// to prove the two engines agree, and a cached value would silently run both
/// halves in the same mode. The lookup is instead hoisted to once per member —
/// every per-round caller is already inside a `parallel_enabled()` branch.
pub(super) fn parallel_enabled() -> bool {
    // `!cfg!(target_family = "wasm")` const-folds to `true` on native (the
    // native branch below is preserved verbatim) and to `false` on wasm, so
    // every LZ decode takes the single-thread path there and the rayon
    // `rar_decode_pool` is never built (wasip1 has no thread spawn).
    !crate::decompress::policy::serial()
        && !cfg!(target_family = "wasm")
        && parallel_enabled_from_disable_env(
            std::env::var_os("UNRAR_RS_DISABLE_PARALLEL").as_deref(),
        )
}

fn parallel_enabled_from_disable_env(disable_env: Option<&std::ffi::OsStr>) -> bool {
    disable_env.is_none()
}

pub(super) fn is_truncated_input_error(error: &RarError) -> bool {
    match error {
        RarError::InvalidHuffmanTable => true,
        RarError::CorruptArchive { detail } => {
            detail.contains("unexpected end of data")
                || detail.contains("truncated")
                || detail.contains("no bits remaining")
                || detail.contains("need ")
                || detail.contains("cannot skip")
        }
        _ => false,
    }
}

fn scan_next_block(
    reader: &mut BitReader<'_>,
    has_inherited_tables: bool,
) -> RarResult<Option<(BlockInfo, bool)>> {
    if !reader.has_bits() {
        return Ok(None);
    }

    reader.align_byte();

    if reader.bits_remaining() < 16 {
        return Ok(None);
    }

    let flags = reader.read_bits(8)? as u8;
    let checksum = reader.read_bits(8)? as u8;

    let extra_bits = (flags & 0x07) as i64 + 1;
    let num_size_bytes = ((flags >> 3) & 0x03) + 1;
    if num_size_bytes > 3 {
        return Err(RarError::CorruptArchive {
            detail: "RAR5 block header: invalid size byte count".into(),
        });
    }

    let is_last = (flags & 0x40) != 0;
    let table_present = (flags & 0x80) != 0;

    let mut block_bytes: i64 = 0;
    let mut xor_sum = 0x5Au8 ^ flags;
    for i in 0..num_size_bytes {
        let b = reader.read_bits(8)? as u8;
        xor_sum ^= b;
        block_bytes |= (b as i64) << (i * 8);
    }

    if xor_sum != checksum {
        return Err(RarError::CorruptArchive {
            detail: format!(
                "RAR5 block header checksum mismatch: expected {:#04x}, got {:#04x}",
                checksum, xor_sum
            ),
        });
    }

    let block_bits_remaining = if block_bytes == 0 {
        0
    } else {
        extra_bits + (block_bytes - 1) * 8
    };

    if !table_present && !has_inherited_tables {
        return Err(RarError::CorruptArchive {
            detail: "RAR5 first block is missing Huffman tables".into(),
        });
    }

    let payload_bit_offset = reader.position();
    let payload_bits =
        usize::try_from(block_bits_remaining).map_err(|_| RarError::CorruptArchive {
            detail: "RAR5 block payload is too large".into(),
        })?;
    if payload_bits > u32::MAX as usize {
        return Err(RarError::CorruptArchive {
            detail: "RAR5 block payload is too large".into(),
        });
    }
    let is_large = block_bits_remaining > LARGE_BLOCK_BITS;

    if payload_bits > 0 {
        reader.skip_bits(payload_bits as u32)?;
    }

    Ok(Some((
        BlockInfo {
            payload_bit_offset,
            payload_bits,
            table_present,
            is_large,
        },
        is_last,
    )))
}

fn scan_block_headers(
    input: &[u8],
    header_limit: usize,
    has_inherited_tables: bool,
    allow_incomplete_tail: bool,
) -> RarResult<ScannedBlocks> {
    let mut reader = BitReader::new(input);
    let estimated_blocks = (input.len() / 0x4000).clamp(8, 512);
    let mut blocks: Vec<BlockInfo> = Vec::with_capacity(estimated_blocks);
    let mut consumed_bytes = 0usize;
    let mut saw_last_block = false;
    let mut have_tables = has_inherited_tables;

    loop {
        // Stop accepting blocks whose header would start at or beyond the
        // caller's limit (volume boundary or unreliable staging tail).
        if reader.position().div_ceil(8) >= header_limit {
            break;
        }

        match scan_next_block(&mut reader, have_tables) {
            Ok(Some((block, is_last))) => {
                have_tables |= block.table_present;
                blocks.push(block);
                consumed_bytes = reader.position().div_ceil(8);
                if is_last {
                    saw_last_block = true;
                    break;
                }
            }
            Ok(None) => {
                break;
            }
            Err(error) if allow_incomplete_tail && is_truncated_input_error(&error) => {
                break;
            }
            Err(error) => return Err(error),
        }
    }

    Ok(ScannedBlocks {
        blocks,
        consumed_bytes,
        saw_last_block,
    })
}

fn scan_complete_blocks(
    input: &[u8],
    header_limit: usize,
    has_inherited_tables: bool,
) -> RarResult<ScannedBlocks> {
    scan_block_headers(input, header_limit, has_inherited_tables, true)
}

/// The blocks of one segment: whole blocks that fill `input[..len]` exactly,
/// the first one carrying Huffman tables. See [`super::split`].
fn scan_segment(input: &[u8], len: usize) -> RarResult<Vec<BlockInfo>> {
    let logical = input.get(..len).ok_or_else(|| RarError::CorruptArchive {
        detail: "RAR5 segment exceeds its buffer".into(),
    })?;
    let scanned = scan_block_headers(logical, len, false, false)?;
    if scanned.consumed_bytes != len {
        return Err(RarError::CorruptArchive {
            detail: "RAR5 segment does not end at a block boundary".into(),
        });
    }
    Ok(scanned.blocks)
}

/// Decodes one segment into `items` without a dictionary. Blocks above the
/// worker limit are refused, which bounds the tape as it does for workers.
pub(super) fn decode_segment(
    input: &[u8],
    len: usize,
    extra_dist: bool,
    code_lengths: &mut [u8],
    items: &mut DecodedItems,
    padded: &mut Vec<u8>,
) -> RarResult<()> {
    items.clear();
    let mut tables = None;
    let mut counters = WorkerCounters::new();
    for block in &scan_segment(input, len)? {
        if block.is_large {
            return Err(RarError::CorruptArchive {
                detail: "RAR5 segment block is too large to decode apart".into(),
            });
        }
        let prepared = prepare_block(input, block, &mut tables, code_lengths, extra_dist)?;
        decode_block_symbols_counted(
            input,
            &prepared,
            tables.as_ref().expect("prepared block has tables"),
            extra_dist,
            false,
            items,
            &mut counters,
            padded,
        )?;
    }
    Ok(())
}

// ─── Phase 1: Sequential generic-header scan ─────────────────────────────────

// ─── Phase 2: Per-block Huffman decode (pure, parallelizable) ────────────────

trait DecodeBits {
    fn position(&self) -> usize;
    fn has_bits(&self) -> bool;
    fn read_bits(&mut self, count: u8) -> RarResult<u32>;
    fn read_bits64(&mut self, count: u8) -> RarResult<u64>;
    fn decode_symbol<const DIAGNOSTICS: bool>(
        &mut self,
        table: &HuffmanTable,
    ) -> RarResult<(u16, bool)>;
    fn validate_end(&self, end_bit: usize) -> RarResult<()>;
}

impl DecodeBits for BitReader<'_> {
    #[inline(always)]
    fn position(&self) -> usize {
        BitReader::position(self)
    }

    #[inline(always)]
    fn has_bits(&self) -> bool {
        BitReader::has_bits(self)
    }

    #[inline(always)]
    fn read_bits(&mut self, count: u8) -> RarResult<u32> {
        BitReader::read_bits(self, count)
    }

    #[inline(always)]
    fn read_bits64(&mut self, count: u8) -> RarResult<u64> {
        BitRead::read_bits64(self, count)
    }

    #[inline(always)]
    fn decode_symbol<const DIAGNOSTICS: bool>(
        &mut self,
        table: &HuffmanTable,
    ) -> RarResult<(u16, bool)> {
        let quick = if DIAGNOSTICS {
            table.is_quick_code(self.getbits()?)
        } else {
            false
        };
        Ok((table.decode_bitreader(self)?, quick))
    }

    fn validate_end(&self, end_bit: usize) -> RarResult<()> {
        if self.position() > end_bit {
            return Err(RarError::CorruptArchive {
                detail: "RAR5 block decode exceeded its logical boundary".into(),
            });
        }
        Ok(())
    }
}

/// Bounded-reader view of the checked bit interface.
///
/// `decode_block` is generic over [`BitRead`], so giving [`BlockReader`] the
/// same interface lets the inline kernel run the ordinary serial decode over
/// the branch-free reader. Every accessor reads the same MSB-first bits from
/// the same slice as [`BitReader`] would — `peek_16_left_aligned` even applies
/// the identical `0xfffe` mask — so the two paths decode to the same symbols.
/// Past-the-end reads are prevented by the constructor's lookahead contract,
/// which is why this is only ever installed for a fully staged block.
impl BitRead for BlockReader<'_> {
    #[inline(always)]
    fn bits_remaining(&mut self) -> usize {
        self.end().saturating_sub(BlockReader::position(self))
    }

    #[inline(always)]
    fn has_bits(&mut self) -> bool {
        BlockReader::position(self) < self.end()
    }

    #[inline(always)]
    fn has_exact_bits(&mut self, bits: usize) -> RarResult<bool> {
        Ok(BlockReader::position(self).saturating_add(bits) <= self.end())
    }

    #[inline(always)]
    fn position(&self) -> usize {
        BlockReader::position(self)
    }

    #[inline(always)]
    fn read_bits(&mut self, count: u8) -> RarResult<u32> {
        Ok(BlockReader::read_bits(self, count) as u32)
    }

    #[inline(always)]
    fn read_bits64(&mut self, count: u8) -> RarResult<u64> {
        Ok(BlockReader::read_bits(self, count))
    }

    #[inline(always)]
    fn peek_16_raw(&mut self) -> RarResult<u32> {
        Ok(u32::from(self.peek_u16()))
    }

    #[inline(always)]
    fn peek_16_left_aligned(&mut self) -> RarResult<u32> {
        Ok(u32::from(self.peek_u16()) & 0xfffe)
    }

    #[inline(always)]
    fn consume_bits(&mut self, count: u8) -> RarResult<()> {
        self.advance(count as usize);
        Ok(())
    }

    #[inline(always)]
    fn align_byte(&mut self) -> RarResult<()> {
        let padding = (8 - (BlockReader::position(self) & 7)) & 7;
        self.advance(padding);
        Ok(())
    }
}

impl DecodeBits for BlockReader<'_> {
    #[inline(always)]
    fn position(&self) -> usize {
        BlockReader::position(self)
    }

    #[inline(always)]
    fn has_bits(&self) -> bool {
        self.position() < self.end()
    }

    #[inline(always)]
    fn read_bits(&mut self, count: u8) -> RarResult<u32> {
        Ok(BlockReader::read_bits(self, count) as u32)
    }

    #[inline(always)]
    fn read_bits64(&mut self, count: u8) -> RarResult<u64> {
        Ok(BlockReader::read_bits(self, count))
    }

    #[inline(always)]
    fn decode_symbol<const DIAGNOSTICS: bool>(
        &mut self,
        table: &HuffmanTable,
    ) -> RarResult<(u16, bool)> {
        Ok(table.decode_block_reader(self))
    }

    fn validate_end(&self, _end_bit: usize) -> RarResult<()> {
        BlockReader::validate_end(self).map_err(|error| RarError::CorruptArchive {
            detail: format!("RAR5 block reader: {error}"),
        })
    }
}

/// Copy a tail block into `padded` with a zeroed lookahead guard.
///
/// The fast reader needs [`LOOKAHEAD_BYTES`] readable bytes past the logical
/// block end. In-memory members hand the controller an unpadded slice, so the
/// final blocks would otherwise fall to the checked reader for the rest of the
/// member. The copy is bounded by the non-large block ceiling.
fn stage_padded_block<'a>(
    padded: &'a mut Vec<u8>,
    slice: &[u8],
    block_end_bits: usize,
) -> Option<&'a [u8]> {
    let payload_bytes = block_end_bits.div_ceil(8);
    if payload_bytes > MAX_PADDED_BLOCK_BYTES || payload_bytes > slice.len() {
        return None;
    }
    padded.clear();
    padded.extend_from_slice(&slice[..payload_bytes]);
    padded.resize(payload_bytes + LOOKAHEAD_BYTES, 0);
    Some(padded.as_slice())
}

#[allow(clippy::too_many_arguments)]
fn decode_block_symbols_counted(
    input: &[u8],
    block: &BlockInfo,
    tables: &TableSet,
    extra_dist: bool,
    diagnostics: bool,
    items: &mut DecodedItems,
    counters: &mut WorkerCounters,
    padded: &mut Vec<u8>,
) -> RarResult<()> {
    let byte_offset = block.payload_bit_offset / 8;
    let bit_remainder = block.payload_bit_offset % 8;
    let slice = input
        .get(byte_offset..)
        .ok_or_else(|| RarError::CorruptArchive {
            detail: "RAR5 block data starts beyond the staged input".into(),
        })?;
    let block_end_bits = bit_remainder + block.payload_bits;

    let mut fast_reader = BlockReader::new(slice, bit_remainder, block_end_bits).ok();
    if fast_reader.is_none() && !block.is_large {
        // Only the lookahead guard is missing: stage a padded copy rather than
        // dropping the rest of the member onto the checked reader.
        if let Some(guarded) = stage_padded_block(padded, slice, block_end_bits) {
            fast_reader = BlockReader::new(guarded, bit_remainder, block_end_bits).ok();
        }
    }

    if let Some(mut reader) = fast_reader {
        if diagnostics {
            decode_block_symbols_fast::<true>(
                &mut reader,
                block_end_bits,
                tables,
                extra_dist,
                items,
                counters,
            )
        } else {
            decode_block_symbols_fast::<false>(
                &mut reader,
                block_end_bits,
                tables,
                extra_dist,
                items,
                counters,
            )
        }
    } else {
        let mut reader = BitReader::new(slice);
        if bit_remainder > 0 {
            reader.skip_bits(bit_remainder as u32)?;
        }
        if diagnostics {
            decode_block_symbols_inner::<_, true>(
                &mut reader,
                block_end_bits,
                tables,
                extra_dist,
                items,
                counters,
            )
        } else {
            decode_block_symbols_inner::<_, false>(
                &mut reader,
                block_end_bits,
                tables,
                extra_dist,
                items,
                counters,
            )
        }
    }
}

fn decode_block_symbols_inner<R: DecodeBits, const DIAGNOSTICS: bool>(
    reader: &mut R,
    block_end_bits: usize,
    tables: &TableSet,
    extra_dist: bool,
    items: &mut DecodedItems,
    counters: &mut WorkerCounters,
) -> RarResult<()> {
    while reader.position() < block_end_bits && reader.has_bits() {
        let (sym, quick) = reader.decode_symbol::<DIAGNOSTICS>(&tables.nc)?;
        let sym = u32::from(sym);
        if DIAGNOSTICS {
            if quick {
                counters.record_quick_huffman_hit();
            } else {
                counters.record_slow_huffman_hit();
            }
        }

        if sym < 256 {
            if DIAGNOSTICS {
                counters.record_symbol(SymbolKind::Literal);
            }
            items.literals.push(sym as u8);
            continue;
        }

        if sym >= 262 {
            if DIAGNOSTICS {
                counters.record_symbol(SymbolKind::Match);
            }
            let length_idx = (sym - 262) as usize;
            let length = slot_to_length(reader, length_idx)?;
            let distance = decode_distance::<_, DIAGNOSTICS>(
                reader,
                &tables.dc,
                &tables.ldc,
                extra_dist,
                counters,
            )?;
            let length = adjust_length_for_distance(length, distance);
            items.push_match(length, distance);
            continue;
        }

        if sym == 256 {
            if DIAGNOSTICS {
                counters.record_symbol(SymbolKind::Filter);
            }
            let (filter_type, block_start_delta, block_length, channels) =
                read_filter_descriptor(reader)?;
            items.push_filter(filter_type, block_start_delta, block_length, channels);
            continue;
        }

        if DIAGNOSTICS {
            counters.record_symbol(SymbolKind::Repeat);
        }
        if sym == 257 {
            items.push_repeat();
            continue;
        }

        let cache_idx = (sym - 258) as u8;
        let (slot, quick) = reader.decode_symbol::<DIAGNOSTICS>(&tables.rc)?;
        if DIAGNOSTICS {
            if quick {
                counters.record_quick_huffman_hit();
            } else {
                counters.record_slow_huffman_hit();
            }
        }
        let length = slot_to_length(reader, slot as usize)?;
        items.push_cache_ref(cache_idx, length);
    }

    items.finish_literals();

    reader.validate_end(block_end_bits)
}

/// [`BlockReader`] specialization of [`decode_block_symbols_inner`].
///
/// Same symbols, same items, same exit conditions — what differs is where the
/// bit cursor lives. The generic loop reaches its reader through a `&mut` the
/// caller owns, so `acc`/`acc_bits`/`position` are memory: every symbol stores
/// the shifted accumulator back and reloads it (and on x86-64 reloads
/// `acc_bits` narrowly out of the middle of that same 8-byte slot, adding a
/// store-forwarding stall). Measured on the RAR5 worker loop, that round-trip
/// was 42.6% of loop samples against the reference decoder's 4.9%.
///
/// Here the cursor is a local [`BitCursor`] the loop owns outright, so it stays
/// in registers, and the reader is touched exactly twice: once to export it and
/// once — on every exit path — to import it back before [`DecodeBits`]'s
/// `validate_end` judges the final position. Two further shapes fall out of
/// owning the loop:
///
/// * the guard is a single `pos < end` compare, because for a [`BlockReader`]
///   built over this block `has_bits()` *is* that compare;
/// * literals append to a byte-native tape; only run boundaries emit operations,
///   avoiding packed-item expansion and a replay dispatch per eight bytes.
///
/// On x86-64 the loop body is compiled twice from the same source: once at the
/// crate's shipped baseline and once as the [`x86_v3`] clone, selected here on
/// a cached CPU probe. The body is bit-field extraction over a register-resident
/// cursor, which is what `shrx`/`bzhi`/`lzcnt` exist for, and the baseline
/// build cannot emit them.
fn decode_block_symbols_fast<'a, const DIAGNOSTICS: bool>(
    reader: &mut BlockReader<'a>,
    block_end_bits: usize,
    tables: &TableSet,
    extra_dist: bool,
    items: &mut DecodedItems,
    counters: &mut WorkerCounters,
) -> RarResult<()> {
    #[cfg(target_arch = "x86_64")]
    if x86_v3::available() {
        // SAFETY: `available` proved every feature the clone is compiled with.
        return unsafe {
            x86_v3::decode_block_symbols_fast::<DIAGNOSTICS>(
                reader,
                block_end_bits,
                tables,
                extra_dist,
                items,
                counters,
            )
        };
    }
    decode_block_symbols_fast_body::<DIAGNOSTICS>(
        reader,
        block_end_bits,
        tables,
        extra_dist,
        items,
        counters,
    )
}

/// x86-64-v3 clone of the fast symbol loop.
///
/// Nothing here is a new algorithm: the clone is [`decode_block_symbols_fast_body`]
/// compiled under the v3 feature set, so the differential question against the
/// baseline is answered by the source being the same. What changes is
/// instruction selection inside the bit reader — `shrx`/`bzhi` for the
/// variable-width extracts — which the shipped baseline cannot use because it
/// must run on any x86-64. (`lzcnt` is in the set for completeness; the
/// Huffman fast path is table-driven and the built loop emits none.)
///
/// Measured interleaved against the baseline on an Alder Lake-P host, medians
/// of six rounds: 3.85% faster on the solid LZ extraction whose profile is
/// 80% this loop, 2.7% on the streaming shape, and no bench slower. The PPMd
/// decode loop was cloned the same way and *regressed* 3.2% on one workload,
/// so it deliberately is not.
#[cfg(target_arch = "x86_64")]
mod x86_v3 {
    use super::{BlockReader, DecodedItems, RarResult, TableSet, WorkerCounters};
    use std::sync::OnceLock;

    /// Set to `0` to pin the baseline loop on a capable CPU, so the two can be
    /// A/B'd on one binary without a rebuild. There is no `1`: the clone has
    /// no policy above the capability probe, and forcing it onto a CPU that
    /// lacks the features would execute an undefined opcode. Same `OnceLock` +
    /// escape-hatch shape as `RARPAR_CRC32_VPCLMUL`.
    const FORCE_ENV: &str = "RARPAR_LZ_DECODE_V3";

    pub(super) fn available() -> bool {
        static AVAILABLE: OnceLock<bool> = OnceLock::new();
        *AVAILABLE.get_or_init(|| {
            if std::env::var_os(FORCE_ENV).is_some_and(|value| value == "0") {
                return false;
            }
            is_x86_feature_detected!("avx2")
                && is_x86_feature_detected!("bmi1")
                && is_x86_feature_detected!("bmi2")
                && is_x86_feature_detected!("lzcnt")
                && is_x86_feature_detected!("popcnt")
        })
    }

    /// # Safety
    ///
    /// The CPU must support every feature named in the attribute; [`available`]
    /// is the only caller and proves exactly that set.
    #[target_feature(enable = "avx2,bmi1,bmi2,lzcnt,popcnt")]
    pub(super) unsafe fn decode_block_symbols_fast<'a, const DIAGNOSTICS: bool>(
        reader: &mut BlockReader<'a>,
        block_end_bits: usize,
        tables: &TableSet,
        extra_dist: bool,
        items: &mut DecodedItems,
        counters: &mut WorkerCounters,
    ) -> RarResult<()> {
        super::decode_block_symbols_fast_body::<DIAGNOSTICS>(
            reader,
            block_end_bits,
            tables,
            extra_dist,
            items,
            counters,
        )
    }
}

/// The fast symbol loop itself; see [`decode_block_symbols_fast`].
///
/// `inline(always)` is load-bearing: each entry point above must absorb this
/// body so the loop is compiled under that entry point's feature set. Left to
/// the inliner's size heuristics, the clone would call one baseline copy and
/// the tier would exist in name only.
#[inline(always)]
fn decode_block_symbols_fast_body<'a, const DIAGNOSTICS: bool>(
    reader: &mut BlockReader<'a>,
    block_end_bits: usize,
    tables: &TableSet,
    extra_dist: bool,
    items: &mut DecodedItems,
    counters: &mut WorkerCounters,
) -> RarResult<()> {
    let data: &'a [u8] = reader.data();
    let end = block_end_bits;
    // The reader was constructed with this exact logical end, so the generic
    // loop's `position() < block_end_bits && has_bits()` is one compare twice.
    debug_assert_eq!(reader.end(), block_end_bits);
    let mut cur = reader.export_cursor();

    while cur.pos < end {
        let (sym, quick) = tables.nc.decode_cursor(&mut cur, data, end);
        let sym = u32::from(sym);
        if DIAGNOSTICS {
            if quick {
                counters.record_quick_huffman_hit();
            } else {
                counters.record_slow_huffman_hit();
            }
        }

        if sym < 256 {
            if DIAGNOSTICS {
                counters.record_symbol(SymbolKind::Literal);
            }
            items.literals.push(sym as u8);
            continue;
        }

        if sym >= 262 {
            if DIAGNOSTICS {
                counters.record_symbol(SymbolKind::Match);
            }
            let length_idx = (sym - 262) as usize;
            let length = slot_to_length_cursor(&mut cur, data, end, length_idx);
            let distance = match decode_distance_cursor::<DIAGNOSTICS>(
                &mut cur,
                data,
                end,
                &tables.dc,
                &tables.ldc,
                extra_dist,
                counters,
            ) {
                Ok(distance) => distance,
                Err(error) => {
                    reader.import_cursor(cur);
                    return Err(error);
                }
            };
            let length = adjust_length_for_distance(length, distance);
            items.push_match(length, distance);
            continue;
        }

        if sym == 256 {
            if DIAGNOSTICS {
                counters.record_symbol(SymbolKind::Filter);
            }
            let (filter_type, block_start_delta, block_length, channels) =
                read_filter_descriptor_cursor(&mut cur, data, end);
            items.push_filter(filter_type, block_start_delta, block_length, channels);
            continue;
        }

        if DIAGNOSTICS {
            counters.record_symbol(SymbolKind::Repeat);
        }
        if sym == 257 {
            items.push_repeat();
            continue;
        }

        let cache_idx = (sym - 258) as u8;
        let (slot, quick) = tables.rc.decode_cursor(&mut cur, data, end);
        if DIAGNOSTICS {
            if quick {
                counters.record_quick_huffman_hit();
            } else {
                counters.record_slow_huffman_hit();
            }
        }
        let length = slot_to_length_cursor(&mut cur, data, end, slot as usize);
        items.push_cache_ref(cache_idx, length);
    }

    items.finish_literals();

    reader.import_cursor(cur);
    DecodeBits::validate_end(reader, block_end_bits)
}

// ─── Cursor forms of the decode helpers ──────────────────────────────────────
//
// One per `R: DecodeBits` helper the fast loop needs, `#[inline(always)]` so
// the cursor never has to take an address the compiler must respect. Each is
// the generic body verbatim with `reader.read_bits(n)?` replaced by the
// infallible `block_reader::cursor_read_bits` — a bounded reader's reads cannot
// fail, which is why only `decode_distance_cursor` still returns a result.
// Keep each in lockstep with the generic function it names.

/// Cursor form of [`slot_to_length`].
#[inline(always)]
fn slot_to_length_cursor(cur: &mut BitCursor, data: &[u8], end: usize, slot: usize) -> usize {
    debug_assert!(slot < NUM_LENGTH_SLOTS, "length slot out of range: {slot}");
    let (base, extra_bits) = if slot < 8 {
        (2 + slot, 0)
    } else {
        let lbits = slot / 4 - 1;
        (2 + ((4 | (slot & 3)) << lbits), lbits)
    };
    let extra_val = if extra_bits > 0 {
        // `slot < NUM_LENGTH_SLOTS` bounds `extra_bits` at 9, so the generic
        // helper's `as u32` narrowing of the read is a no-op here.
        block_reader::cursor_read_bits(cur, data, end, extra_bits as u8) as usize
    } else {
        0
    };
    base + extra_val
}

/// Cursor form of [`decode_distance`].
#[allow(clippy::too_many_arguments)]
#[inline(always)]
fn decode_distance_cursor<const DIAGNOSTICS: bool>(
    cur: &mut BitCursor,
    data: &[u8],
    end: usize,
    dc: &HuffmanTable,
    ldc: &HuffmanTable,
    extra_dist: bool,
    counters: &mut WorkerCounters,
) -> RarResult<usize> {
    let (dist_code, quick) = dc.decode_cursor(cur, data, end);
    if DIAGNOSTICS {
        if quick {
            counters.record_quick_huffman_hit();
        } else {
            counters.record_slow_huffman_hit();
        }
    }
    let dist_code = dist_code as usize;
    debug_assert!(
        dist_code <= if extra_dist { 79 } else { 63 },
        "distance code out of range: {dist_code}"
    );

    if dist_code < 4 {
        return Ok(dist_code + 1);
    }

    let num_bits = (dist_code >> 1) - 1;
    let distance = if num_bits >= 4 {
        let high = if num_bits > 4 {
            block_reader::cursor_read_bits(cur, data, end, (num_bits - 4) as u8) << 4
        } else {
            0
        };
        let (low, quick) = ldc.decode_cursor(cur, data, end);
        if DIAGNOSTICS {
            if quick {
                counters.record_quick_huffman_hit();
            } else {
                counters.record_slow_huffman_hit();
            }
        }
        let low = u64::from(low);
        super::LzDecoder::distance_from_slot_parts(dist_code, num_bits, high, low)?
    } else {
        let extra = block_reader::cursor_read_bits(cur, data, end, num_bits as u8);
        super::LzDecoder::distance_from_slot_parts(dist_code, num_bits, extra, 0)?
    };

    Ok(distance)
}

/// Cursor form of [`read_filter_descriptor`].
#[inline(always)]
fn read_filter_descriptor_cursor(
    cur: &mut BitCursor,
    data: &[u8],
    end: usize,
) -> (u8, u64, u32, u8) {
    let block_start_delta = read_filter_data_cursor(cur, data, end) as u64;
    let mut block_length = read_filter_data_cursor(cur, data, end);
    let filter_code = block_reader::cursor_read_bits(cur, data, end, 3) as u8;

    if block_length > MAX_FILTER_BLOCK_SIZE {
        block_length = 0;
    }

    let channels = if filter_code == 0 {
        (block_reader::cursor_read_bits(cur, data, end, 5) as u32 + 1) as u8
    } else {
        0
    };

    (filter_code, block_start_delta, block_length, channels)
}

/// Cursor form of [`read_filter_data`].
#[inline(always)]
fn read_filter_data_cursor(cur: &mut BitCursor, data: &[u8], end: usize) -> u32 {
    let byte_count = block_reader::cursor_read_bits(cur, data, end, 2) as usize + 1;
    let mut value = 0u32;
    for index in 0..byte_count {
        value |= (block_reader::cursor_read_bits(cur, data, end, 8) as u32) << (index * 8);
    }
    value
}

/// Read a filter descriptor from the bitstream (sym 256 handler).
/// Returns (filter_type_code, block_start_delta, block_length, channels).
fn read_filter_descriptor<R: DecodeBits>(reader: &mut R) -> RarResult<(u8, u64, u32, u8)> {
    let block_start_delta = read_filter_data(reader)? as u64;
    let mut block_length = read_filter_data(reader)?;
    let filter_code = reader.read_bits(3)? as u8;

    if block_length > MAX_FILTER_BLOCK_SIZE {
        block_length = 0;
    }

    let channels = if filter_code == 0 {
        (reader.read_bits(5)? + 1) as u8
    } else {
        0
    };

    Ok((filter_code, block_start_delta, block_length, channels))
}

fn read_filter_data<R: DecodeBits>(reader: &mut R) -> RarResult<u32> {
    let byte_count = reader.read_bits(2)? as usize + 1;
    let mut data = 0u32;
    for index in 0..byte_count {
        data |= reader.read_bits(8)? << (index * 8);
    }
    Ok(data)
}

// ─── Standalone decode helpers (no &self, usable from parallel context) ──────

fn slot_to_length<R: DecodeBits>(reader: &mut R, slot: usize) -> RarResult<usize> {
    // Provable from the table sizes: sym-262 over the 306-symbol NC table is at
    // most 43, the RC table is built from exactly NUM_LENGTH_SLOTS lengths, and
    // `HuffmanTable` never decodes a symbol at or past `num_symbols`.
    debug_assert!(slot < NUM_LENGTH_SLOTS, "length slot out of range: {slot}");
    let (base, extra_bits) = if slot < 8 {
        (2 + slot, 0)
    } else {
        let lbits = slot / 4 - 1;
        (2 + ((4 | (slot & 3)) << lbits), lbits)
    };
    let extra_val = if extra_bits > 0 {
        reader.read_bits(extra_bits as u8)? as usize
    } else {
        0
    };
    Ok(base + extra_val)
}

fn decode_distance<R: DecodeBits, const DIAGNOSTICS: bool>(
    reader: &mut R,
    dc: &HuffmanTable,
    ldc: &HuffmanTable,
    extra_dist: bool,
    counters: &mut WorkerCounters,
) -> RarResult<usize> {
    let (dist_code, quick) = reader.decode_symbol::<DIAGNOSTICS>(dc)?;
    if DIAGNOSTICS {
        if quick {
            counters.record_quick_huffman_hit();
        } else {
            counters.record_slow_huffman_hit();
        }
    }
    let dist_code = dist_code as usize;
    // The DC table is built from exactly 64 (RAR5) or 80 (RAR7) code lengths,
    // and `HuffmanTable` never decodes a symbol at or past `num_symbols`.
    debug_assert!(
        dist_code <= if extra_dist { 79 } else { 63 },
        "distance code out of range: {dist_code}"
    );

    if dist_code < 4 {
        return Ok(dist_code + 1);
    }

    let num_bits = (dist_code >> 1) - 1;
    let distance = if num_bits >= 4 {
        let high = if num_bits > 4 {
            reader.read_bits64((num_bits - 4) as u8)? << 4
        } else {
            0
        };
        let (low, quick) = reader.decode_symbol::<DIAGNOSTICS>(ldc)?;
        if DIAGNOSTICS {
            if quick {
                counters.record_quick_huffman_hit();
            } else {
                counters.record_slow_huffman_hit();
            }
        }
        let low = u64::from(low);
        super::LzDecoder::distance_from_slot_parts(dist_code, num_bits, high, low)?
    } else {
        let extra = reader.read_bits64(num_bits as u8)?;
        super::LzDecoder::distance_from_slot_parts(dist_code, num_bits, extra, 0)?
    };

    Ok(distance)
}

fn adjust_length_for_distance(length: usize, distance: usize) -> usize {
    let mut len = length;
    if distance > 0x100 {
        len += 1;
    }
    if distance > 0x2000 {
        len += 1;
    }
    if distance > 0x40000 {
        len += 1;
    }
    len
}

fn prepare_block(
    input: &[u8],
    source: &BlockInfo,
    tables: &mut Option<TableSet>,
    code_lengths: &mut [u8],
    extra_dist: bool,
) -> RarResult<BlockInfo> {
    let byte_offset = source.payload_bit_offset / 8;
    let bit_remainder = source.payload_bit_offset % 8;
    let slice = input
        .get(byte_offset..)
        .ok_or_else(|| RarError::CorruptArchive {
            detail: "RAR5 block payload starts beyond the staged input".into(),
        })?;
    let mut reader = BitReader::new(slice);
    if bit_remainder > 0 {
        reader.skip_bits(bit_remainder as u32)?;
    }

    // Parse into locals and validate before publishing: a rejected block must
    // not leave half-installed tables behind, which is what lets the worker
    // loop drop its per-block state snapshots.
    let parsed = if source.table_present {
        Some(huffman::read_tables_bitreader(
            &mut reader,
            code_lengths,
            extra_dist,
        )?)
    } else {
        None
    };

    if parsed.is_none() && tables.is_none() {
        return Err(RarError::CorruptArchive {
            detail: "RAR5 block has no Huffman tables".into(),
        });
    }
    let table_bits = reader.position().saturating_sub(bit_remainder);
    if table_bits > source.payload_bits {
        return Err(RarError::CorruptArchive {
            detail: "RAR5 Huffman tables exceed block payload".into(),
        });
    }

    if let Some((nc, dc, ldc, rc)) = parsed {
        *tables = Some(TableSet {
            nc: Arc::new(nc),
            dc: Arc::new(dc),
            ldc: Arc::new(ldc),
            rc: Arc::new(rc),
        });
    }

    Ok(BlockInfo {
        payload_bit_offset: byte_offset * 8 + reader.position(),
        payload_bits: source.payload_bits - table_bits,
        table_present: false,
        is_large: source.is_large,
    })
}

fn next_span_end(blocks: &[BlockInfo], start: usize, limit: usize) -> usize {
    let mut end = start.saturating_add(1).min(limit);
    while end < limit && !blocks[end].table_present {
        end += 1;
    }
    end
}

fn next_controller_batch_end(
    blocks: &[BlockInfo],
    start: usize,
    limit: usize,
    worker_count: usize,
) -> usize {
    if worker_count <= 1 || start >= limit {
        return start;
    }

    let block_capacity = batch_plan::capacity(worker_count);

    if !blocks[start].table_present {
        let mut available = 0usize;
        let mut cursor = start;
        while cursor < limit
            && available < block_capacity
            && !blocks[cursor].table_present
            && !blocks[cursor].is_large
        {
            available += 1;
            cursor += 1;
        }
        return start + batch_plan::planned_block_count(available, worker_count);
    }

    if next_span_end(blocks, start, limit) == start + 1 {
        let independent_count = blocks[start..limit]
            .iter()
            .take(block_capacity)
            .take_while(|block| block.table_present && !block.is_large)
            .count();
        if independent_count > 0 {
            return start + batch_plan::planned_block_count(independent_count, worker_count);
        }
    }

    let mut cursor = start;
    let mut workers = 0usize;
    while cursor < limit && workers < worker_count && cursor - start < block_capacity {
        let first_end = next_span_end(blocks, cursor, limit);
        let first_len = first_end - cursor;
        if first_len > 2 || blocks[cursor..first_end].iter().any(|block| block.is_large) {
            break;
        }

        let mut assignment_end = first_end;
        if first_len == 1 && assignment_end < limit {
            let second_end = next_span_end(blocks, assignment_end, limit);
            if second_end - assignment_end == 1 && !blocks[assignment_end].is_large {
                assignment_end = second_end;
            }
        }
        if assignment_end - start > block_capacity {
            break;
        }
        cursor = assignment_end;
        workers += 1;
    }
    cursor
}

/// Split `blocks[start..end]` into worker assignments, appending to `assignments`.
///
/// The caller owns the destination so the controller can recycle it across
/// batches instead of allocating one plan per dispatch.
///
/// A span in which every block is independent — all table-present, or all
/// table-less and therefore all inheriting the same already-installed set — is
/// spawned one job per block, so rayon can steal the tail of the round onto
/// whichever core finishes first. Mixed spans keep their grouped assignments:
/// a table-less block has to decode in the same assignment, after its table
/// root, because that root is what produces the tables it reads.
fn build_assignments(
    blocks: &[BlockInfo],
    start: usize,
    end: usize,
    worker_count: usize,
    assignments: &mut Vec<BlockAssignment>,
) -> RarResult<()> {
    if worker_count <= 1 || end - start > batch_plan::capacity(worker_count) {
        return Err(RarError::CorruptArchive {
            detail: "RAR5 parallel controller received an oversized batch".into(),
        });
    }

    let uniform_span = blocks[start..end]
        .iter()
        .all(|block| block.table_present && !block.is_large)
        || blocks[start..end]
            .iter()
            .all(|block| !block.table_present && !block.is_large);
    if uniform_span {
        batch_plan::plan_batches_into(start, end - start, worker_count, assignments);
        return Ok(());
    }

    let mut cursor = start;
    while cursor < end {
        if !blocks[cursor].table_present {
            let assignment_end = cursor.saturating_add(2).min(end);
            if blocks[cursor..assignment_end]
                .iter()
                .any(|block| block.table_present || block.is_large)
            {
                return Err(RarError::CorruptArchive {
                    detail: "RAR5 parallel controller received a mixed inherited-table batch"
                        .into(),
                });
            }
            assignments.push(BlockAssignment {
                start: cursor,
                end: assignment_end,
            });
            cursor = assignment_end;
            continue;
        }

        let span_end = next_span_end(blocks, cursor, end);
        if span_end - cursor > 2 {
            return Err(RarError::CorruptArchive {
                detail: "RAR5 parallel controller received an unbounded table span".into(),
            });
        }
        let mut assignment_end = span_end;
        if span_end - cursor == 1 && assignment_end < end {
            let next_end = next_span_end(blocks, assignment_end, end);
            if next_end - assignment_end == 1 {
                assignment_end = next_end;
            }
        }
        assignments.push(BlockAssignment {
            start: cursor,
            end: assignment_end,
        });
        cursor = assignment_end;
    }
    // Every path chunks contiguous runs, at most one assignment per worker.
    if assignments.len() > worker_count {
        return Err(RarError::CorruptArchive {
            detail: "RAR5 parallel controller exceeded its worker pool".into(),
        });
    }
    Ok(())
}

fn decode_worker_assignment(
    input: &[u8],
    blocks: &[BlockInfo],
    assignment: BlockAssignment,
    inherited_tables: Option<TableSet>,
    initial_code_lengths: &[u8],
    options: WorkerOptions,
    items: &mut [DecodedItems],
) -> AssignmentResult {
    let mut tables = inherited_tables;
    let mut code_lengths = initial_code_lengths.to_vec();
    let mut diagnostics = WorkerCounters::new();
    let mut failure = None;
    let mut padded = Vec::new();
    if options.diagnostics_enabled {
        diagnostics.record_assignment();
    }

    // `prepare_block` validates before publishing, so a failed block cannot
    // leave partial table state behind and no per-block snapshot is needed.
    // The controller applies nothing at or past the first failure and never
    // installs this assignment's state, so decoding on would be wasted work.
    for (offset, (source, items)) in blocks[assignment.start..assignment.end]
        .iter()
        .zip(items.iter_mut())
        .enumerate()
    {
        let block_index = assignment.start + offset;
        items.clear();
        let table_started = options.diagnostics_enabled.then(Instant::now);
        let prepared = match prepare_block(
            input,
            source,
            &mut tables,
            &mut code_lengths,
            options.extra_dist,
        ) {
            Ok(prepared) => prepared,
            Err(error) => {
                failure = Some(DecodeFailure { block_index, error });
                break;
            }
        };
        if let Some(started) = table_started {
            diagnostics
                .add_table_prepare_nanos(started.elapsed().as_nanos().min(u64::MAX as u128) as u64);
            diagnostics.record_block(source.table_present);
        }
        let previous_capacity = items.capacity();
        if items.capacity() < DECODED_ITEMS_CAPACITY {
            items.reserve(DECODED_ITEMS_CAPACITY);
        }
        if options.diagnostics_enabled {
            diagnostics.record_decoded_buffer_growth(previous_capacity, items.capacity());
        }
        let decode_started = options.diagnostics_enabled.then(Instant::now);
        if let Err(error) = decode_block_symbols_counted(
            input,
            &prepared,
            tables.as_ref().expect("prepared block has tables"),
            options.extra_dist,
            options.diagnostics_enabled,
            items,
            &mut diagnostics,
            &mut padded,
        ) {
            items.clear();
            failure = Some(DecodeFailure { block_index, error });
            break;
        }
        if let Some(started) = decode_started {
            diagnostics
                .add_symbol_decode_nanos(started.elapsed().as_nanos().min(u64::MAX as u128) as u64);
        }
    }

    AssignmentResult {
        final_state: WorkerState {
            tables,
            code_lengths,
            diagnostics,
        },
        failure,
    }
}

/// Aggregate-diagnostics bookkeeping for one dispatched batch.
///
/// Factored out of [`parallel_decode_static`] so the pipelined controller —
/// whose scope also runs a serial apply on the calling thread — records the
/// same worker counters as the single-batch path.
struct BatchDiagnostics {
    aggregate: phase_diagnostics::AggregateDiagnostics,
    started: Option<Instant>,
    dispatch_nanos: u64,
}

impl BatchDiagnostics {
    fn start(assignment_count: usize, worker_count: usize) -> Self {
        let mut aggregate = phase_diagnostics::AggregateDiagnostics::new();
        let started = aggregate.is_enabled().then(Instant::now);
        if aggregate.is_enabled() {
            // Jobs, not workers: an independent round spawns one per block, so
            // it can hand the pool more jobs than it has threads. Slot counts
            // stay a statement about the pool — every thread has work and none
            // is idle — while the job count is reported by the per-assignment
            // `assignments` counter each worker records.
            let busy = assignment_count.min(worker_count);
            aggregate.record_worker_slots(busy, worker_count - busy);
        }
        Self {
            aggregate,
            started,
            dispatch_nanos: 0,
        }
    }

    fn is_enabled(&self) -> bool {
        self.aggregate.is_enabled()
    }

    fn record_dispatch(&mut self, nanos: u64) {
        self.dispatch_nanos = self.dispatch_nanos.saturating_add(nanos);
    }

    /// Absorb the joined workers' counters and emit the batch marker.
    ///
    /// In the pipelined controller the "wait" span also covers this thread's
    /// serial apply, because the two deliberately overlap; see
    /// [`LzDecoder::decode_next_batch_while_applying`].
    fn finish(mut self, results: &[Option<AssignmentResult>]) {
        let Some(started) = self.started else {
            return;
        };
        let total_nanos = started.elapsed().as_nanos().min(u64::MAX as u128) as u64;
        self.aggregate.add_pool_dispatch_nanos(self.dispatch_nanos);
        self.aggregate
            .add_pool_wait_nanos(total_nanos.saturating_sub(self.dispatch_nanos));
        for result in results.iter().flatten() {
            self.aggregate.absorb_worker(result.final_state.diagnostics);
        }
        self.aggregate.emit();
    }
}

/// Validate one batch and fill `scratch` with its assignments and result slots.
///
/// Split out of [`parallel_decode_static`] so the pipelined controller can run
/// every fallible planning step *before* it opens the rayon scope in which the
/// previous batch's apply runs — a planning error there must still let that
/// apply happen first, in batch order.
fn plan_batch_dispatch(
    blocks: &[BlockInfo],
    range: std::ops::Range<usize>,
    item_slots: usize,
    worker_count: usize,
    scratch: &mut BatchScratch,
) -> RarResult<()> {
    scratch.assignments.clear();
    build_assignments(
        blocks,
        range.start,
        range.end,
        worker_count,
        &mut scratch.assignments,
    )?;
    if item_slots != range.end - range.start {
        return Err(RarError::CorruptArchive {
            detail: "RAR5 parallel controller received mismatched output slots".into(),
        });
    }
    let assignment_count = scratch.assignments.len();
    scratch.results.clear();
    scratch.results.resize_with(assignment_count, || None);
    Ok(())
}

/// Spawn one batch's worker assignments into an already-open rayon scope.
///
/// A round spawns at most one job per worker, each covering a contiguous
/// ≤2-block run. Chunked runs keep per-worker table scratch warm and staged
/// input reads sequential; the finer one-job-per-block plan was measured to
/// inflate per-block decode time ~35-42% for identical work with no idle-slot
/// benefit.
///
/// Deliberately borrows no decoder state: the pipelined controller calls this
/// from inside a scope whose calling thread immediately goes on to run
/// [`LzDecoder::apply_decoded_items_parallel`] against `&mut self`, so every
/// worker input has to come from somewhere the apply phase cannot reach.
///
/// Returns the nanoseconds spent issuing the spawns (zero unless diagnostics
/// are enabled).
#[allow(clippy::too_many_arguments)]
fn spawn_batch_assignments<'scope>(
    scope: &Scope<'scope>,
    input: &'scope [u8],
    blocks: &'scope [BlockInfo],
    assignments: &[BlockAssignment],
    inherited_tables: Option<&TableSet>,
    initial_code_lengths: &'scope [u8],
    options: WorkerOptions,
    items: &'scope mut [DecodedItems],
    results: &'scope mut [Option<AssignmentResult>],
) -> u64 {
    let dispatch_started = options.diagnostics_enabled.then(Instant::now);
    let mut item_tail = items;
    let mut result_tail = results;
    for assignment in assignments.iter().copied() {
        let count = assignment.end - assignment.start;
        let (worker_items, remaining_items) = item_tail.split_at_mut(count);
        let (worker_result, remaining_results) = result_tail.split_at_mut(1);
        // A table-present block rewrites the complete RAR5 length table;
        // repeat symbols only refer to entries in that same table read.
        // Independent assignments can therefore share the initial scratch.
        let worker_inherited = if blocks[assignment.start].table_present {
            None
        } else {
            inherited_tables.cloned()
        };
        scope.spawn(move |_| {
            worker_result[0] = Some(decode_worker_assignment(
                input,
                blocks,
                assignment,
                worker_inherited,
                initial_code_lengths,
                options,
                worker_items,
            ));
        });
        item_tail = remaining_items;
        result_tail = remaining_results;
    }
    dispatch_started.map_or(0, |started| {
        started.elapsed().as_nanos().min(u64::MAX as u128) as u64
    })
}

/// Reduce one batch's joined worker results into a controller outcome.
///
/// Only valid once the batch's scope has ended: every result slot must be
/// filled, which is exactly what the scope's join guarantees.
fn collect_batch_outcome(scratch: &mut BatchScratch) -> RarResult<ParallelDecodeOutcome> {
    if scratch.results.iter().any(Option::is_none) {
        return Err(RarError::CorruptArchive {
            detail: "RAR5 parallel worker did not complete".into(),
        });
    }
    let first_failure_index = scratch
        .results
        .iter()
        .enumerate()
        .filter_map(|(index, result)| {
            result
                .as_ref()
                .and_then(|result| result.failure.as_ref())
                .map(|failure| (index, failure.block_index))
        })
        .min_by_key(|&(_, block_index)| block_index)
        .map(|(index, _)| index);
    let first_failure = first_failure_index.and_then(|index| {
        scratch.results[index]
            .as_mut()
            .and_then(|result| result.failure.take())
    });
    // Assignments cover the batch in order, so everything before the failing
    // assignment completed cleanly and everything at or after it is unsafe to
    // install. With no failure the batch ends on its last assignment.
    let final_state_index = match first_failure_index {
        Some(index) => index.checked_sub(1),
        None => scratch.results.len().checked_sub(1),
    };
    Ok(ParallelDecodeOutcome {
        final_state_index,
        first_failure,
    })
}

#[allow(clippy::too_many_arguments)]
fn parallel_decode_static(
    input: &[u8],
    blocks: &[BlockInfo],
    range: std::ops::Range<usize>,
    inherited_tables: Option<&TableSet>,
    initial_code_lengths: &[u8],
    extra_dist: bool,
    items: &mut [DecodedItems],
    scratch: &mut BatchScratch,
) -> RarResult<ParallelDecodeOutcome> {
    let pool = rar_decode_pool().ok_or_else(|| RarError::CorruptArchive {
        detail: "RAR5 parallel controller has no worker pool".into(),
    })?;
    let worker_count = pool.current_num_threads().min(MAX_PARALLEL_THREADS);
    plan_batch_dispatch(blocks, range, items.len(), worker_count, scratch)?;
    let mut diagnostics = BatchDiagnostics::start(scratch.assignments.len(), worker_count);
    let worker_options = WorkerOptions {
        extra_dist,
        diagnostics_enabled: diagnostics.is_enabled(),
    };
    let BatchScratch {
        assignments,
        results,
    } = &mut *scratch;

    // `in_place_scope` drives the batch from the calling thread instead of
    // injecting the scope itself into the pool and parking here, which removes
    // one wake/park round-trip per batch.
    pool.in_place_scope(|scope| {
        let dispatch_nanos = spawn_batch_assignments(
            scope,
            input,
            blocks,
            assignments.as_slice(),
            inherited_tables,
            initial_code_lengths,
            worker_options,
            items,
            results.as_mut_slice(),
        );
        diagnostics.record_dispatch(dispatch_nanos);
    });

    let outcome = collect_batch_outcome(scratch);
    diagnostics.finish(&scratch.results);
    outcome
}

// ─── Phase 3: Sequential item application ────────────────────────────────────

// ─── Phase 4: Parallel dispatch ──────────────────────────────────────────────

/// Decode a batch of (non-large) blocks in parallel using rayon.
fn decoded_item_buffers(buffers: &mut Vec<DecodedItems>, active_len: usize) -> &mut [DecodedItems] {
    if buffers.len() < active_len {
        buffers.resize_with(active_len, || {
            DecodedItems::with_capacity(DECODED_ITEMS_CAPACITY)
        });
    }

    for buffer in buffers.iter_mut() {
        buffer.clear();
    }

    &mut buffers[..active_len]
}

#[cfg(target_family = "wasm")]
fn rar_decode_pool() -> Option<&'static ThreadPool> {
    None
}

/// Dedicated bounded pool for RAR block decode. Keeps decode fan-out off the
/// shared global pool and bounds wake/park churn.
#[cfg(not(target_family = "wasm"))]
fn rar_decode_pool() -> Option<&'static ThreadPool> {
    use std::sync::OnceLock;

    static POOL: OnceLock<Option<rayon::ThreadPool>> = OnceLock::new();
    POOL.get_or_init(|| {
        let threads = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(1)
            .min(MAX_PARALLEL_THREADS);
        if threads <= 1 {
            return None;
        }
        rayon::ThreadPoolBuilder::new()
            .num_threads(threads)
            .thread_name(|i| format!("unrar-rs-dec-{i}"))
            .build()
            .ok()
    })
    .as_ref()
}

fn rar_decode_worker_count() -> usize {
    rar_decode_pool()
        .map(ThreadPool::current_num_threads)
        .unwrap_or(0)
        .min(MAX_PARALLEL_THREADS)
}

// ─── Public entry point ──────────────────────────────────────────────────────

/// A batch whose workers have joined but whose items have not been applied.
///
/// The pipelined controller carries at most one of these across a step: batch
/// K's items stay in the front buffer set while batch K+1's workers fill the
/// back set, and K's apply runs on the scope's calling thread.
struct PendingBatch {
    /// Leading item buffers that are safe to apply — the prefix ahead of the
    /// batch's first failing block, or the whole batch when it succeeded.
    apply_len: usize,
    /// First decode failure, propagated once its prefix has been applied.
    failure: Option<DecodeFailure>,
}

impl LzDecoder {
    fn take_item_buffer_set(&mut self) -> Vec<DecodedItems> {
        self.parallel_item_buffer_sets.pop().unwrap_or_default()
    }

    /// The pipelined controller holds [`PIPELINE_DEPTH`] sets at once — one
    /// being applied, one being filled — so the cache keeps both.
    fn recycle_item_buffer_set(&mut self, set: Vec<DecodedItems>) {
        if self.parallel_item_buffer_sets.len() < PIPELINE_DEPTH {
            self.parallel_item_buffer_sets.push(set);
        }
    }

    fn take_batch_scratch(&mut self) -> BatchScratch {
        self.parallel_batch_scratch.pop().unwrap_or_default()
    }

    fn recycle_batch_scratch(&mut self, scratch: BatchScratch) {
        if self.parallel_batch_scratch.len() < PIPELINE_DEPTH {
            self.parallel_batch_scratch.push(scratch);
        }
    }

    /// Staged (single-writer) entry point: batches are round-pipelined.
    pub(super) fn process_buffered_blocks<W: std::io::Write + ?Sized>(
        &mut self,
        input: &[u8],
        logical_len: usize,
        header_limit: usize,
        unpacked_size: u64,
        output_size: &mut u64,
        writer: &mut W,
    ) -> RarResult<usize> {
        self.process_buffered_blocks_with(
            input,
            logical_len,
            header_limit,
            unpacked_size,
            output_size,
            writer,
            true,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn process_buffered_blocks_with<W: std::io::Write + ?Sized>(
        &mut self,
        input: &[u8],
        logical_len: usize,
        header_limit: usize,
        unpacked_size: u64,
        output_size: &mut u64,
        writer: &mut W,
        pipelined: bool,
    ) -> RarResult<usize> {
        let logical_input = input
            .get(..logical_len)
            .ok_or_else(|| RarError::CorruptArchive {
                detail: "RAR5 logical staged input exceeds its padded buffer".into(),
            })?;
        let has_inherited_tables = self.has_current_tables();
        let scanned = phase_diagnostics::measure(Phase::HeaderScan, || {
            scan_complete_blocks(logical_input, header_limit, has_inherited_tables)
        })?;
        if scanned.blocks.is_empty() {
            return Ok(0);
        }

        let processing_result = self.run_block_controller(
            input,
            &scanned.blocks,
            unpacked_size,
            output_size,
            writer,
            pipelined,
        );

        self.block_bits_remaining = 0;
        self.is_last_block = scanned.saw_last_block;
        processing_result?;
        self.flush_filters_and_write(writer)?;
        Ok(scanned.consumed_bytes)
    }

    /// Walk `blocks`, dispatching parallel batches and applying them in order.
    ///
    /// # Round pipelining
    ///
    /// With `pipelined` set, batch K+1's workers are dispatched *while* batch
    /// K's decoded items are applied on this thread, inside a single rayon
    /// scope. That is sound because the only cross-batch dependency in the
    /// decode direction is Huffman-table state: a worker either reads the
    /// tables its own block carries or inherits the set the previous batch's
    /// final assignment produced, and the controller installs that state
    /// before it opens the next scope. Nothing the apply phase touches —
    /// window bytes, `dist_cache`, `last_length`, pending filters, writer
    /// flushes — is ever read back by a worker: [`decode_worker_assignment`]
    /// sees only the immutable staged input, the scanned block table, its
    /// inherited tables, and its own output slots. The staged input is neither
    /// refilled nor compacted until this call returns, so the slice the
    /// in-flight workers hold stays valid for the whole round.
    ///
    /// Apply still happens strictly in batch order, tables are still installed
    /// in decode order, and the two in-flight batches never share an item
    /// buffer set — `front_set` holds the pending batch, `back_set` receives
    /// the batch being decoded, and the two swap once the scope joins.
    #[allow(clippy::too_many_arguments)]
    fn run_block_controller<W: std::io::Write + ?Sized>(
        &mut self,
        input: &[u8],
        blocks: &[BlockInfo],
        unpacked_size: u64,
        output_size: &mut u64,
        writer: &mut W,
        pipelined: bool,
    ) -> RarResult<()> {
        // Adaptive staged callers may select inline work for this round.
        // Bypass worker buffers entirely while retaining the same live window.
        if crate::decompress::policy::serial() {
            return phase_diagnostics::measure(Phase::SerialApply, || {
                self.decode_span_inline(input, blocks, unpacked_size, output_size, writer)
            });
        }
        // The environment override was checked at the member boundary.
        let worker_count = rar_decode_worker_count();
        // The sequential path lets `decode_and_apply_static_batch` own its
        // buffers, so it keeps hitting the same recycled set.
        let mut front_set = if pipelined {
            self.take_item_buffer_set()
        } else {
            Vec::new()
        };
        let mut back_set = if pipelined {
            self.take_item_buffer_set()
        } else {
            Vec::new()
        };
        let mut front_scratch = if pipelined {
            self.take_batch_scratch()
        } else {
            BatchScratch::default()
        };
        let mut back_scratch = if pipelined {
            self.take_batch_scratch()
        } else {
            BatchScratch::default()
        };
        let mut pending: Option<PendingBatch> = None;
        let mut block_index = 0usize;

        let result = (|| -> RarResult<()> {
            while block_index < blocks.len() {
                // A pending batch is only ever carried forward while the member
                // is unfinished (`decode_next_batch_while_applying` drops its
                // successor the moment its apply completes the output), so this
                // is the same guard the strictly sequential loop used. The tail
                // drain below still covers a pending batch on any exit path.
                if *output_size >= unpacked_size {
                    break;
                }
                let span_end = next_span_end(blocks, block_index, blocks.len());
                if blocks[block_index].is_large {
                    self.parallel_mode_exhausted = true;
                }
                if self.parallel_mode_exhausted {
                    // Inline decode writes straight into the window, so the
                    // pending batch has to land first.
                    self.drain_pending_batch(&mut pending, &front_set, output_size, writer)?;
                    if *output_size >= unpacked_size {
                        break;
                    }
                    phase_diagnostics::measure(Phase::SerialApply, || {
                        self.decode_span_inline(
                            input,
                            &blocks[block_index..span_end],
                            unpacked_size,
                            output_size,
                            writer,
                        )
                    })?;
                    block_index = span_end;
                    continue;
                }
                let batch_end =
                    next_controller_batch_end(blocks, block_index, blocks.len(), worker_count);
                if worker_count > 1 && batch_end - block_index >= MIN_PARALLEL_BLOCKS {
                    if !pipelined {
                        self.decode_and_apply_static_batch(
                            input,
                            blocks,
                            block_index..batch_end,
                            output_size,
                            writer,
                        )?;
                        block_index = batch_end;
                        continue;
                    }
                    // A failed batch never gets a successor: its error surfaces
                    // as soon as its successful prefix has been applied.
                    if pending
                        .as_ref()
                        .is_some_and(|batch| batch.failure.is_some())
                    {
                        self.drain_pending_batch(&mut pending, &front_set, output_size, writer)?;
                    }
                    match pending.take() {
                        Some(batch) => {
                            pending = self.decode_next_batch_while_applying(
                                input,
                                blocks,
                                block_index..batch_end,
                                batch,
                                &front_set,
                                &mut back_set,
                                &mut back_scratch,
                                unpacked_size,
                                output_size,
                                writer,
                            )?;
                            // The freshly decoded batch now owns the back set;
                            // make it the pending (front) one for the next step.
                            std::mem::swap(&mut front_set, &mut back_set);
                            std::mem::swap(&mut front_scratch, &mut back_scratch);
                        }
                        None => {
                            pending = Some(self.decode_static_batch_into(
                                input,
                                blocks,
                                block_index..batch_end,
                                &mut front_set,
                                &mut front_scratch,
                            )?);
                        }
                    }
                    block_index = batch_end;
                } else {
                    self.drain_pending_batch(&mut pending, &front_set, output_size, writer)?;
                    if *output_size >= unpacked_size {
                        break;
                    }
                    let inline_end = if worker_count > 1 && span_end - block_index > 2 {
                        block_index + 1
                    } else {
                        span_end
                    };
                    phase_diagnostics::measure(Phase::SerialApply, || {
                        self.decode_span_inline(
                            input,
                            &blocks[block_index..inline_end],
                            unpacked_size,
                            output_size,
                            writer,
                        )
                    })?;
                    block_index = inline_end;
                }
            }
            // The last batch of the round has no successor to hide behind.
            self.drain_pending_batch(&mut pending, &front_set, output_size, writer)
        })();

        if pipelined {
            // Back first so the front slot — the one the next round's priming
            // batch takes — is the one most recently grown to size.
            self.recycle_item_buffer_set(back_set);
            self.recycle_item_buffer_set(front_set);
            self.recycle_batch_scratch(back_scratch);
            self.recycle_batch_scratch(front_scratch);
        }
        result
    }

    /// Apply a decoded-but-unapplied batch, then surface its decode failure.
    ///
    /// A no-op when nothing is pending, which is every call on the sequential
    /// path and the drains that bracket inline spans.
    fn drain_pending_batch<W: std::io::Write + ?Sized>(
        &mut self,
        pending: &mut Option<PendingBatch>,
        items: &[DecodedItems],
        output_size: &mut u64,
        writer: &mut W,
    ) -> RarResult<()> {
        let Some(batch) = pending.take() else {
            return Ok(());
        };
        phase_diagnostics::measure(Phase::SerialApply, || {
            self.apply_decoded_items_parallel(&items[..batch.apply_len], output_size, writer)
        })?;
        match batch.failure {
            Some(failure) => Err(failure.error),
            None => Ok(()),
        }
    }

    /// Decode one batch into `items` and install its final table state.
    ///
    /// This is the pipeline's prime step: it barriers on worker decode exactly
    /// as the sequential path does, but leaves the apply to a later drain (or
    /// to the calling thread of the next batch's scope).
    fn decode_static_batch_into(
        &mut self,
        input: &[u8],
        blocks: &[BlockInfo],
        range: std::ops::Range<usize>,
        items: &mut Vec<DecodedItems>,
        scratch: &mut BatchScratch,
    ) -> RarResult<PendingBatch> {
        let worker_count = rar_decode_worker_count();
        if worker_count <= 1 || range.end - range.start > batch_plan::capacity(worker_count) {
            return Err(RarError::CorruptArchive {
                detail: "RAR5 parallel controller received an invalid dispatch".into(),
            });
        }
        let inherited_tables = self.current_tables();
        let initial_code_lengths = self.code_lengths.clone();
        let extra_dist = self.extra_dist;
        let active = decoded_item_buffers(items, range.end - range.start);
        let outcome = phase_diagnostics::measure(Phase::WorkerDecode, || {
            parallel_decode_static(
                input,
                blocks,
                range.clone(),
                inherited_tables.as_ref(),
                &initial_code_lengths,
                extra_dist,
                active,
                scratch,
            )
        })?;
        Ok(self.finish_decoded_batch(range, outcome, scratch))
    }

    /// Install a joined batch's table state and describe what is left to apply.
    ///
    /// Installing before the apply — the sequential path installs after — is
    /// safe because the two touch disjoint decoder state, and it is required
    /// by the pipeline: the successor batch snapshots its inherited tables
    /// from here before its scope opens.
    fn finish_decoded_batch(
        &mut self,
        range: std::ops::Range<usize>,
        outcome: ParallelDecodeOutcome,
        scratch: &mut BatchScratch,
    ) -> PendingBatch {
        let apply_end = outcome
            .first_failure
            .as_ref()
            .map_or(range.end, |failure| failure.block_index);
        // Only state from an assignment that finished ahead of the failing
        // block is safe to install.
        if let Some(state) = scratch.take_final_state(outcome.final_state_index) {
            self.set_table_state(state);
        }
        PendingBatch {
            apply_len: apply_end - range.start,
            failure: outcome.first_failure,
        }
    }

    /// Dispatch `range`'s workers and apply the pending batch on this thread.
    ///
    /// One `in_place_scope`: the assignments go to the pool, then the calling
    /// thread — this one — runs the serial apply of the batch decoded last
    /// step. The scope only returns once every spawned assignment has joined,
    /// so the collected outcome is complete.
    ///
    /// Returns the freshly decoded batch as the new pending batch, or `None`
    /// when the pending apply completed the member: the sequential controller
    /// would have stopped before dispatching this batch at all, so its items,
    /// its table state and any decode failure it produced are discarded.
    ///
    /// Diagnostics: the scope wall is attributed to [`Phase::WorkerDecode`] and
    /// the inline apply to [`Phase::SerialApply`]. Those two spans now overlap
    /// by construction, so for a pipelined round their sum exceeds the wall
    /// clock; neither is inflated, but they can no longer be added up.
    #[allow(clippy::too_many_arguments)]
    fn decode_next_batch_while_applying<W: std::io::Write + ?Sized>(
        &mut self,
        input: &[u8],
        blocks: &[BlockInfo],
        range: std::ops::Range<usize>,
        pending: PendingBatch,
        pending_items: &[DecodedItems],
        next_items: &mut Vec<DecodedItems>,
        next_scratch: &mut BatchScratch,
        unpacked_size: u64,
        output_size: &mut u64,
        writer: &mut W,
    ) -> RarResult<Option<PendingBatch>> {
        let batch_len = range.end - range.start;
        // Everything fallible that has to happen before the scope opens. A
        // rejected successor must not cost the pending batch its place in apply
        // order, so the pending apply still runs before the error escapes.
        let planned = (|| -> RarResult<&'static ThreadPool> {
            let pool = rar_decode_pool().ok_or_else(|| RarError::CorruptArchive {
                detail: "RAR5 parallel controller has no worker pool".into(),
            })?;
            let worker_count = pool.current_num_threads().min(MAX_PARALLEL_THREADS);
            if worker_count <= 1 || batch_len > batch_plan::capacity(worker_count) {
                return Err(RarError::CorruptArchive {
                    detail: "RAR5 parallel controller received an invalid dispatch".into(),
                });
            }
            plan_batch_dispatch(blocks, range.clone(), batch_len, worker_count, next_scratch)?;
            Ok(pool)
        })();
        let pool = match planned {
            Ok(pool) => pool,
            Err(error) => {
                let mut pending = Some(pending);
                self.drain_pending_batch(&mut pending, pending_items, output_size, writer)?;
                return Err(error);
            }
        };
        let worker_count = pool.current_num_threads().min(MAX_PARALLEL_THREADS);
        let active_next = decoded_item_buffers(next_items, batch_len);

        // Snapshot after the previous batch's tables are installed: this is the
        // whole cross-batch dependency, and it is already resolved here.
        let inherited_tables = self.current_tables();
        let initial_code_lengths = self.code_lengths.clone();
        let mut diagnostics = BatchDiagnostics::start(next_scratch.assignments.len(), worker_count);
        let worker_options = WorkerOptions {
            extra_dist: self.extra_dist,
            diagnostics_enabled: diagnostics.is_enabled(),
        };
        let apply_items = &pending_items[..pending.apply_len];
        let mut apply_result: RarResult<()> = Ok(());

        let BatchScratch {
            assignments,
            results,
        } = &mut *next_scratch;
        let scope_timer = phase_diagnostics::Timer::new(Phase::WorkerDecode);
        pool.in_place_scope(|scope| {
            let dispatch_nanos = spawn_batch_assignments(
                scope,
                input,
                blocks,
                assignments.as_slice(),
                inherited_tables.as_ref(),
                &initial_code_lengths,
                worker_options,
                active_next,
                results.as_mut_slice(),
            );
            diagnostics.record_dispatch(dispatch_nanos);
            // The overlap: workers are already running on the pool while this
            // thread walks the previous batch's items into the window.
            apply_result = phase_diagnostics::measure(Phase::SerialApply, || {
                self.apply_decoded_items_parallel(apply_items, output_size, writer)
            });
        });
        scope_timer.finish();

        let outcome = collect_batch_outcome(next_scratch);
        diagnostics.finish(&next_scratch.results);
        // The pending batch's apply error wins, exactly as it does when the two
        // phases run one after the other.
        apply_result?;
        let outcome = outcome?;
        if *output_size >= unpacked_size {
            // The member finished inside the apply above. The sequential
            // controller would never have dispatched this batch, so nothing it
            // produced may be installed or reported.
            return Ok(None);
        }
        Ok(Some(self.finish_decoded_batch(
            range,
            outcome,
            next_scratch,
        )))
    }

    /// Applies a segment's tape from [`decode_segment`]. See [`super::split`].
    pub(super) fn apply_segment<W: std::io::Write + ?Sized>(
        &mut self,
        words: &[u32],
        literals: &[u8],
        output_size: &mut u64,
        writer: &mut W,
    ) -> RarResult<()> {
        let mut decode_limit = self.decode_limit();
        self.apply_tape(words, literals, &mut decode_limit, output_size, writer)?;
        Ok(())
    }

    /// Decodes a segment straight into the window. See [`super::split`].
    pub(super) fn decode_segment_inline<W: std::io::Write + ?Sized>(
        &mut self,
        input: &[u8],
        len: usize,
        output_size: &mut u64,
        writer: &mut W,
    ) -> RarResult<()> {
        let blocks = scan_segment(input, len)?;
        let unpacked_size = self.current_file_unpacked_size;
        self.decode_span_inline(input, &blocks, unpacked_size, output_size, writer)
    }

    fn has_current_tables(&self) -> bool {
        self.nc_table.is_some()
            && self.dc_table.is_some()
            && self.ldc_table.is_some()
            && self.rc_table.is_some()
    }

    /// Snapshot the installed tables for a batch: four refcount bumps, not four
    /// table copies.
    fn current_tables(&self) -> Option<TableSet> {
        match (
            &self.nc_table,
            &self.dc_table,
            &self.ldc_table,
            &self.rc_table,
        ) {
            (Some(nc), Some(dc), Some(ldc), Some(rc)) => Some(TableSet {
                nc: Arc::clone(nc),
                dc: Arc::clone(dc),
                ldc: Arc::clone(ldc),
                rc: Arc::clone(rc),
            }),
            _ => None,
        }
    }

    fn set_table_state(&mut self, state: WorkerState) {
        if let Some(tables) = state.tables {
            self.nc_table = Some(tables.nc);
            self.dc_table = Some(tables.dc);
            self.ldc_table = Some(tables.ldc);
            self.rc_table = Some(tables.rc);
        }
        self.code_lengths = state.code_lengths;
    }

    fn install_inline_tables(&mut self, tables: &TableSet) {
        self.nc_table = Some(Arc::clone(&tables.nc));
        self.dc_table = Some(Arc::clone(&tables.dc));
        self.ldc_table = Some(Arc::clone(&tables.ldc));
        self.rc_table = Some(Arc::clone(&tables.rc));
    }

    fn decode_span_inline<W: std::io::Write + ?Sized>(
        &mut self,
        input: &[u8],
        span: &[BlockInfo],
        unpacked_size: u64,
        output_size: &mut u64,
        writer: &mut W,
    ) -> RarResult<()> {
        let mut tables = if span.first().is_some_and(|block| block.table_present) {
            None
        } else {
            self.current_tables()
        };
        let mut code_lengths = self.code_lengths.clone();
        for source in span {
            if source.is_large {
                self.parallel_mode_exhausted = true;
            }
            let prepared = prepare_block(
                input,
                source,
                &mut tables,
                &mut code_lengths,
                self.extra_dist,
            )?;
            if source.table_present {
                self.install_inline_tables(tables.as_ref().expect("prepared block has tables"));
            }
            self.code_lengths.copy_from_slice(&code_lengths);
            self.decode_block_inline(input, &prepared, unpacked_size, output_size, writer)?;
            if *output_size >= unpacked_size {
                break;
            }
        }
        Ok(())
    }

    /// Decode one batch and apply it, with a barrier in between.
    ///
    /// The non-pipelined controller path — the chunked volume drivers, and the
    /// failure-semantics tests that pin its exact ordering. The pipelined path
    /// splits the same work across [`Self::decode_static_batch_into`] and
    /// [`Self::decode_next_batch_while_applying`] instead.
    fn decode_and_apply_static_batch<W: std::io::Write + ?Sized>(
        &mut self,
        input: &[u8],
        blocks: &[BlockInfo],
        range: std::ops::Range<usize>,
        output_size: &mut u64,
        writer: &mut W,
    ) -> RarResult<()> {
        let worker_count = rar_decode_worker_count();
        if worker_count <= 1 || range.end - range.start > batch_plan::capacity(worker_count) {
            return Err(RarError::CorruptArchive {
                detail: "RAR5 parallel controller received an invalid dispatch".into(),
            });
        }
        let inherited_tables = self.current_tables();
        let initial_code_lengths = self.code_lengths.clone();
        let mut set = self.take_item_buffer_set();
        let mut scratch = self.take_batch_scratch();
        let result = (|| {
            let active = decoded_item_buffers(&mut set, range.end - range.start);
            let outcome = phase_diagnostics::measure(Phase::WorkerDecode, || {
                parallel_decode_static(
                    input,
                    blocks,
                    range.clone(),
                    inherited_tables.as_ref(),
                    &initial_code_lengths,
                    self.extra_dist,
                    active,
                    &mut scratch,
                )
            })?;
            let apply_end = outcome
                .first_failure
                .as_ref()
                .map_or(range.end, |failure| failure.block_index);
            // Only state from an assignment that finished ahead of the failing
            // block is safe to install.
            let final_state = scratch.take_final_state(outcome.final_state_index);
            let apply_result = phase_diagnostics::measure(Phase::SerialApply, || {
                self.apply_decoded_items_parallel(
                    &active[..apply_end - range.start],
                    output_size,
                    writer,
                )
            });
            if let Some(state) = final_state {
                self.set_table_state(state);
            }
            apply_result?;
            if let Some(failure) = outcome.first_failure {
                return Err(failure.error);
            }
            Ok(())
        })();
        self.recycle_item_buffer_set(set);
        self.recycle_batch_scratch(scratch);
        result
    }

    /// Decode one block straight into the window.
    ///
    /// When the whole payload plus the fast reader's lookahead guard is present
    /// — always true for the staged padded buffer, and true for every interior
    /// block of an in-memory member — this uses the bounded [`BlockReader`],
    /// whose bit accessors are branch-free loads. It reads the same bits as the
    /// checked reader over the same slice, so the output is identical; the
    /// checked [`BitReader`] remains the fallback for tail blocks.
    fn decode_block_inline<W: std::io::Write + ?Sized>(
        &mut self,
        input: &[u8],
        block: &BlockInfo,
        unpacked_size: u64,
        output_size: &mut u64,
        writer: &mut W,
    ) -> RarResult<()> {
        self.block_bits_remaining = block.payload_bits as i64;
        let byte_offset = block.payload_bit_offset / 8;
        let bit_remainder = block.payload_bit_offset % 8;
        let slice = input
            .get(byte_offset..)
            .ok_or_else(|| RarError::CorruptArchive {
                detail: "RAR5 block data starts beyond the staged input".into(),
            })?;
        let block_end_bits = bit_remainder + block.payload_bits;

        if let Ok(mut reader) = BlockReader::new(slice, bit_remainder, block_end_bits) {
            return self.decode_block(&mut reader, unpacked_size, output_size, writer);
        }

        let mut reader = BitReader::new(slice);
        if bit_remainder > 0 {
            reader.skip_bits(bit_remainder as u32)?;
        }

        self.decode_block(&mut reader, unpacked_size, output_size, writer)
    }

    /// `output_size` is the oracle's `UnpPtr` measured from the file start, so
    /// it counts every byte a match copies into the dictionary. What of it
    /// reaches the caller is the write layer's decision, not this loop's — the
    /// bound comes from `decode_limit`, which the serial loop uses too.
    fn apply_decoded_items_parallel<W: std::io::Write + ?Sized>(
        &mut self,
        all_items: &[DecodedItems],
        output_size: &mut u64,
        writer: &mut W,
    ) -> RarResult<()> {
        let mut decode_limit = self.decode_limit();
        for block_items in all_items {
            if !self.apply_tape(
                &block_items.words,
                &block_items.literals,
                &mut decode_limit,
                output_size,
                writer,
            )? {
                break;
            }
        }
        Ok(())
    }

    /// Applies one tape in order. Returns false once the output reached the
    /// decode limit. A tape from another worker is checked as it is read, so
    /// a damaged one fails instead of reading past its ends.
    fn apply_tape<W: std::io::Write + ?Sized>(
        &mut self,
        words: &[u32],
        literals: &[u8],
        decode_limit: &mut u64,
        output_size: &mut u64,
        writer: &mut W,
    ) -> RarResult<bool> {
        let mut index = 0usize;
        let mut literal = 0usize;
        while index < words.len() {
            if self.pending_filters.is_empty() {
                (index, literal) = self.apply_words_fast(
                    words,
                    literals,
                    index,
                    literal,
                    *decode_limit,
                    output_size,
                );
                if index == words.len() {
                    break;
                }
            }
            // The operation the fast path left: its literals, then its
            // action, each checked against the decode limit and preceded by a
            // flush once the border is reached, as the serial symbol loop
            // does, so both engines write at identical output offsets.
            let word = words[index];
            let lits = head_lits(word);
            let length = head_length(word);
            let kind = word >> KIND_SHIFT;
            let extra_words = match kind {
                KIND_MATCH => 1,
                KIND_ESCAPE => 4,
                _ => 0,
            };
            let extra = words
                .get(index + 1..index + 1 + extra_words)
                .ok_or_else(corrupt_tape)?;
            let mut bytes = literals
                .get(literal..literal + lits)
                .ok_or_else(corrupt_tape)?;
            index += 1 + extra_words;
            literal += lits;

            if lits != 0 {
                if *output_size >= *decode_limit {
                    return Ok(false);
                }
                while !bytes.is_empty() && *output_size < *decode_limit {
                    if self.window.total_written() >= self.flush_at {
                        self.flush_stream_output(writer)?;
                    }
                    let room = literal_run_room(
                        self.flush_at,
                        self.window.total_written(),
                        self.window.total_flushed(),
                        self.window.dict_size(),
                    );
                    if room == 0 {
                        return Err(RarError::CorruptArchive {
                            detail: "RAR5 literal replay cannot advance within dictionary window"
                                .into(),
                        });
                    }
                    let take = bytes
                        .len()
                        .min(room)
                        .min((*decode_limit - *output_size).min(usize::MAX as u64) as usize);
                    self.window.put_bytes(&bytes[..take]);
                    *output_size += take as u64;
                    bytes = &bytes[take..];
                }
            }
            if kind == KIND_LITERALS {
                continue;
            }
            if *output_size >= *decode_limit {
                return Ok(false);
            }
            if self.window.total_written() >= self.flush_at {
                self.flush_stream_output(writer)?;
            }

            match kind {
                KIND_MATCH => {
                    let distance = extra[0] as usize;
                    self.insert_old_dist(distance);
                    self.last_length = length;
                    self.replay_match(distance, length, output_size, writer)?;
                }
                KIND_REPEAT => {
                    if self.last_length != 0 {
                        let distance = self.dist_cache[0];
                        let full_len = self.last_length;
                        self.replay_match(distance, full_len, output_size, writer)?;
                    }
                }
                KIND_ESCAPE => {
                    if length == ESCAPE_LONG_MATCH as usize {
                        let length = extra[0] as usize;
                        let distance = u64::from(extra[1]) | u64::from(extra[2]) << 32;
                        let distance = usize::try_from(distance)
                            .map_err(|_| super::distance_out_of_range_error(distance))?;
                        self.insert_old_dist(distance);
                        self.last_length = length;
                        self.replay_match(distance, length, output_size, writer)?;
                    } else if length == ESCAPE_FILTER as usize {
                        let filter_type = extra[0] as u8;
                        let channels = (extra[0] >> 8) as u8;
                        let block_length = extra[1];
                        let block_start_delta = u64::from(extra[2]) | u64::from(extra[3]) << 32;
                        // Registration is a queue push, exactly as in the serial
                        // path; only an overflowing queue forces a write.
                        let block_start =
                            self.current_file_base_total + *output_size + block_start_delta;
                        self.register_pending_filter(
                            PendingFilter {
                                filter_type: FilterType::from_code(filter_type),
                                block_start,
                                block_length: block_length as usize,
                                channels,
                            },
                            writer,
                        )?;
                        // Same refresh as the serial loop's filter arm: only a
                        // newly queued block can move the bound.
                        *decode_limit = self.decode_limit();
                    } else {
                        return Err(corrupt_tape());
                    }
                }
                kind => {
                    let distance = self.promote_old_dist((kind - KIND_CACHE) as usize)?;
                    self.last_length = length;
                    self.replay_match(distance, length, output_size, writer)?;
                }
            }
        }

        Ok(true)
    }

    /// Applies operations from `index` while nothing can need the exact path:
    /// no filter is queued, every byte lands before the flush border, the
    /// decode limit and the end of the ring, and every match reads bytes that
    /// do not wrap around the ring (see [`super::window::fast_source`]).
    /// Returns where it stopped, always at the start of an operation; the
    /// caller applies that one the exact way.
    #[inline(never)]
    fn apply_words_fast(
        &mut self,
        words: &[u32],
        literals: &[u8],
        mut index: usize,
        mut literal: usize,
        decode_limit: u64,
        output_size: &mut u64,
    ) -> (usize, usize) {
        let (base, start, ring, dict_size, wrapped) = self.window.fast_begin();
        let flush_room = self.flush_at.saturating_sub(self.window.total_written());
        let limit_room = decode_limit.saturating_sub(*output_size);
        let end = start + flush_room.min(limit_room).min((ring - start) as u64) as usize;
        let mut pos = start;
        let mut cache = self.dist_cache;
        let mut last_length = self.last_length;
        while index < words.len() {
            let word = words[index];
            let lits = head_lits(word);
            let mut length = head_length(word);
            if lits > end - pos || lits > literals.len() - literal {
                break;
            }
            let at = pos + lits;
            let distance;
            let mut next_cache = cache;
            let step;
            match word >> KIND_SHIFT {
                KIND_MATCH => {
                    let Some(&next) = words.get(index + 1) else {
                        break;
                    };
                    distance = next as usize;
                    next_cache = [distance, cache[0], cache[1], cache[2]];
                    step = 2;
                }
                KIND_LITERALS => {
                    distance = 0;
                    length = 0;
                    step = 1;
                }
                KIND_REPEAT => {
                    distance = cache[0];
                    length = last_length;
                    step = 1;
                }
                KIND_ESCAPE => break,
                3 => {
                    distance = cache[0];
                    step = 1;
                }
                4 => {
                    distance = cache[1];
                    next_cache = [distance, cache[0], cache[2], cache[3]];
                    step = 1;
                }
                5 => {
                    distance = cache[2];
                    next_cache = [distance, cache[0], cache[1], cache[3]];
                    step = 1;
                }
                _ => {
                    distance = cache[3];
                    next_cache = [distance, cache[0], cache[1], cache[2]];
                    step = 1;
                }
            }
            let mut src = 0;
            if length != 0 {
                if length > end - at {
                    break;
                }
                // Otherwise the exact path applies this operation.
                let Some(source) =
                    super::window::fast_source(at, distance, length, ring, dict_size, wrapped)
                else {
                    break;
                };
                src = source;
            } else if word >> KIND_SHIFT != KIND_LITERALS && word >> KIND_SHIFT != KIND_REPEAT {
                // A zero-length match only comes from a damaged tape.
                break;
            }
            debug_assert!(at <= ring && lits <= literals.len() - literal);
            // SAFETY: `pos + lits <= end <= ring`, the allocation holds
            // `COPY_OVERRUN` more bytes, and the literal run is inside
            // `literals`.
            unsafe { super::window::fast_literals(base, pos, literals, literal, lits) };
            literal += lits;
            index += step;
            pos = at;
            if word >> KIND_SHIFT != KIND_REPEAT {
                cache = next_cache;
                last_length = if length != 0 { length } else { last_length };
            }
            if length != 0 {
                // SAFETY: `fast_source` accepted this source for `at` and
                // `length`, `at + length <= end <= ring`, and the source ends
                // inside the ring as well; the allocation holds
                // `COPY_OVERRUN` bytes past it.
                debug_assert!(pos + length <= ring && src + length <= ring);
                unsafe { super::window::fast_copy(base, src, pos, length) };
                pos += length;
            }
        }
        self.window.fast_commit(pos, pos - start);
        *output_size += (pos - start) as u64;
        self.dist_cache = cache;
        self.last_length = last_length;
        (index, literal)
    }

    // Literal replay may enter the soft border's match slack while a filter is
    // incomplete. Bound subsequent copies by retained capacity as well. Splitting
    // an overlapping match preserves its distance and lets completed filters flush
    // before the remaining bytes reuse their dictionary space.
    fn replay_match<W: std::io::Write + ?Sized>(
        &mut self,
        distance: usize,
        mut remaining: usize,
        output_size: &mut u64,
        writer: &mut W,
    ) -> RarResult<()> {
        while remaining != 0 {
            let retained = self
                .window
                .total_written()
                .saturating_sub(self.window.total_flushed());
            let room = (self.window.dict_size() as u64).saturating_sub(retained) as usize;
            if room == 0 {
                return Err(RarError::CorruptArchive {
                    detail: "RAR5 match replay cannot advance within dictionary window".into(),
                });
            }
            let take = remaining.min(room);
            self.window.copy(distance, take)?;
            *output_size += take as u64;
            remaining -= take;
            if remaining != 0 {
                self.flush_stream_output(writer)?;
            }
        }
        Ok(())
    }
}

fn corrupt_tape() -> RarError {
    RarError::CorruptArchive {
        detail: "RAR5 decoded segment is damaged".into(),
    }
}

// The flush border is a soft threshold that reserves room for a whole LZ
// item. A pending filter can keep it behind the write pointer. In that case
// advance one literal, as the serial loop does, then retry the flush. Always
// respect the hard retained-window capacity, even if no flush made progress.
fn literal_run_room(flush_at: u64, written: u64, flushed: u64, dict_size: usize) -> usize {
    let retained = written.saturating_sub(flushed);
    let capacity = (dict_size as u64).saturating_sub(retained);
    flush_at.saturating_sub(written).max(1).min(capacity) as usize
}
