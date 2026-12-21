//! LZ block decompression orchestrator for RAR5.
//!
//! RAR5 compressed data is organized into blocks, each with a byte-aligned
//! header followed by Huffman-encoded LZ data. Unlike RAR3, RAR5 uses only
//! LZ+Huffman compression (no PPMd blocks).
//!
//! Block header (byte-aligned):
//! - `flags` (1 byte): `bit_size[0:2]`, `byte_count[3:4]`, `is_last[6]`,
//!   `table_present[7]`
//! - `checksum` (1 byte): XOR of flags and all size bytes, must equal 0x5A
//! - `block_size_bytes` (1-3 bytes, LE): high part of block size
//! - Extra bits from bitstream: low part of block size (bit_size+1 bits)
//!
//! Symbol interpretation (NC table, 306 symbols):
//! - 0-255: literal bytes
//! - 256: filter marker
//! - 257: repeat previous match (same length, same `distance[0]`)
//! - 258-261: repeat distance cache references (length from RC table)
//! - 262-305: inline length codes with extra bits (distance from DC/LDC tables)

pub(super) mod batch_plan;
pub mod bitstream;
pub(super) mod block_reader;
pub mod filter;
pub mod huffman;
#[cfg(target_family = "wasm")]
mod no_threads;
mod parallel;
pub(super) mod phase_diagnostics;
pub(crate) mod split;
pub(super) mod staged_input;
pub mod window;

use std::io::{Read, Write};
use std::sync::Arc;

use crate::error::{RarError, RarResult};
use crate::limits::RAR_MIN_LZ_WINDOW_SIZE;
use bitstream::{BitRead, BitReader, StreamingBitReader};
use filter::{FilterType, PendingFilter};
use huffman::HuffmanTable;
use staged_input::StagedInput;
use window::Window;

/// Maximum number of length slots.
const NUM_LENGTH_SLOTS: usize = 44;

/// Number of entries in the last-distance cache.
const DIST_CACHE_SIZE: usize = 4;

/// Maximum number of pending filters to hold before treating the archive as invalid.
/// Defensive RAR filter queue bound.
const MAX_PENDING_FILTERS: usize = 8192;

/// Maximum filter block size accepted from the bitstream.
/// RAR filter blocks above this size are treated as invalid.
const MAX_FILTER_BLOCK_SIZE: usize = 0x400000;

/// Maximum number of bytes to accumulate before flushing decoded output.
/// The oracle uses 4 MiB; 256 KiB hands the bytes to the checksum and the
/// writer while they are still in the CPU cache (about 10% faster on a 32 MB
/// dictionary). Only the offsets of the writes change, not the bytes.
const UNPACK_MAX_WRITE: usize = 0x40000;
const STREAMING_PARALLEL_MIN_PROCESS_SIZE: usize = 1024;
/// Trailing staged bytes treated as unreliable for header/table parsing while
/// more input may follow: a block header plus full Huffman tables fit well
/// within this margin, so anything parsed before it only touches real bits.
const STREAMING_HEADER_MARGIN: usize = 1024;
/// Bit margin the mid-block staged decode keeps in reserve so no symbol read
/// can reach the staging edge, where 16-bit peeks would otherwise fabricate
/// zero bits in place of real, not-yet-staged data.
/// The widest RAR5 symbol (code + length extra + distance code + high distance
/// bits + align code, or a filter descriptor) stays under 128 bits.
const STREAMING_SYMBOL_MARGIN_BITS: i64 = 512;
const STREAMING_LARGE_BLOCK_BYTES: i64 = 0x20000;
const MAX_INCREMENTAL_LZ_MATCH: u64 = 0x1004;

/// State for the LZ decompressor.
pub struct LzDecoder {
    /// Sliding window / ring buffer.
    window: Window,
    /// Last-distance cache (4 entries for repeat matches).
    dist_cache: [usize; DIST_CACHE_SIZE],
    /// Length of the last match (for symbol 257 repeat).
    last_length: usize,
    /// Current Huffman tables (kept across blocks when table_present is false).
    nc_table: Option<Arc<HuffmanTable>>,
    dc_table: Option<Arc<HuffmanTable>>,
    ldc_table: Option<Arc<HuffmanTable>>,
    rc_table: Option<Arc<HuffmanTable>>,
    /// Persistent code lengths for delta encoding across blocks.
    code_lengths: Vec<u8>,
    /// RAR7 uses larger distance tables and longer high-distance reads.
    extra_dist: bool,
    /// Number of compressed bits remaining in the current block.
    /// When 0, a new block header must be read.
    block_bits_remaining: i64,
    /// Whether the current block is the last one.
    is_last_block: bool,
    /// Filters pending application to ranges of the current output.
    ///
    /// Kept sorted by `block_start` by [`filter::push_pending_filter`], so the
    /// flush path can drain completed filters off the front without sorting.
    pending_filters: Vec<PendingFilter>,
    /// Precomputed absolute output offset at which the next write happens.
    ///
    /// RAR compares one precomputed `WriteBorder` per symbol instead of
    /// recomputing a threshold; the flush routines re-derive this after every
    /// write. See [`Self::recompute_flush_border`].
    flush_at: u64,
    /// Absolute output offset where the current file begins in the window.
    current_file_base_total: u64,
    /// `Unpack::WrittenFileSize` for the current file.
    ///
    /// The oracle's counter, not a count of emitted bytes: `UnpWriteData`
    /// advances it by the *full* span it was handed even when it clamped the
    /// write to the declared size, and stops advancing once it has reached that
    /// size (unpack50.cpp:538-548). It advances by filter block length even
    /// when an unsupported filter suppresses the output, and it is what the
    /// E8/ARM filters take their file offset from.
    current_file_written_size: u64,
    /// Bytes this member has actually handed to the writer.
    ///
    /// Differs from `current_file_written_size` on exactly the streams this
    /// bounding is about: a clamped raw span advances the counter without
    /// emitting, and a filtered block is emitted without being clamped.
    current_file_emitted: u64,
    /// The member's declared unpacked size, i.e. the oracle's `DestUnpSize`.
    current_file_unpacked_size: u64,
    /// Recycled decoded-item buffers for one bounded RAR5 controller batch.
    /// Workers fill these slots before the caller applies them in archive order.
    parallel_item_buffer_sets: Vec<Vec<parallel::DecodedItems>>,
    /// Recycled per-batch controller bookkeeping (assignments, worker results).
    ///
    /// More than one is cached: the pipelined controller keeps one batch in
    /// flight on the pool while the previous batch is applied on its thread.
    parallel_batch_scratch: Vec<parallel::BatchScratch>,
    /// A large compressed block switches the remainder of the current file
    /// to inline decoding so decoded-item memory remains bounded.
    parallel_mode_exhausted: bool,
    /// Recycled input staging buffer for the streaming decode paths.
    ///
    /// Allocated on the first streaming decode and reset per member, so a
    /// multi-member archive pays for the staging area once rather than once
    /// per file.
    staged_input: Option<StagedInput>,
}

impl LzDecoder {
    /// Map a RAR unpack version onto its distance-table width.
    ///
    /// RAR stores `ExtraDist` per file, so this is re-derived for every member
    /// that enters the decoder — at construction, on a solid continuation, and
    /// on a non-solid reuse.
    fn extra_dist_for_version(version: u8) -> RarResult<bool> {
        match version {
            0 => Ok(false),
            // RAR 7.0 LZ is stored as version 1.
            1 => Ok(true),
            _ => Err(RarError::UnsupportedCompression { method: 0, version }),
        }
    }

    /// Fallibly create a new LZ decoder with the specified dictionary size.
    pub fn try_new(dict_size: usize, version: u8) -> RarResult<Self> {
        let extra_dist = Self::extra_dist_for_version(version)?;
        let total_symbols = huffman::total_symbols(extra_dist);
        let mut decoder = Self {
            window: Window::try_new(dict_size)?,
            dist_cache: [usize::MAX; DIST_CACHE_SIZE],
            last_length: 0,
            nc_table: None,
            dc_table: None,
            ldc_table: None,
            rc_table: None,
            code_lengths: vec![0u8; total_symbols],
            extra_dist,
            block_bits_remaining: 0,
            is_last_block: false,
            pending_filters: Vec::new(),
            flush_at: 0,
            current_file_base_total: 0,
            current_file_written_size: 0,
            current_file_emitted: 0,
            // "No declared size yet": a decoder that has not begun a member
            // must not have its writes clamped to zero. `begin_file_decode`
            // installs the member's real `DestUnpSize`.
            current_file_unpacked_size: u64::MAX,
            parallel_item_buffer_sets: Vec::new(),
            parallel_batch_scratch: Vec::new(),
            parallel_mode_exhausted: false,
            staged_input: None,
        };
        decoder.recompute_flush_border();
        Ok(decoder)
    }

    fn flush_threshold(&self) -> usize {
        self.window.dict_size().clamp(1, UNPACK_MAX_WRITE)
    }

    /// Re-derive the write border after a flush.
    ///
    /// RAR sets `WriteBorder = UnpPtr + Min(MaxWinSize, UNPACK_MAX_WRITE)` and
    /// then pulls it back to the write pointer when that is nearer, so a write
    /// that could not drain the window (a pending filter still covers it) still
    /// forces a retry before the ring fills. Subtracting the widest single LZ
    /// item folds RAR's `<= MAX_INC_LZ_MATCH` slack into one comparison.
    fn recompute_flush_border(&mut self) {
        self.flush_at = Self::flush_border(
            self.window.total_written(),
            self.window.total_flushed(),
            self.window.dict_size(),
            self.flush_threshold(),
        );
    }

    fn flush_border(
        total_written: u64,
        total_flushed: u64,
        dict_size: usize,
        write_span: usize,
    ) -> u64 {
        let write_border = total_written.saturating_add(write_span as u64);
        let window_border = total_flushed.saturating_add(dict_size as u64);
        write_border
            .min(window_border)
            .saturating_sub(MAX_INCREMENTAL_LZ_MATCH)
    }

    fn begin_file_decode(&mut self, unpacked_size: u64) {
        self.pending_filters.clear();
        self.current_file_base_total = self.window.total_written();
        self.current_file_written_size = 0;
        self.current_file_emitted = 0;
        self.current_file_unpacked_size = unpacked_size;
        self.window.mark_flushed(self.current_file_base_total);
        self.parallel_mode_exhausted = false;
        self.recompute_flush_border();
    }

    #[inline]
    pub(super) fn insert_old_dist(&mut self, distance: usize) {
        self.dist_cache[3] = self.dist_cache[2];
        self.dist_cache[2] = self.dist_cache[1];
        self.dist_cache[1] = self.dist_cache[0];
        self.dist_cache[0] = distance;
    }

    #[inline]
    pub(super) fn promote_old_dist(&mut self, cache_idx: usize) -> RarResult<usize> {
        let distance = self.dist_cache[cache_idx];

        if cache_idx > 0 {
            // Explicit fixed rotations: a runtime-length shift loop here is
            // recognized by LLVM's loop-idiom pass and lowered to a libc
            // memmove call — 8-24 bytes through musl's backward `rep movsb`
            // path, which fleet profiling measured as the hottest
            // memmove caller in RAR extraction on musl builds.
            match cache_idx {
                1 => {
                    self.dist_cache[1] = self.dist_cache[0];
                }
                2 => {
                    self.dist_cache[2] = self.dist_cache[1];
                    self.dist_cache[1] = self.dist_cache[0];
                }
                _ => {
                    self.dist_cache[3] = self.dist_cache[2];
                    self.dist_cache[2] = self.dist_cache[1];
                    self.dist_cache[1] = self.dist_cache[0];
                }
            }
            self.dist_cache[0] = distance;
        }

        Ok(distance)
    }

    fn consume_staged_prefix(
        staged: &mut StagedInput,
        staged_base: &mut u64,
        count: usize,
    ) -> RarResult<()> {
        staged
            .consume_prefix(count)
            .map_err(|_| RarError::CorruptArchive {
                detail: "RAR5 staged input prefix consumption exceeded logical input".into(),
            })?;
        *staged_base += count as u64;
        if staged.logical_len() == 0 {
            staged.compact();
        }
        Ok(())
    }

    fn advance_staged_prefix(
        staged: &mut StagedInput,
        staged_base: &mut u64,
        bit_offset: &mut usize,
    ) -> RarResult<()> {
        let consumed_bytes = *bit_offset / 8;
        Self::consume_staged_prefix(staged, staged_base, consumed_bytes)?;
        *bit_offset %= 8;
        if staged.logical_len() == 0 {
            staged.compact();
            *bit_offset = 0;
        }
        Ok(())
    }

    fn compact_staged_buffer(staged: &mut StagedInput) {
        staged.compact();
    }

    /// Fill the staging buffer, not just the first short read.
    ///
    /// Readers layered over volumes, decryption, or pipes routinely hand back
    /// far less than the requested span. Dispatching a decode round on such a
    /// dribble costs a full scan/plan cycle for a fraction of a batch, so keep
    /// reading until the staging space is full or the source reports EOF.
    /// Returns the total bytes staged; a zero return still means EOF.
    fn refill_staged_input<Rd: Read>(input: &mut Rd, staged: &mut StagedInput) -> RarResult<usize> {
        let mut staged_bytes = 0usize;
        loop {
            let space = staged.read_space();
            if space.is_empty() {
                break;
            }
            let read = input.read(space).map_err(RarError::Io)?;
            if read == 0 {
                break;
            }
            staged
                .commit_read(read)
                .map_err(|_| RarError::CorruptArchive {
                    detail: "RAR5 staged input committed beyond read space".into(),
                })?;
            staged_bytes += read;
        }
        Ok(staged_bytes)
    }

    fn flush_unfiltered_stream_output<W: Write + ?Sized>(
        &mut self,
        writer: &mut W,
    ) -> RarResult<()> {
        let total_written = self.window.total_written();
        self.write_raw_span(total_written, writer)?;
        self.recompute_flush_border();
        Ok(())
    }

    /// `UnpWriteData` over the window span `[total_flushed, advance_to)`
    /// (unpack50.cpp:538-548, the routine v5 and v29 share).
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

    /// How far past the file start this member may decode.
    ///
    /// `Unpack5` has no size-driven decode bound (unpack50.cpp:20-60); its only
    /// size stop is `WrittenFileSize > DestUnpSize` after a write. Everything it
    /// decodes past the declared size is dropped by `UnpWriteData` — unless a
    /// filter covers it, because the filtered write has no clamp
    /// (unpack50.cpp:355-358). rarpar keeps the declared size as the bound, so a
    /// corrupt stream is never decoded for output nobody will see, and widens it
    /// to the reach of the blocks already queued: a block is written whole or
    /// not at all, so cutting the decode inside one would drop it. The reach is
    /// capped one dictionary past the declared size, the furthest the oracle can
    /// still apply a block before the ring overwrites the block's own bytes.
    fn decode_limit(&self) -> u64 {
        let base = self.current_file_base_total;
        let declared = self.current_file_unpacked_size;
        let mut limit = declared;
        for filter in &self.pending_filters {
            let end = filter
                .block_start
                .saturating_add(filter.block_length as u64);
            limit = limit.max(end.saturating_sub(base));
        }
        limit.min(declared.saturating_add(self.window.dict_size() as u64))
    }

    fn flush_stream_output<W: Write + ?Sized>(&mut self, writer: &mut W) -> RarResult<()> {
        if self.pending_filters.is_empty() {
            self.flush_unfiltered_stream_output(writer)?;
        } else {
            self.flush_filters_and_write(writer)?;
            if self.window.unflushed_bytes() as usize > self.window.dict_size() {
                return Err(RarError::CorruptArchive {
                    detail: "RAR5 pending filters exceeded dictionary window before flush".into(),
                });
            }
        }

        Ok(())
    }

    fn try_read_block_header_buffered(&mut self, reader: &mut BitReader<'_>) -> RarResult<bool> {
        let reader_checkpoint = reader.clone();
        let code_lengths_checkpoint = self.code_lengths.clone();
        let nc_table_checkpoint = self.nc_table.clone();
        let dc_table_checkpoint = self.dc_table.clone();
        let ldc_table_checkpoint = self.ldc_table.clone();
        let rc_table_checkpoint = self.rc_table.clone();
        let block_bits_remaining_checkpoint = self.block_bits_remaining;
        let is_last_block_checkpoint = self.is_last_block;
        let parallel_mode_exhausted_checkpoint = self.parallel_mode_exhausted;

        match self.read_block_header_bitreader(reader) {
            Ok(()) => Ok(true),
            Err(error) if parallel::is_truncated_input_error(&error) => {
                *reader = reader_checkpoint;
                self.code_lengths = code_lengths_checkpoint;
                self.nc_table = nc_table_checkpoint;
                self.dc_table = dc_table_checkpoint;
                self.ldc_table = ldc_table_checkpoint;
                self.rc_table = rc_table_checkpoint;
                self.block_bits_remaining = block_bits_remaining_checkpoint;
                self.is_last_block = is_last_block_checkpoint;
                self.parallel_mode_exhausted = parallel_mode_exhausted_checkpoint;
                Ok(false)
            }
            Err(error) => Err(error),
        }
    }

    fn read_block_header_bitreader(&mut self, reader: &mut BitReader<'_>) -> RarResult<()> {
        reader.align_byte();

        let flags = reader.read_bits(8)? as u8;
        let checksum = reader.read_bits(8)? as u8;

        let extra_bits = (flags & 0x07) as i64 + 1;
        let num_size_bytes = ((flags >> 3) & 0x03) + 1;
        if num_size_bytes > 3 {
            return Err(RarError::CorruptArchive {
                detail: "RAR5 block header: invalid size byte count".into(),
            });
        }

        self.is_last_block = (flags & 0x40) != 0;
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

        self.block_bits_remaining = if block_bytes == 0 {
            0
        } else {
            extra_bits + (block_bytes - 1) * 8
        };
        if self.block_bits_remaining > STREAMING_LARGE_BLOCK_BYTES * 8 {
            self.parallel_mode_exhausted = true;
        }

        if !table_present && self.nc_table.is_none() {
            return Err(RarError::CorruptArchive {
                detail: "RAR5 first block is missing Huffman tables".into(),
            });
        }

        if table_present {
            let pos_before = reader.position();
            let (nc, dc, ldc, rc) =
                huffman::read_tables_bitreader(reader, &mut self.code_lengths, self.extra_dist)?;
            let bits_used = (reader.position() - pos_before) as i64;
            self.block_bits_remaining -= bits_used;
            self.nc_table = Some(Arc::new(nc));
            self.dc_table = Some(Arc::new(dc));
            self.ldc_table = Some(Arc::new(ldc));
            self.rc_table = Some(Arc::new(rc));
        }

        Ok(())
    }

    /// Read a RAR5 block header.
    ///
    /// The block header is byte-aligned:
    /// - flags (1 byte): `bit_size[0:2]`, `byte_count[3:4]`, `is_last[6]`,
    ///   `table_present[7]`
    /// - checksum (1 byte): must equal 0x5A ^ flags ^ size_byte_0 ^ ...
    /// - size bytes (1-3 bytes, LE): block byte count
    ///
    /// For a nonempty block, the bit count is
    /// `(block_bytes - 1) * 8 + ((flags & 7) + 1)`. The byte count includes
    /// the final partial byte; the low three flag bits plus one give its valid
    /// bits. A zero-byte block has zero bits.
    fn read_block_header<R: BitRead>(&mut self, reader: &mut R) -> RarResult<()> {
        // Block header is byte-aligned.
        reader.align_byte()?;

        let flags = reader.read_bits(8)? as u8;
        let checksum = reader.read_bits(8)? as u8;

        let extra_bits = (flags & 0x07) as i64 + 1; // valid bits in last byte (1-8)
        let num_size_bytes = ((flags >> 3) & 0x03) + 1;
        if num_size_bytes > 3 {
            return Err(RarError::CorruptArchive {
                detail: "RAR5 block header: invalid size byte count".into(),
            });
        }

        self.is_last_block = (flags & 0x40) != 0;
        let table_present = (flags & 0x80) != 0;

        // Read block size bytes (little-endian) and validate checksum.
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

        // Block size in bits = (block_bytes - 1) * 8 + extra_bits.
        // The block_bytes value includes the last partial byte; extra_bits gives
        // how many bits are valid in that last byte (1-8).
        self.block_bits_remaining = if block_bytes == 0 {
            0
        } else {
            extra_bits + (block_bytes - 1) * 8
        };

        if !table_present && self.nc_table.is_none() {
            return Err(RarError::CorruptArchive {
                detail: "RAR5 first block is missing Huffman tables".into(),
            });
        }

        if table_present {
            let pos_before = reader.position();
            let (nc, dc, ldc, rc) =
                huffman::read_tables(reader, &mut self.code_lengths, self.extra_dist)?;
            let bits_used = (reader.position() - pos_before) as i64;
            self.block_bits_remaining -= bits_used;
            self.nc_table = Some(Arc::new(nc));
            self.dc_table = Some(Arc::new(dc));
            self.ldc_table = Some(Arc::new(ldc));
            self.rc_table = Some(Arc::new(rc));
        }

        Ok(())
    }

    /// Apply distance-based length adjustment per RAR5 spec.
    ///
    /// Longer distances get +1 to the match length at each threshold:
    /// - distance > 256 (0x100): +1
    /// - distance > 8192 (0x2000): +1
    /// - distance > 262144 (0x40000): +1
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

    /// Decode symbols from one LZ block.
    ///
    /// Returns the updated output_size.
    ///
    /// Hot loop optimized for the RAR5 unpacking layout:
    /// - Precompute block end position — compare against it instead of
    ///   decrementing block_bits_remaining per symbol
    /// - No range checks — ordered `if/else if` with simple comparisons
    ///   matching the format's frequency order (literal first, match >= 262 second)
    /// - `has_bits()` instead of `bits_remaining() < 1`
    fn decode_block<R: BitRead, W: Write + ?Sized>(
        &mut self,
        reader: &mut R,
        mut decode_limit: u64,
        output_size: &mut u64,
        writer: &mut W,
    ) -> RarResult<()> {
        // Precompute the bitstream position at which this block ends.
        // This replaces per-symbol block_bits_remaining decrement with a
        // single comparison per iteration.
        let block_end_pos = reader.position() as i64 + self.block_bits_remaining;

        // Hoist the per-block tables out of the symbol loop. Cloning the Arcs
        // (a refcount bump per block) keeps `self` free for mutable window and
        // filter calls without an Option check per symbol.
        let nc_table = Arc::clone(
            self.nc_table
                .as_ref()
                .ok_or_else(|| missing_table_error("literal/length"))?,
        );
        let dc_table = Arc::clone(
            self.dc_table
                .as_ref()
                .ok_or_else(|| missing_table_error("distance"))?,
        );
        let ldc_table = Arc::clone(
            self.ldc_table
                .as_ref()
                .ok_or_else(|| missing_table_error("low-distance"))?,
        );
        let rc_table = Arc::clone(
            self.rc_table
                .as_ref()
                .ok_or_else(|| missing_table_error("repeat-length"))?,
        );

        while *output_size < decode_limit && (reader.position() as i64) < block_end_pos {
            if !reader.has_bits() {
                break;
            }

            // One comparison per symbol against the precomputed border, as in
            // RAR's Unpack5 loop. The flush routines re-derive the border.
            if self.window.total_written() >= self.flush_at {
                self.flush_stream_output(writer)?;
            }

            let sym = nc_table.decode(reader)? as u32;

            if sym < 256 {
                // Literal byte (most common case — first).
                self.window.put_byte(sym as u8);
                *output_size += 1;
            } else if sym >= 262 {
                // Inline length-distance pair (second most common).
                let length_idx = (sym - 262) as usize;
                let mut length = Self::slot_to_length(reader, length_idx)?;
                let distance = self.decode_distance(reader, &dc_table, &ldc_table)?;
                length = Self::adjust_length_for_distance(length, distance);

                self.insert_old_dist(distance);

                self.last_length = length;
                self.window.copy(distance, length)?;
                *output_size += length as u64;
            } else if sym == 256 {
                // Filter marker: queue only — RAR writes at the border, at
                // filter-queue overflow, and at member end, never on registration.
                self.handle_filter(reader, *output_size, writer)?;
                // The block just queued may reach past the declared size, and a
                // block is written whole or not at all, so the bound has to
                // cover it. Refreshed here rather than per symbol: only this arm
                // can move it.
                decode_limit = self.decode_limit();
            } else if sym == 257 {
                // Repeat previous match.
                if self.last_length != 0 {
                    let distance = self.dist_cache[0];
                    let length = self.last_length;
                    self.window.copy(distance, length)?;
                    *output_size += length as u64;
                }
            } else {
                // sym 258..=261: repeat distance from cache.
                let cache_idx = (sym - 258) as usize;
                let distance = self.promote_old_dist(cache_idx)?;

                let length = self.decode_rc_length(reader, &rc_table)?;

                self.last_length = length;
                self.window.copy(distance, length)?;
                *output_size += length as u64;
            }
        }

        // Update block_bits_remaining from final position.
        self.block_bits_remaining = block_end_pos - reader.position() as i64;

        Ok(())
    }

    /// Convert a length slot (0-43) to a match length.
    ///
    /// Uses the RAR SlotToLength formula:
    /// - Slots 0-7: length = 2 + slot, no extra bits
    /// - Slots 8+:  extra_bits = slot/4 - 1
    ///   length = 2 + (4 | (slot & 3)) << extra_bits + read_bits(extra_bits)
    fn slot_to_length<R: BitRead>(reader: &mut R, slot: usize) -> RarResult<usize> {
        // Both producers are bounded by their table size: sym-262 over the
        // 306-symbol NC table yields at most 43, and the RC table is built from
        // exactly NUM_LENGTH_SLOTS lengths. `HuffmanTable::decode` never returns
        // a symbol at or past `num_symbols`.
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

    /// Decode a length from the RC/LenDecoder table (used for symbols 256 and 258-261).
    fn decode_rc_length<R: BitRead>(&self, reader: &mut R, rc: &HuffmanTable) -> RarResult<usize> {
        let slot = rc.decode(reader)? as usize;
        Self::slot_to_length(reader, slot)
    }

    /// Decode a distance value from the DC and LDC (AlignDecoder) tables.
    ///
    /// RAR5 distance decoding:
    /// - dist_code < 4: distance = dist_code + 1
    /// - dist_code >= 4: base + extra bits, where extra bits may be split
    ///   between the bitstream (high) and AlignDecoder/LDC (low 4 bits)
    fn decode_distance<R: BitRead>(
        &self,
        reader: &mut R,
        dc: &HuffmanTable,
        ldc: &HuffmanTable,
    ) -> RarResult<usize> {
        let dist_code = dc.decode(reader)? as usize;
        // The DC table is built from exactly 64 (RAR5) or 80 (RAR7) code
        // lengths and `HuffmanTable::decode` cannot return a symbol at or past
        // `num_symbols`, so the slot is always within range.
        debug_assert!(
            dist_code <= if self.extra_dist { 79 } else { 63 },
            "distance code out of range: {dist_code}"
        );

        if dist_code < 4 {
            return Ok(dist_code + 1);
        }

        let num_bits = (dist_code >> 1) - 1;
        let distance = if num_bits >= 4 {
            // Split: high bits from bitstream, low 4 bits from AlignDecoder (LDC).
            let high = if num_bits > 4 {
                reader.read_bits64((num_bits - 4) as u8)? << 4
            } else {
                0
            };
            let low = ldc.decode(reader)? as u64;
            Self::distance_from_slot_parts(dist_code, num_bits, high, low)?
        } else {
            // All extra bits from bitstream.
            let extra = reader.read_bits64(num_bits as u8)?;
            Self::distance_from_slot_parts(dist_code, num_bits, extra, 0)?
        };

        Ok(distance)
    }

    fn distance_from_slot_parts(
        dist_code: usize,
        num_bits: usize,
        high_or_extra: u64,
        low: u64,
    ) -> RarResult<usize> {
        // Weaver is 64-bit only, so it accepts distances that would overflow
        // a 32-bit size_t sentinel. The widest slot (RAR7 code 79) gives
        // num_bits 38, so the terms are bounded by 3 << 38, (2^34 - 1) << 4,
        // 15 and 1 — u64 cannot overflow and no checked arithmetic is needed.
        debug_assert!(num_bits <= 38);
        let base = (2u64 | (dist_code as u64 & 1)) << num_bits;
        let distance = base + high_or_extra + low + 1;
        // 32-bit targets (wasm32) still need the narrowing check.
        usize::try_from(distance).map_err(|_| distance_out_of_range_error(distance))
    }

    /// Queue a pending filter, draining the queue first when it is full.
    ///
    /// Mirrors RAR's `AddFilter`: an overflowing queue triggers one write (which
    /// applies and retires every completed filter) and is only discarded when
    /// that write could not make room.
    pub(super) fn register_pending_filter<W: Write + ?Sized>(
        &mut self,
        filter: PendingFilter,
        writer: &mut W,
    ) -> RarResult<()> {
        if self.pending_filters.len() >= MAX_PENDING_FILTERS {
            self.flush_filters_and_write(writer)?;
            if self.pending_filters.len() >= MAX_PENDING_FILTERS {
                self.pending_filters.clear();
            }
        }
        filter::push_pending_filter(&mut self.pending_filters, filter);
        Ok(())
    }

    /// Handle a filter marker (symbol 256).
    ///
    /// Reads the full filter descriptor from the bitstream and pushes a
    /// [`PendingFilter`] for later application to the output.
    fn handle_filter<R: BitRead, W: Write + ?Sized>(
        &mut self,
        reader: &mut R,
        output_size: u64,
        writer: &mut W,
    ) -> RarResult<()> {
        let block_start_delta = Self::read_filter_data(reader)? as u64;
        let block_start = self.current_file_base_total + output_size + block_start_delta;
        let mut block_length = Self::read_filter_data(reader)? as usize;
        let filter_code = reader.read_bits(3)? as u8;
        let filter_type = FilterType::from_code(filter_code);

        if block_length > MAX_FILTER_BLOCK_SIZE {
            block_length = 0;
        }

        let channels = if filter_type == FilterType::Delta {
            (reader.read_bits(5)? + 1) as u8
        } else {
            0
        };

        self.register_pending_filter(
            PendingFilter {
                filter_type,
                block_start,
                block_length,
                channels,
            },
            writer,
        )?;

        Ok(())
    }

    fn read_filter_data<R: BitRead>(reader: &mut R) -> RarResult<u32> {
        let byte_count = reader.read_bits(2)? as usize + 1;
        let mut data = 0u32;
        for index in 0..byte_count {
            data |= reader.read_bits(8)? << (index * 8);
        }
        Ok(data)
    }

    pub fn decompress_reader_to_writer<Rd: std::io::Read, W: Write>(
        &mut self,
        mut input: Rd,
        unpacked_size: u64,
        writer: &mut W,
    ) -> RarResult<u64> {
        if unpacked_size == 0 {
            return Ok(0);
        }

        // Serial decoding stages its input too: its block reader is faster than
        // the streaming one (about 15% in the browser), which Wasm builds leave out.
        if !cfg!(target_family = "wasm")
            && !parallel::parallel_enabled()
            && !crate::decompress::policy::serial()
        {
            return self.decompress_reader_to_writer_single_thread(input, unpacked_size, writer, 0);
        }

        let mut staged = self.take_staged_input();
        let result =
            self.decompress_reader_to_writer_staged(&mut input, unpacked_size, writer, &mut staged);
        self.recycle_staged_input(staged);
        result
    }

    /// Staged block-parallel decode over a caller-owned input buffer.
    ///
    /// Split out so the staging allocation lives in the decoder and survives
    /// both the happy path and any error return.
    fn decompress_reader_to_writer_staged<Rd: std::io::Read, W: Write>(
        &mut self,
        input: &mut Rd,
        unpacked_size: u64,
        writer: &mut W,
        staged: &mut StagedInput,
    ) -> RarResult<u64> {
        self.begin_file_decode(unpacked_size);
        let mut output_size = 0u64;
        let mut reached_eof = false;
        let mut staged_bit_offset = 0usize;
        let mut staged_base = 0u64;

        while output_size < self.decode_limit() {
            if staged.read_space_len() == 0 {
                Self::compact_staged_buffer(staged);
            }

            if !reached_eof && staged.read_space_len() > 0 {
                if Self::refill_staged_input(input, staged)? == 0 {
                    reached_eof = true;
                }
            }

            // A finished block can end mid-byte; the remaining bits of that
            // byte belong to the finished block, and the next header starts at
            // the following byte boundary. Align here so the buffered header
            // parse below sees the true header start (and so this loop cannot
            // spin on a zero-length residual decode). The offset can span
            // multiple bytes when a header/table parse left no block data.
            if self.block_bits_remaining <= 0 && staged_bit_offset > 0 {
                let consumed_bytes = staged_bit_offset.div_ceil(8);
                Self::consume_staged_prefix(staged, &mut staged_base, consumed_bytes)?;
                staged_bit_offset = 0;
            }

            let staged_slice = staged.logical_input();
            if staged_slice.is_empty() {
                if reached_eof {
                    break;
                }
                continue;
            }

            let have_incomplete_block = self.block_bits_remaining > 0 || staged_bit_offset > 0;
            if have_incomplete_block {
                // Clamp the decode budget a symbol-width short of the staging
                // edge: 16-bit peeks fabricate zero bits past the slice end,
                // which can silently desync the stream when the real bits
                // arrive with the next refill.
                let avail_bits = (staged_slice.len() * 8).saturating_sub(staged_bit_offset) as i64;
                let usable_bits = if reached_eof {
                    avail_bits
                } else {
                    avail_bits - STREAMING_SYMBOL_MARGIN_BITS
                };
                if usable_bits <= 0 {
                    if reached_eof {
                        break;
                    }
                    continue;
                }

                let full_remaining = self.block_bits_remaining;
                self.block_bits_remaining = full_remaining.min(usable_bits);

                let mut reader = BitReader::new(staged.padded_input());
                if staged_bit_offset > 0 {
                    reader.skip_bits(staged_bit_offset as u32)?;
                }

                let decode_result =
                    self.decode_block(&mut reader, self.decode_limit(), &mut output_size, writer);
                let consumed_bits = (reader.position() - staged_bit_offset) as i64;
                self.block_bits_remaining = full_remaining - consumed_bits;

                match decode_result {
                    Ok(()) => {
                        self.flush_stream_output(writer)?;
                        staged_bit_offset = reader.position();
                        Self::advance_staged_prefix(
                            staged,
                            &mut staged_base,
                            &mut staged_bit_offset,
                        )?;
                        continue;
                    }
                    Err(error) if parallel::is_truncated_input_error(&error) && !reached_eof => {
                        staged_bit_offset = reader.position();
                        Self::advance_staged_prefix(
                            staged,
                            &mut staged_base,
                            &mut staged_bit_offset,
                        )?;
                        continue;
                    }
                    Err(error) => return Err(error),
                }
            }

            // Only accept block headers that start clear of the unreliable
            // staging tail (header plus tables always fit in the margin).
            let header_limit = if reached_eof {
                staged_slice.len()
            } else {
                staged_slice.len().saturating_sub(STREAMING_HEADER_MARGIN)
            };
            let consumed = self.process_buffered_blocks(
                staged.padded_input(),
                staged.logical_len(),
                header_limit,
                unpacked_size,
                &mut output_size,
                writer,
            )?;
            if consumed > 0 {
                Self::consume_staged_prefix(staged, &mut staged_base, consumed)?;
                staged_bit_offset = 0;
                continue;
            }

            if !reached_eof && staged_slice.len() < STREAMING_PARALLEL_MIN_PROCESS_SIZE {
                continue;
            }

            // The next block is incomplete in the stage. Defer it whenever one
            // more compaction plus refill can complete it, so the fast
            // scan/batch path decodes it over the padded buffer next round
            // instead of the checked mid-block reader. Only a block that can
            // never be staged whole — the source is exhausted, or the stage is
            // already full — falls through to the streaming path below.
            // Deferring always makes progress: the loop head refills, and a
            // refill either stages bytes (bounded by the capacity that this
            // guard tests) or reports EOF.
            if !reached_eof && staged.read_space_len() > 0 {
                continue;
            }

            let mut reader = BitReader::new(staged_slice);
            if !self.try_read_block_header_buffered(&mut reader)? {
                if reached_eof {
                    break;
                }
                // The deferral above means only a full stage gets here, so
                // waiting would re-read the same bytes forever. A header plus
                // its tables always fit well inside the staging capacity.
                return Err(RarError::CorruptArchive {
                    detail: "RAR5 block header did not fit a full input stage".into(),
                });
            }

            staged_bit_offset = reader.position();
        }

        self.flush_filters_and_write(writer)?;
        Ok(self.current_file_emitted)
    }

    fn decompress_reader_to_writer_single_thread<Rd: std::io::Read, W: Write>(
        &mut self,
        input: Rd,
        unpacked_size: u64,
        writer: &mut W,
        mut output_size: u64,
    ) -> RarResult<u64> {
        self.begin_file_decode(unpacked_size);
        let mut reader = StreamingBitReader::new(input);

        while output_size < self.decode_limit() {
            if self.block_bits_remaining <= 0 {
                if reader.bits_remaining() < 16 {
                    break;
                }
                self.read_block_header(&mut reader)?;
            }

            // Writes happen at the write border inside `decode_block`.
            self.decode_block(&mut reader, self.decode_limit(), &mut output_size, writer)?;

            // The input ended inside a block: decoding on would never finish.
            if self.block_bits_remaining > 0 && !reader.has_bits() {
                break;
            }
        }

        self.flush_filters_and_write(writer)?;
        Ok(self.current_file_emitted)
    }

    /// Flush pending filters and remaining window data to a writer.
    ///
    /// The queue is kept sorted by `block_start` on insert, so this walks it
    /// from the front, retires each filter whose block is fully decoded, and
    /// stops at the first one that is not. Nothing is allocated when the head
    /// filter cannot complete yet, and only the retired prefix is removed.
    fn flush_filters_and_write<W: Write + ?Sized>(&mut self, writer: &mut W) -> RarResult<()> {
        if self.pending_filters.is_empty() {
            return self.flush_unfiltered_stream_output(writer);
        }

        let total = self.window.total_written();
        let mut written_up_to = self.window.total_flushed();
        let mut retired = 0usize;

        while retired < self.pending_filters.len() {
            let filter = &self.pending_filters[retired];
            let filter_type = filter.filter_type;
            let block_start = filter.block_start;
            let block_length = filter.block_length;
            let channels = filter.channels;

            if block_start < written_up_to {
                // Its bytes are already written, so RAR would never apply this
                // filter either. Drop it instead of failing the whole member.
                retired += 1;
                continue;
            }

            // Bytes before the filter belong to the unfiltered stream. This is
            // a no-op — and the cheap early-out — when the head filter starts
            // at the flushed border and cannot complete yet.
            let prefix_end = block_start.min(total);
            if prefix_end > written_up_to {
                self.write_raw_span(prefix_end, writer)?;
                written_up_to = prefix_end;
            }

            let block_end = block_start.saturating_add(block_length as u64);
            if block_end > total {
                // The head block is still open; every later filter starts at or
                // after it, so none of them can be applied yet either.
                break;
            }

            let file_block_start = self.current_file_written_size;
            let mut buf = self.window.try_copy_output(block_start, block_length)?;
            match filter_type {
                FilterType::Delta => filter::apply_delta(&mut buf, channels),
                FilterType::E8 => filter::apply_e8(&mut buf, file_block_start),
                FilterType::E8E9 => filter::apply_e8e9(&mut buf, file_block_start),
                FilterType::Arm => filter::apply_arm(&mut buf, file_block_start),
                FilterType::Unsupported(_) => {}
            }
            if filter_type.emits_output() {
                // No clamp: the oracle hands the whole block to `UnpWrite` and
                // adds all of it to `WrittenFileSize` (unpack50.cpp:355-360),
                // so a filtered block is emitted in full even when it carries
                // the member past its declared size.
                writer.write_all(&buf).map_err(RarError::Io)?;
                self.current_file_emitted = self
                    .current_file_emitted
                    .saturating_add(block_length as u64);
            }
            self.current_file_written_size += block_length as u64;
            written_up_to = block_end;
            self.window.mark_flushed(written_up_to);
            retired += 1;
        }

        if retired == self.pending_filters.len() {
            self.pending_filters.clear();
            if written_up_to < total {
                self.write_raw_span(total, writer)?;
                written_up_to = total;
            }
        } else if retired > 0 {
            self.pending_filters.drain(..retired);
        }

        self.window.mark_flushed(written_up_to);
        self.recompute_flush_border();

        Ok(())
    }

    /// Prepare for the next member in a solid archive.
    ///
    /// In solid mode, the sliding window (dictionary) carries over between
    /// files, enabling cross-file back-references. The distance cache and
    /// Huffman tables also persist.
    pub fn prepare_solid_continuation(&mut self) {
        self.block_bits_remaining = 0;
        self.is_last_block = false;
        self.pending_filters.clear();
        self.current_file_base_total = self.window.total_written();
        self.current_file_written_size = 0;
        self.parallel_mode_exhausted = false;
        self.recompute_flush_border();
    }

    /// Align decoder state with the next solid member's compression parameters.
    ///
    /// RAR stores `ExtraDist` per file, so one solid stream may mix RAR5
    /// (version 0) and RAR7 (version 1) members; Huffman tables persist across
    /// the switch. The window cannot grow mid-solid-stream, so a member
    /// declaring a dictionary larger than the existing window is rejected.
    pub fn ensure_solid_member_compat(&mut self, dict_size: usize, version: u8) -> RarResult<()> {
        if dict_size > self.window.dict_size() {
            return Err(RarError::CorruptArchive {
                detail: format!(
                    "solid member declares {dict_size} byte dictionary but the solid stream window is {} bytes",
                    self.window.dict_size()
                ),
            });
        }
        let extra_dist = Self::extra_dist_for_version(version)?;
        if extra_dist != self.extra_dist {
            self.extra_dist = extra_dist;
            self.code_lengths.clear();
            self.code_lengths
                .resize(huffman::total_symbols(extra_dist), 0);
        }
        Ok(())
    }

    /// Reuse this decoder for the next **non-solid** member.
    ///
    /// RAR runs one `Unpack` object per command: `Init` re-points the window at
    /// the new file's dictionary size and keeps the existing allocation
    /// whenever it fits (unpack.cpp:107-157) without ever memsetting it, and
    /// `UnpInitData(false)` clears the per-file state. This is the same
    /// contract, so an archive pays for its window and input staging once
    /// instead of once per member.
    ///
    /// Unlike [`Self::ensure_solid_member_compat`], a larger dictionary is
    /// accepted: a non-solid member starts from an empty history, so the
    /// reallocation inside [`Window::ensure_capacity`] discards nothing the
    /// member could have referenced.
    pub fn prepare_reuse(&mut self, dict_size: usize, version: u8) -> RarResult<()> {
        // Validate before touching any state so a rejected member leaves the
        // decoder exactly as it was.
        let extra_dist = Self::extra_dist_for_version(version)?;

        // No memset: `reset_for_reuse` documents why the window's own
        // first-window guard makes leftover bytes unreachable.
        self.window.reset_for_reuse(dict_size)?;

        if extra_dist == self.extra_dist {
            self.code_lengths.fill(0);
        } else {
            self.extra_dist = extra_dist;
            self.code_lengths.clear();
            self.code_lengths
                .resize(huffman::total_symbols(extra_dist), 0);
        }

        self.dist_cache = [usize::MAX; DIST_CACHE_SIZE];
        self.last_length = 0;
        self.nc_table = None;
        self.dc_table = None;
        self.ldc_table = None;
        self.rc_table = None;
        self.block_bits_remaining = 0;
        self.is_last_block = false;
        self.pending_filters.clear();
        self.current_file_base_total = 0;
        self.current_file_written_size = 0;
        self.parallel_mode_exhausted = false;
        self.recompute_flush_border();
        Ok(())
    }

    /// Borrow the recycled input stage, or allocate it on first streaming use.
    fn take_staged_input(&mut self) -> StagedInput {
        match self.staged_input.take() {
            Some(mut staged) => {
                staged.reset();
                staged
            }
            None => StagedInput::new(),
        }
    }

    fn recycle_staged_input(&mut self, staged: StagedInput) {
        self.staged_input = Some(staged);
    }
}

/// Error construction kept out of the per-block table hoist.
#[cold]
#[inline(never)]
fn missing_table_error(what: &str) -> RarError {
    RarError::CorruptArchive {
        detail: format!("RAR5 LZ block is missing {what} table"),
    }
}

/// Error construction kept out of the per-symbol distance path.
#[cold]
#[inline(never)]
pub(super) fn distance_out_of_range_error(distance: u64) -> RarError {
    RarError::CorruptArchive {
        detail: format!("RAR5 distance {distance} does not fit in usize"),
    }
}

pub(crate) fn effective_lz_window_size(dict_size: u64) -> u64 {
    dict_size.max(RAR_MIN_LZ_WINDOW_SIZE)
}
