//! RAR5 decompression: blocks of Huffman codes that copy literals and earlier output.
//!
//! Every block starts at a byte boundary, with a header that holds its size, and most carry
//! their own Huffman tables. [`tape`] turns blocks into operations, which needs nothing from
//! the output before them. This module applies the operations to the dictionary in order and
//! writes the output, through the filters that some of it needs.

pub mod bitstream;
pub(super) mod block_reader;
pub mod filter;
pub mod huffman;
pub(crate) mod ring;
pub(crate) mod split;
pub(super) mod staged_input;
mod tape;
pub mod window;

use std::io::{Read, Write};

use crate::error::{RarError, RarResult};
use crate::limits::RAR_MIN_LZ_WINDOW_SIZE;
use filter::{FilterType, PendingFilter};
use ring::Keeper;
use simd_core::{COPY_SLACK, copy_match};
use staged_input::StagedInput;
use tape::{Block, LOOKAHEAD_BYTES, Op, Scan, Tables, Tape, corrupt};
use window::Window;

/// Maximum number of length slots.
const NUM_LENGTH_SLOTS: usize = 44;

/// Number of entries in the last-distance cache.
const DIST_CACHE_SIZE: usize = 4;

/// Maximum number of pending filters to hold before treating the archive as invalid.
/// Defensive RAR filter queue bound.
const MAX_PENDING_FILTERS: usize = 8192;

/// Maximum number of bytes to accumulate before flushing decoded output.
/// The oracle uses 4 MiB; 256 KiB hands the bytes to the checksum and the
/// writer while they are still in the CPU cache (about 10% faster on a 32 MB
/// dictionary). Only the offsets of the writes change, not the bytes.
const UNPACK_MAX_WRITE: usize = 0x40000;
/// The same for writers that may keep the output, which is work for them each time.
const KEPT_MAX_WRITE: usize = 0x80000;
const MAX_INCREMENTAL_LZ_MATCH: u64 = 0x1004;

/// State for the LZ decompressor.
pub struct LzDecoder {
    /// Sliding window / ring buffer.
    window: Window,
    /// Most output to hold back from the writer.
    write_max: usize,
    /// Last-distance cache (4 entries for repeat matches).
    dist_cache: [usize; DIST_CACHE_SIZE],
    /// Length of the last match (for symbol 257 repeat).
    last_length: usize,
    /// The last block's Huffman tables, for blocks that have none.
    tables: Option<Box<Tables>>,
    /// RAR7 uses larger distance tables and longer high-distance reads.
    extra_dist: bool,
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
    /// Recycled between blocks.
    tape: Tape,
    #[cfg(not(target_family = "wasm"))]
    parts: Vec<threads::Part>,
    /// Recycled input staging buffer.
    ///
    /// Allocated on the first decode and reset per member, so a multi-member
    /// archive pays for the staging area once rather than once per file.
    staged_input: Option<StagedInput>,
}

/// How much of a tape was applied: operations, and the literals they took.
#[derive(Clone, Copy, Default)]
struct Applied {
    ops: usize,
    literals: usize,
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
    pub fn try_new(dict_size: usize, version: u8, keeper: Option<Keeper>) -> RarResult<Self> {
        let extra_dist = Self::extra_dist_for_version(version)?;
        let mut decoder = Self {
            write_max: if keeper.is_some() {
                KEPT_MAX_WRITE
            } else {
                UNPACK_MAX_WRITE
            },
            window: Window::try_new_kept(dict_size, keeper)?,
            dist_cache: [usize::MAX; DIST_CACHE_SIZE],
            last_length: 0,
            tables: None,
            extra_dist,
            pending_filters: Vec::new(),
            flush_at: 0,
            current_file_base_total: 0,
            current_file_written_size: 0,
            current_file_emitted: 0,
            // "No declared size yet": a decoder that has not begun a member
            // must not have its writes clamped to zero. `begin_file_decode`
            // installs the member's real `DestUnpSize`.
            current_file_unpacked_size: u64::MAX,
            tape: Tape::default(),
            #[cfg(not(target_family = "wasm"))]
            parts: Vec::new(),
            staged_input: None,
        };
        decoder.recompute_flush_border();
        Ok(decoder)
    }

    fn flush_threshold(&self) -> usize {
        self.window.dict_size().clamp(1, self.write_max)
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
        self.recompute_flush_border();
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

    /// Decompresses a member of `unpacked_size` bytes and returns the bytes written.
    ///
    /// Its first packed bytes may be at hand: `start` holds `length` of them, and more bytes
    /// of any kind. The whole blocks in there are decoded in place, and `rest` makes a reader
    /// of what follows the given number of bytes.
    pub fn decompress<Rd: Read, W: Write>(
        &mut self,
        (start, length): (&[u8], usize),
        rest: impl FnOnce(u64) -> RarResult<Rd>,
        unpacked_size: u64,
        writer: &mut W,
    ) -> RarResult<u64> {
        if unpacked_size == 0 {
            return Ok(0);
        }
        self.begin_file_decode(unpacked_size);
        let mut blocks = Blocks::new(start, length);
        if self.decode_blocks(&mut blocks, writer)? && !blocks.is_over {
            let mut staged = self.staged_input.take().unwrap_or_default();
            staged.reset();
            let result = self.decode_staged(&mut rest(blocks.at as u64)?, writer, &mut staged);
            self.staged_input = Some(staged);
            result?;
        }
        self.flush_filters_and_write(writer)?;
        Ok(self.current_file_emitted)
    }

    fn decode_staged<Rd: Read, W: Write + ?Sized>(
        &mut self,
        input: &mut Rd,
        writer: &mut W,
        staged: &mut StagedInput,
    ) -> RarResult<()> {
        loop {
            let ended = staged.refill(input).map_err(RarError::Io)?;
            let mut blocks = Blocks::new(staged.padded_input(), staged.len());
            if !self.decode_blocks(&mut blocks, writer)? || blocks.is_over {
                return Ok(());
            }
            let Blocks { at, wanted, .. } = blocks;
            if at > 0 {
                staged.consume(at);
            } else if ended {
                // What is missing shows in the checksum.
                return Ok(());
            } else {
                // One block may be longer than the buffer is.
                staged.grow(wanted);
            }
        }
    }

    /// Decodes whole blocks. Returns false once the member has its declared size.
    fn decode_blocks<W: Write + ?Sized>(
        &mut self,
        blocks: &mut Blocks<'_>,
        writer: &mut W,
    ) -> RarResult<bool> {
        #[cfg(not(target_family = "wasm"))]
        if !super::policy::serial() && pool_core::threads() > 1 {
            return self.decode_on_threads(blocks, writer);
        }
        while let Some(block) = blocks.scan()? {
            blocks.pass(&block);
            if !self.decode_block(blocks.input, &block, writer)? {
                return Ok(false);
            }
        }
        Ok(true)
    }

    /// Decodes a block of any size on this thread.
    fn decode_block<W: Write + ?Sized>(
        &mut self,
        input: &[u8],
        block: &Block,
        writer: &mut W,
    ) -> RarResult<bool> {
        let mut position = block.start;
        let mut tables = self.tables.take();
        if block.has_tables {
            tables.get_or_insert_with(Tables::new).read(
                input,
                &mut position,
                block.end,
                self.extra_dist,
            )?;
        }
        let tables = tables.ok_or_else(|| corrupt("RAR5 block has no Huffman tables"))?;
        let mut tape = std::mem::take(&mut self.tape);
        let mut goes_on = true;
        while goes_on && position < block.end {
            tape.clear();
            tape::decode(&tables, input, &mut position, block.end, &mut tape)?;
            tape.finish();
            goes_on = self.apply(tape.ops(), tape.literals(), writer)?;
        }
        self.tape = tape;
        self.tables = Some(tables);
        Ok(goes_on)
    }

    /// Applies the operations of a tape in order. Returns false once the member has its
    /// declared size, which may leave some of them.
    ///
    /// A tape may come from another worker, so it is checked as it is read: a damaged one
    /// fails instead of reading past its ends.
    fn apply<W: Write + ?Sized>(
        &mut self,
        ops: &[Op],
        literals: &[u8],
        writer: &mut W,
    ) -> RarResult<bool> {
        let applied = &mut Applied::default();
        let mut limit = self.decode_limit();
        let mut room = 0;
        while applied.ops < ops.len() {
            if self.window.total_written() >= room {
                room = self.window.wait_for_room();
            }
            if self.pending_filters.is_empty() {
                let end = self
                    .current_file_base_total
                    .saturating_add(limit)
                    .min(self.flush_at)
                    .min(room);
                self.apply_fast(ops, literals, applied, end);
                if applied.ops == ops.len() {
                    break;
                }
            }
            // The fast path left an operation. Its literals, then its action, each checked
            // against the limit and preceded by a flush once the border is reached.
            let [head, distance] = ops[applied.ops];
            let (lits, length) = ((head & 0xFFFF) as usize, (head >> 16) as usize);
            let mut run = literals
                .get(applied.literals..)
                .and_then(|rest| rest.get(..lits))
                .ok_or_else(corrupt_tape)?;
            while !run.is_empty() {
                let output = self.window.total_written() - self.current_file_base_total;
                if output >= limit {
                    return Ok(false);
                }
                if self.window.total_written() >= self.flush_at {
                    self.flush_stream_output(writer)?;
                }
                let written = self.window.total_written();
                // The flush border is a soft threshold that leaves room for a whole match. A
                // pending filter can keep it behind the write position: then one byte
                // advances and the flush is tried again, within what the window may hold.
                let retained = written - self.window.total_flushed();
                let free = (self.window.dict_size() as u64).saturating_sub(retained);
                let take = self
                    .flush_at
                    .saturating_sub(written)
                    .max(1)
                    .min(free)
                    .min(limit - output);
                if take == 0 {
                    return Err(corrupt("RAR5 literals do not fit the dictionary window"));
                }
                let (now, rest) = run.split_at(run.len().min(take as usize));
                self.window.put_bytes(now);
                run = rest;
            }
            applied.literals += lits;
            applied.ops += 1;
            if distance == 0 && length == tape::LITERALS {
                continue;
            }
            if distance == 0 && length == tape::END {
                let &[[a, b], [c, d], [last_length, _]] =
                    ops[applied.ops..].first_chunk().ok_or_else(corrupt_tape)?;
                applied.ops += 3;
                self.dist_cache = [a, b, c, d].map(|distance| self.known_distance(distance));
                if last_length != tape::UNKNOWN_LENGTH {
                    self.last_length = last_length as usize;
                }
                continue;
            }
            let output = self.window.total_written() - self.current_file_base_total;
            if output >= limit {
                return Ok(false);
            }
            if self.window.total_written() >= self.flush_at {
                self.flush_stream_output(writer)?;
            }
            if distance != 0 {
                self.copy_match(self.known_distance(distance), length, writer)?;
            } else if length == tape::REPEAT {
                self.copy_match(self.dist_cache[0], self.last_length, writer)?;
            } else if length == tape::FILTER {
                let &[[kind, block_length], [block_start, _]] =
                    ops[applied.ops..].first_chunk().ok_or_else(corrupt_tape)?;
                applied.ops += 2;
                let filter = PendingFilter {
                    filter_type: FilterType::from_code(kind as u8),
                    block_start: self.window.total_written() + u64::from(block_start),
                    block_length: block_length as usize,
                    channels: (kind >> 8) as u8,
                };
                // Only a full queue forces a write.
                self.register_pending_filter(filter, writer)?;
                // The block may reach past the declared size, and it is written whole.
                limit = self.decode_limit();
            } else {
                return Err(corrupt_tape());
            }
        }
        Ok(true)
    }

    /// A tape names distances from before it by their place in the cache.
    fn known_distance(&self, distance: u32) -> usize {
        match distance.checked_sub(tape::UNKNOWN) {
            Some(index) => self.dist_cache[(index & 3) as usize],
            None => distance as usize,
        }
    }

    /// Applies operations while nothing can need [`Self::apply`]'s checks: they end before
    /// the total output `end` and the end of the ring, and their matches read bytes that do
    /// not wrap around it. Always stops between two operations.
    #[inline(never)]
    fn apply_fast(&mut self, ops: &[Op], literals: &[u8], applied: &mut Applied, end: u64) {
        let (base, start, ring, dict_size, wrapped) = self.window.fast_begin();
        let room = end.saturating_sub(self.window.total_written());
        let end = start + room.min((ring - start) as u64) as usize;
        let mut position = start;
        let mut literal = applied.literals;
        // Runs are copied 16 bytes at a time, which the padding of a tape leaves room for.
        let last_run = literals.len().saturating_sub(16);
        let mut rest = ops[applied.ops..].iter();
        while let Some(&[head, distance]) = rest.as_slice().first() {
            let (lits, length, distance) = (
                (head & 0xFFFF) as usize,
                (head >> 16) as usize,
                distance as usize,
            );
            let at = position + lits;
            let next = at + length;
            if next > end || literal + lits > last_run {
                break;
            }
            // Damaged data may reach back further than the dictionary does, which gives zeros.
            if distance <= at.min(dict_size) {
                if distance == 0 {
                    break;
                }
                // SAFETY: `next <= end <= ring`, and the allocation holds `COPY_SLACK` more
                // bytes. The run is inside `literals`, with 16 bytes behind it. The match
                // starts `distance <= at` bytes back.
                unsafe {
                    copy_run(literals.as_ptr().add(literal), base.add(position), lits);
                    copy_match(base.add(at), at, distance, length);
                }
            } else if wrapped && distance <= dict_size && at + ring - distance + length <= ring {
                // The last lap's bytes, at least `COPY_SLACK` ahead of the write position.
                // SAFETY: as above, and the source ends inside the ring.
                unsafe {
                    copy_run(literals.as_ptr().add(literal), base.add(position), lits);
                    copy_ahead(base.add(at + ring - distance), base.add(at), length);
                }
            } else {
                break;
            }
            literal += lits;
            position = next;
            rest.next();
        }
        applied.ops = ops.len() - rest.len();
        applied.literals = literal;
        self.window.fast_commit(position, position - start);
    }

    /// Copies a match, in parts where the window holds no more before a flush: a filter that
    /// is not complete may keep the flush border behind.
    fn copy_match<W: Write + ?Sized>(
        &mut self,
        distance: usize,
        mut length: usize,
        writer: &mut W,
    ) -> RarResult<()> {
        while length != 0 {
            let retained = self.window.total_written() - self.window.total_flushed();
            let free = (self.window.dict_size() as u64).saturating_sub(retained) as usize;
            if free == 0 {
                return Err(corrupt("RAR5 match does not fit the dictionary window"));
            }
            let take = length.min(free);
            self.window.copy(distance, take)?;
            length -= take;
            if length != 0 {
                self.flush_stream_output(writer)?;
            }
        }
        Ok(())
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
        self.pending_filters.clear();
        self.current_file_base_total = self.window.total_written();
        self.current_file_written_size = 0;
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
        self.extra_dist = Self::extra_dist_for_version(version)?;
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
        self.extra_dist = extra_dist;
        self.dist_cache = [usize::MAX; DIST_CACHE_SIZE];
        self.last_length = 0;
        self.tables = None;
        self.pending_filters.clear();
        self.current_file_base_total = 0;
        self.current_file_written_size = 0;
        self.recompute_flush_border();
        Ok(())
    }
}

/// Finds the whole blocks at the start of some input.
struct Blocks<'a> {
    input: &'a [u8],
    /// Where the member's part of the input ends.
    length: usize,
    /// Where the next block starts.
    at: usize,
    /// How long the input has to be from there for that block.
    wanted: usize,
    /// The member ends with the last block.
    is_over: bool,
}

impl<'a> Blocks<'a> {
    fn new(input: &'a [u8], length: usize) -> Self {
        Self {
            input,
            length: length.min(input.len()),
            at: 0,
            wanted: 0,
            is_over: false,
        }
    }

    /// The next block, if all of it and the bytes that decoding may read behind it are there.
    fn scan(&mut self) -> RarResult<Option<Block>> {
        if self.is_over {
            return Ok(None);
        }
        match tape::scan_block(&self.input[..self.length], self.at)? {
            Scan::Block(block) if block.end.div_ceil(8) + LOOKAHEAD_BYTES <= self.input.len() => {
                Ok(Some(block))
            }
            Scan::Block(block) => {
                self.wanted = block.end.div_ceil(8) - self.at;
                Ok(None)
            }
            Scan::Incomplete(wanted) => {
                self.wanted = wanted;
                Ok(None)
            }
        }
    }

    fn pass(&mut self, block: &Block) {
        self.at = block.end.div_ceil(8);
        self.is_over = block.is_last;
    }
}

/// Blocks decoded by several threads while this one applies them.
#[cfg(not(target_family = "wasm"))]
mod threads {
    use super::tape::MAX_TAPE_BITS;
    use super::*;
    use std::collections::VecDeque;
    use std::sync::atomic::{AtomicBool, Ordering::Relaxed};
    use std::sync::{Arc, Mutex};

    /// Runs decoded ahead per thread: few enough for the tapes to stay in the CPU cache until
    /// they are applied.
    const RUNS_AHEAD: usize = 2;

    /// What decoding a run of blocks takes and gives. Recycled.
    #[derive(Default)]
    pub struct Part {
        tables: Option<Box<Tables>>,
        tape: Tape,
    }

    /// A few blocks, of which only the first may have tables.
    struct Run {
        blocks: Vec<Block>,
        /// Whether it decodes without the runs before it, into one tape.
        is_apart: bool,
        is_done: AtomicBool,
        decoded: Mutex<Option<RarResult<Part>>>,
    }

    impl Run {
        /// The next blocks, or none.
        fn next(blocks: &mut Blocks<'_>) -> RarResult<Self> {
            let mut run = Vec::new();
            let mut bits = 0;
            while bits <= MAX_TAPE_BITS
                && let Some(block) = blocks.scan()?
                && (run.is_empty() || !block.has_tables)
            {
                blocks.pass(&block);
                bits += block.end - block.start;
                run.push(block);
            }
            Ok(Self {
                is_apart: bits <= MAX_TAPE_BITS
                    && run.first().is_some_and(|block| block.has_tables),
                blocks: run,
                is_done: AtomicBool::new(false),
                decoded: Mutex::new(None),
            })
        }
    }

    impl LzDecoder {
        pub(super) fn decode_on_threads<W: Write + ?Sized>(
            &mut self,
            blocks: &mut Blocks<'_>,
            writer: &mut W,
        ) -> RarResult<bool> {
            let input = blocks.input;
            let extra_dist = self.extra_dist;
            let free = Mutex::new(std::mem::take(&mut self.parts));
            let is_over = AtomicBool::new(false);
            let result = pool_core::scope(|scope| {
                let mut runs = VecDeque::new();
                // Counts once everything before it is applied.
                let mut end = None;
                let mut apply = || {
                    loop {
                        while end.is_none() && runs.len() < RUNS_AHEAD * pool_core::threads() {
                            let run = match Run::next(blocks) {
                                Ok(run) if run.blocks.is_empty() => {
                                    end = Some(Ok(true));
                                    break;
                                }
                                Ok(run) => Arc::new(run),
                                Err(error) => {
                                    end = Some(Err(error));
                                    break;
                                }
                            };
                            runs.push_back(run.clone());
                            if !run.is_apart {
                                continue;
                            }
                            let (free, is_over) = (&free, &is_over);
                            scope.spawn(move |_| {
                                if !is_over.load(Relaxed) {
                                    let mut part = free.lock().unwrap().pop().unwrap_or_default();
                                    let Part { tables, tape } = &mut part;
                                    let decoded = split::decode_run(
                                        input,
                                        &run.blocks,
                                        extra_dist,
                                        tables,
                                        tape,
                                    );
                                    *run.decoded.lock().unwrap() = Some(decoded.map(|()| part));
                                }
                                run.is_done.store(true, Relaxed);
                            });
                        }
                        let Some(run) = runs.pop_front() else {
                            return end.take().expect("the blocks ended");
                        };
                        if !run.is_apart {
                            for block in &run.blocks {
                                if !self.decode_block(input, block, writer)? {
                                    return Ok(false);
                                }
                            }
                            continue;
                        }
                        scope.help_until(|| run.is_done.load(Relaxed));
                        let decoded = run.decoded.lock().unwrap().take();
                        let mut part = decoded.expect("a run is decoded")?;
                        std::mem::swap(&mut self.tables, &mut part.tables);
                        let goes_on = self.apply(part.tape.ops(), part.tape.literals(), writer)?;
                        free.lock().unwrap().push(part);
                        if !goes_on {
                            return Ok(false);
                        }
                    }
                };
                let result = apply();
                is_over.store(true, Relaxed);
                result
            });
            self.parts = free.into_inner().unwrap();
            result
        }
    }
}

/// Copies a literal run, mostly of a few bytes, 16 at a time.
///
/// # Safety
///
/// Both ranges must have room for 15 more bytes, and those behind `to` may change.
#[inline(always)]
unsafe fn copy_run(from: *const u8, to: *mut u8, length: usize) {
    // SAFETY: the caller's.
    unsafe {
        to.cast::<[u8; 16]>()
            .write_unaligned(from.cast::<[u8; 16]>().read_unaligned());
        if length > 16 {
            from.copy_to_nonoverlapping(to, length);
        }
    }
}

/// Copies bytes that lie at least [`COPY_SLACK`] ahead of where they go.
///
/// # Safety
///
/// Both ranges must have room for [`COPY_SLACK`] more bytes, and those behind `to` may change.
#[inline(always)]
unsafe fn copy_ahead(from: *const u8, to: *mut u8, length: usize) {
    const STEP: usize = COPY_SLACK / 2;
    let mut at = 0;
    loop {
        // SAFETY: the caller's; what a step writes lies before everything read later.
        unsafe {
            from.add(at).copy_to_nonoverlapping(to.add(at), STEP);
            from.add(at + STEP)
                .copy_to_nonoverlapping(to.add(at + STEP), STEP);
        }
        at += COPY_SLACK;
        if at >= length {
            return;
        }
    }
}

#[cold]
fn corrupt_tape() -> RarError {
    corrupt("RAR5 decoded segment is damaged")
}

pub(crate) fn effective_lz_window_size(dict_size: u64) -> u64 {
    dict_size.max(RAR_MIN_LZ_WINDOW_SIZE)
}
