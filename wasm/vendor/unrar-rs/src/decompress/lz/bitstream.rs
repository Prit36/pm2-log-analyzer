//! Bit-level reader over a byte slice using a 64-bit accumulator.
//!
//! Reads individual bits and multi-bit values from a compressed data stream.
//! Uses a 64-bit register that is bulk-refilled from the source, eliminating
//! per-bit bounds checks in the hot path. This matches the approach used by
//! production decompressors (zlib, zstd, brotli).
//!
//! Bits are read MSB-first within each byte, matching RAR's bitstream convention.

use std::io::Read;

use crate::error::{RarError, RarResult};

// Keep the streaming reader buffer modest. Large RAR5 members already need the
// dictionary window; additional multi-megabyte input staging is pure overhead.
const STREAMING_INPUT_BUFFER_SIZE: usize = 0x80000;

/// Buffer bytes past the largest fill, which `fill_buffer` never reads into.
///
/// A refill that crosses a fill border leaves bytes of the old fill in the
/// accumulator ahead of a new fill, and the new fill is a whole one when the
/// source hands over as much as it is asked for. A byte span lent from there
/// ([`StreamingBitReader::gather_byte_span`]) lays the old bytes out in front
/// of the fill, which moves the fill up by as many bytes. The accumulator
/// asks for more with at most seven bytes in it, so its width covers them.
/// The top-up that follows may read into these bytes: by then the
/// accumulator is empty.
const STREAMING_STRADDLE_HEADROOM: usize = std::mem::size_of::<u64>();

/// Readable bytes a leased span keeps in reserve past its border.
///
/// UnRAR keeps its whole input in one buffer and refills it from the outer
/// unpack loop, once per symbol, against `ReadBorder = ReadTop - 30`
/// (unpack30.cpp:517). The 30 bytes of slack are what let `getbits()` be a
/// plain unaligned load with no bounds test of its own.
///
/// The same idea, sized for this crate's cursor: a RAR4 symbol consumes at
/// most 64 bits (15 length code + 5 length extra + 15 distance code + 14
/// distance extra + 15 low-distance code), so a symbol started at the border
/// ends at most 8 bytes past it, and the widest load any cursor operation
/// makes from there is 8 more (`cursor_refill`). 32 covers both with margin,
/// which is why no operation inside a leased span needs a length check.
pub const LZ_SPAN_SLACK_BYTES: usize = 32;

/// A contiguous run of input lent to a register-resident decode loop.
///
/// This is the rarpar shape of UnRAR's `InBuf`/`InAddr`/`ReadBorder` trio: a
/// plain byte buffer, a bit offset to resume at, and a border the loop must
/// stop at so every read inside it is unconditionally in bounds. The loop owns
/// a [`BitCursor`](super::block_reader::BitCursor) over `data` for the duration
/// and hands back the bit offset it stopped at; the reader is not touched in
/// between, so none of its fields have to be re-loaded per symbol.
#[doc(hidden)]
pub struct LzSpan<'a> {
    /// Input bytes. Bit `n` is bit `n % 8` (MSB-first) of `data[n / 8]`.
    pub data: &'a [u8],
    /// Bit offset in `data` where decoding resumes.
    pub start_bit: usize,
    /// Bit offset at or past which the loop must stop and re-lease.
    ///
    /// Always at least [`LZ_SPAN_SLACK_BYTES`] before the end of `data`.
    pub border_bit: usize,
}

pub trait BitRead {
    fn bits_remaining(&mut self) -> usize;
    fn has_bits(&mut self) -> bool;

    /// Lend the decode loop a contiguous span of buffered input.
    ///
    /// `f` receives the span and returns the bit offset in `data` it stopped
    /// at; the reader then re-establishes its own cursor there. Readers that
    /// cannot expose a large enough contiguous span — a short buffer, or an
    /// accumulator still holding bits from a previous fill — return `None` and
    /// the caller falls back to its per-symbol path.
    ///
    /// The default is `None`, so a reader opts in only if it can honour the
    /// slack contract described on [`LZ_SPAN_SLACK_BYTES`].
    #[doc(hidden)]
    fn lease_lz_span<T>(
        &mut self,
        f: impl FnOnce(&LzSpan<'_>) -> (usize, T),
    ) -> RarResult<Option<T>> {
        let _ = f;
        Ok(None)
    }
    fn has_exact_bits(&mut self, bits: usize) -> RarResult<bool>;
    fn position(&self) -> usize;
    fn read_bits(&mut self, count: u8) -> RarResult<u32>;
    /// Lend the input bytes from the cursor on, for a byte-oriented consumer
    /// (the RAR4 PPMd decoder) to read in place.
    ///
    /// The span holds at least `min` bytes unless it runs to the end of the
    /// input, which the flag says. A consumer that keeps no bytes between
    /// calls can therefore always be offered a whole step's worth of input.
    /// Lending moves nothing: [`Self::consume_byte_span`] does.
    ///
    /// `None` when the cursor is not on a byte boundary or the reader cannot
    /// lend at all (the default).
    #[doc(hidden)]
    fn byte_span(&mut self, min: usize) -> RarResult<Option<(&[u8], bool)>> {
        let _ = min;
        Ok(None)
    }

    /// Move the cursor past the first `count` bytes of the span
    /// [`Self::byte_span`] last lent. `count` never exceeds that span's
    /// length, and nothing else reads from the reader in between.
    #[doc(hidden)]
    fn consume_byte_span(&mut self, count: usize) {
        debug_assert_eq!(count, 0, "consume_byte_span without a lent span");
    }
    #[inline(always)]
    fn read_bits64(&mut self, count: u8) -> RarResult<u64> {
        debug_assert!(count <= 64);
        if count <= 32 {
            return Ok(self.read_bits(count)? as u64);
        }

        let high_bits = count - 32;
        let high = self.read_bits(high_bits)? as u64;
        let low = self.read_bits(32)? as u64;
        Ok((high << 32) | low)
    }
    fn peek_16_raw(&mut self) -> RarResult<u32>;
    fn peek_16_left_aligned(&mut self) -> RarResult<u32>;
    fn consume_bits(&mut self, count: u8) -> RarResult<()>;
    fn align_byte(&mut self) -> RarResult<()>;
}

/// Bit-level reader with a 64-bit accumulator for fast bit extraction.
///
/// The accumulator holds up to 56 bits (7 bytes) of pre-loaded data.
/// Bits are stored left-aligned in the u64: the next bit to read is
/// always at bit 63 (MSB). `peek_bits(n)` is a single right-shift,
/// and `skip_bits(n)` is a left-shift + counter decrement.
#[derive(Clone)]
pub struct BitReader<'a> {
    /// Source data.
    data: &'a [u8],
    /// Next byte to load from data into the accumulator.
    byte_pos: usize,
    /// Left-aligned accumulator. Next bit to read is at bit 63.
    acc: u64,
    /// Number of valid bits currently in the accumulator (0..=64).
    acc_bits: u8,
}

impl<'a> BitReader<'a> {
    /// Create a new BitReader over the given byte slice.
    pub fn new(data: &'a [u8]) -> Self {
        let mut reader = Self {
            data,
            byte_pos: 0,
            acc: 0,
            acc_bits: 0,
        };
        reader.refill();
        reader
    }

    /// Refill the accumulator from the source data.
    ///
    /// Fast path is branchless: one 8-byte big-endian load ORed below the
    /// valid bits, advancing by however many whole bytes fit. After it runs
    /// the accumulator holds 56-63 valid bits. The byte-loop tail only runs
    /// within the last 8 bytes of the source.
    ///
    /// Consuming operations only shift `acc` left and decrement `acc_bits`,
    /// so they never refill; the accumulator is topped up on demand. Bits
    /// below `acc_bits` are therefore *not* zero after a fast refill — that
    /// load absorbs a full 8 bytes but only credits whole bytes to
    /// `acc_bits`. The OR stays correct because `byte_pos * 8` always equals
    /// `position() + acc_bits`, so those leftover bits are exactly the source
    /// bits the next load starts from: the overlap ORs identical values.
    #[inline(always)]
    fn refill(&mut self) {
        if self.acc_bits > 56 {
            return;
        }
        if self.byte_pos + 8 <= self.data.len() {
            let chunk = u64::from_be_bytes(
                self.data[self.byte_pos..self.byte_pos + 8]
                    .try_into()
                    .expect("8-byte window"),
            );
            self.acc |= chunk >> self.acc_bits;
            // Whole bytes actually absorbed; leaves acc_bits at 56 + (old % 8).
            self.byte_pos += (63 - self.acc_bits as usize) >> 3;
            self.acc_bits |= 56;
            return;
        }
        while self.acc_bits <= 56 && self.byte_pos < self.data.len() {
            self.acc |= (self.data[self.byte_pos] as u64) << (56 - self.acc_bits);
            self.byte_pos += 1;
            self.acc_bits += 8;
        }
    }

    /// Top up the accumulator so `count` bits are register-resident.
    ///
    /// Hot decode loops call this once per symbol, then peek and consume
    /// purely from the register — matching UnRAR's one-load-per-symbol shape.
    /// A short tail near end of stream simply leaves fewer bits buffered; the
    /// peek entry points still handle that case.
    #[inline(always)]
    pub fn ensure_bits(&mut self, count: u8) {
        debug_assert!(count <= 56);
        if self.acc_bits < count {
            self.refill();
        }
    }

    /// Returns the total number of bits remaining (accumulator + unread source).
    #[inline]
    pub fn bits_remaining(&self) -> usize {
        self.acc_bits as usize + (self.data.len() - self.byte_pos) * 8
    }

    /// Returns true if the accumulator has at least one bit ready.
    /// Cheaper than `bits_remaining()` — no multiplication.
    #[inline]
    pub fn has_bits(&self) -> bool {
        self.acc_bits > 0 || self.byte_pos < self.data.len()
    }

    /// Returns the current position in bits from the start.
    #[inline]
    pub fn position(&self) -> usize {
        // Bytes loaded into the accumulator minus bits still unconsumed there.
        self.byte_pos * 8 - self.acc_bits as usize
    }

    /// Read N bits (up to 32), MSB-first.
    ///
    /// Returns the bits packed into the lower N bits of a u32.
    ///
    /// The accumulator fast path must stay small enough to inline into the
    /// per-symbol decode loops; the refill-and-error tail is outlined.
    #[inline(always)]
    pub fn read_bits(&mut self, count: u8) -> RarResult<u32> {
        debug_assert!(count <= 32);
        if count == 0 {
            return Ok(0);
        }
        if self.acc_bits < count {
            return self.read_bits_refill(count);
        }

        // Extract top `count` bits from accumulator. No refill here: the
        // accumulator is topped up on demand by the next read that needs it.
        let result = (self.acc >> (64 - count as u32)) as u32;
        self.acc <<= count as u32;
        self.acc_bits -= count;
        Ok(result)
    }

    #[cold]
    fn read_bits_refill(&mut self, count: u8) -> RarResult<u32> {
        self.refill();
        if self.acc_bits < count {
            return Err(RarError::CorruptArchive {
                detail: format!(
                    "bitstream: need {} bits but only {} remaining",
                    count,
                    self.bits_remaining()
                ),
            });
        }

        let result = (self.acc >> (64 - count as u32)) as u32;
        self.acc <<= count as u32;
        self.acc_bits -= count;
        Ok(result)
    }

    /// Peek at the next N bits without advancing the position (up to 32 bits).
    #[inline]
    pub fn peek_bits(&self, count: u8) -> RarResult<u32> {
        debug_assert!(count <= 32);
        if count == 0 {
            return Ok(0);
        }
        if (self.acc_bits as usize) < count as usize {
            // Near end of stream — not enough in accumulator.
            // We can't refill (self is &self), so fall back to checking total.
            if self.bits_remaining() < count as usize {
                return Err(RarError::CorruptArchive {
                    detail: format!(
                        "bitstream: need {} bits to peek but only {} remaining",
                        count,
                        self.bits_remaining()
                    ),
                });
            }
            // We have enough bits total but not in the accumulator.
            // This can happen when acc_bits < count at end of stream.
            // Build the result by combining acc + next source bytes.
            let mut result = if self.acc_bits > 0 {
                (self.acc >> (64 - self.acc_bits as u32)) as u32
            } else {
                0
            };
            let have = self.acc_bits;
            let need = count - have;
            let mut bp = self.byte_pos;
            let mut remaining = need;
            while remaining > 0 && bp < self.data.len() {
                let byte = self.data[bp] as u32;
                bp += 1;
                if remaining >= 8 {
                    result = (result << 8) | byte;
                    remaining -= 8;
                } else {
                    result = (result << remaining) | (byte >> (8 - remaining));
                    remaining = 0;
                }
            }
            return Ok(result);
        }
        // Fast path: just shift the accumulator.
        Ok((self.acc >> (64 - count as u32)) as u32)
    }

    /// Peek up to 16 bits and return them left-aligned in a 16-bit field.
    ///
    /// This supports the hot `getbits() & 0xfffe` shape in Huffman decode.
    #[inline]
    pub fn peek_16_left_aligned(&self) -> RarResult<u32> {
        if self.acc_bits >= 16 {
            return Ok(((self.acc >> 48) as u32) & 0xfffe);
        }

        let bits_avail = self.bits_remaining();
        if bits_avail == 0 {
            return Err(RarError::CorruptArchive {
                detail: "bitstream: unexpected end of data".into(),
            });
        }

        let peek_count = 16.min(bits_avail) as u8;
        let raw = self.peek_bits(peek_count)?;
        Ok(if peek_count < 16 {
            (raw << (16 - peek_count)) & 0xfffe
        } else {
            raw & 0xfffe
        })
    }

    /// Return the next raw 16 bits without masking.
    #[inline]
    pub fn peek_16_raw(&self) -> RarResult<u32> {
        if self.acc_bits >= 16 {
            return Ok((self.acc >> 48) as u32);
        }

        let bits_avail = self.bits_remaining();
        if bits_avail == 0 {
            return Err(RarError::CorruptArchive {
                detail: "bitstream: unexpected end of data".into(),
            });
        }

        let peek_count = 16.min(bits_avail) as u8;
        let raw = self.peek_bits(peek_count)?;
        Ok(if peek_count < 16 {
            raw << (16 - peek_count)
        } else {
            raw
        })
    }

    /// Return the next bits as a left-aligned 16-bit field.
    #[inline(always)]
    pub fn getbits(&self) -> RarResult<u32> {
        self.peek_16_left_aligned()
    }

    /// Consume a small number of bits using the accumulator fast path when possible.
    ///
    /// The fast path is a shift plus a counter decrement, nothing else. A
    /// decode step that already called [`Self::ensure_bits`] never touches
    /// memory here.
    #[inline]
    pub fn consume_bits(&mut self, count: u8) -> RarResult<()> {
        debug_assert!(count <= 32);
        if count == 0 {
            return Ok(());
        }

        if self.acc_bits >= count {
            self.acc <<= count as u32;
            self.acc_bits -= count;
            return Ok(());
        }

        self.refill();
        if self.acc_bits >= count {
            self.acc <<= count as u32;
            self.acc_bits -= count;
            return Ok(());
        }

        // Source is exhausted, so `skip_bits` reports the shortfall.
        self.skip_bits(count as u32)
    }

    /// Advance by `count` bits.
    #[inline(always)]
    pub fn addbits(&mut self, count: u8) -> RarResult<()> {
        self.consume_bits(count)
    }

    /// Skip N bits.
    #[inline]
    pub fn skip_bits(&mut self, count: u32) -> RarResult<()> {
        if self.bits_remaining() < count as usize {
            return Err(RarError::CorruptArchive {
                detail: format!(
                    "bitstream: cannot skip {} bits, only {} remaining",
                    count,
                    self.bits_remaining()
                ),
            });
        }
        let mut remaining = count;
        // Consume from accumulator first.
        if remaining <= self.acc_bits as u32 {
            if remaining < 64 {
                self.acc <<= remaining;
            } else {
                self.acc = 0;
            }
            self.acc_bits -= remaining as u8;
            return Ok(());
        }
        // Drain accumulator.
        remaining -= self.acc_bits as u32;
        self.acc = 0;
        self.acc_bits = 0;
        // Skip full bytes directly.
        let skip_bytes = (remaining / 8) as usize;
        self.byte_pos += skip_bytes;
        remaining -= (skip_bytes * 8) as u32;
        if remaining > 0 {
            // The `bits_remaining` check above guarantees at least one more
            // source byte, so this refill yields at least 8 > remaining bits.
            self.refill();
            self.acc <<= remaining;
            self.acc_bits -= remaining as u8;
        }
        Ok(())
    }

    /// Align to the next byte boundary by skipping remaining bits in the current byte.
    pub fn align_byte(&mut self) {
        let bit_offset = self.position() % 8;
        if bit_offset != 0 {
            let skip = (8 - bit_offset) as u8;
            // Lazy refills mean the accumulator can hold fewer than `skip`
            // bits mid-stream; top it up before deciding this is end of data.
            self.ensure_bits(skip);
            if skip <= self.acc_bits {
                self.acc <<= skip as u32;
                self.acc_bits -= skip;
            }
        }
    }

    /// Re-establish the accumulator at bit offset `position` of the source.
    ///
    /// The inverse of the `byte_pos * 8 == position() + acc_bits` invariant a
    /// leased span reads: drop the accumulator, put `byte_pos` on the byte
    /// holding `position`, then reload and discard the sub-byte remainder.
    ///
    /// Callers only commit positions inside a leased span, which end at least
    /// [`LZ_SPAN_SLACK_BYTES`] minus one symbol before the source end, so the
    /// reload here always takes `refill`'s bulk path.
    #[inline]
    fn seek_to_bit(&mut self, position: usize) {
        self.byte_pos = position >> 3;
        self.acc = 0;
        self.acc_bits = 0;
        let offset = (position & 7) as u8;
        if offset != 0 {
            self.refill();
            debug_assert!(self.acc_bits >= offset);
            self.acc <<= offset;
            self.acc_bits -= offset;
        }
        debug_assert_eq!(self.position(), position);
    }
}

impl BitRead for BitReader<'_> {
    fn bits_remaining(&mut self) -> usize {
        BitReader::bits_remaining(self)
    }

    fn has_bits(&mut self) -> bool {
        BitReader::has_bits(self)
    }

    fn lease_lz_span<T>(
        &mut self,
        f: impl FnOnce(&LzSpan<'_>) -> (usize, T),
    ) -> RarResult<Option<T>> {
        let Some(border_bytes) = self.data.len().checked_sub(LZ_SPAN_SLACK_BYTES) else {
            return Ok(None);
        };
        let border_bit = border_bytes * 8;
        let start_bit = BitReader::position(self);
        if start_bit >= border_bit {
            return Ok(None);
        }

        let (end_bit, value) = f(&LzSpan {
            data: self.data,
            start_bit,
            border_bit,
        });
        debug_assert!((start_bit..=self.data.len() * 8).contains(&end_bit));
        self.seek_to_bit(end_bit);
        Ok(Some(value))
    }

    fn has_exact_bits(&mut self, bits: usize) -> RarResult<bool> {
        Ok(BitReader::bits_remaining(self) >= bits)
    }

    fn position(&self) -> usize {
        BitReader::position(self)
    }

    fn read_bits(&mut self, count: u8) -> RarResult<u32> {
        BitReader::read_bits(self, count)
    }

    /// The whole rest of the source is one contiguous slice, so the span is
    /// everything after the cursor and always runs to the end of the input.
    #[inline]
    fn byte_span(&mut self, _min: usize) -> RarResult<Option<(&[u8], bool)>> {
        let position = BitReader::position(self);
        if !position.is_multiple_of(8) {
            return Ok(None);
        }
        Ok(Some((
            self.data.get(position / 8..).unwrap_or_default(),
            true,
        )))
    }

    /// Drops the accumulator and reloads it lazily at the new byte, the same
    /// commit a leased LZ span makes.
    #[inline]
    fn consume_byte_span(&mut self, count: usize) {
        if count == 0 {
            return;
        }
        let position = BitReader::position(self) + count * 8;
        debug_assert!(position.is_multiple_of(8) && position <= self.data.len() * 8);
        self.seek_to_bit(position);
    }

    /// The trait takes `&mut self`, so top the accumulator up first and keep
    /// the register fast path dominant for byte-oriented RAR4 readers.
    #[inline(always)]
    fn peek_16_raw(&mut self) -> RarResult<u32> {
        self.ensure_bits(16);
        BitReader::peek_16_raw(self)
    }

    #[inline(always)]
    fn peek_16_left_aligned(&mut self) -> RarResult<u32> {
        self.ensure_bits(16);
        BitReader::peek_16_left_aligned(self)
    }

    fn consume_bits(&mut self, count: u8) -> RarResult<()> {
        BitReader::consume_bits(self, count)
    }

    fn align_byte(&mut self) -> RarResult<()> {
        BitReader::align_byte(self);
        Ok(())
    }
}

pub struct StreamingBitReader<R: Read> {
    inner: R,
    buf: Box<[u8]>,
    buf_pos: usize,
    buf_len: usize,
    acc: u64,
    acc_bits: u8,
    eof: bool,
    bit_pos: usize,
}

impl<R: Read> StreamingBitReader<R> {
    pub fn new(inner: R) -> Self {
        Self::with_buffer(inner, Self::alloc_buffer())
    }

    /// Allocate an input buffer sized for [`StreamingBitReader`].
    ///
    /// Exposed so callers that recycle buffers across members (RAR4 decoders)
    /// can pre-size a slot without going through a full reader construction.
    pub fn alloc_buffer() -> Box<[u8]> {
        vec![0u8; STREAMING_INPUT_BUFFER_SIZE + STREAMING_STRADDLE_HEADROOM].into_boxed_slice()
    }

    /// Build a reader on top of a recycled input buffer.
    ///
    /// The buffer contents are deliberately **not** zeroed. Every read of
    /// `self.buf` in this type is gated on the `buf_pos < buf_len` invariant
    /// established by `fill_buffer` (which resets `buf_pos = 0` and sets
    /// `buf_len` to the byte count actually written by `inner.read`):
    ///   * `refill` touches `buf[buf_pos..buf_pos + 8]` only under
    ///     `buf_pos + 8 <= buf_len`,
    ///   * `refill_slow` reads `buf[buf_pos]` only after checking
    ///     `buf_pos < buf_len`,
    ///   * `peek_bits`' byte loop breaks/errors at `pos >= buf_len`.
    ///
    /// No path can therefore observe a byte above `buf_len`, i.e. stale data
    /// left over from a previous member is unreachable and re-zeroing a
    /// 512 KiB buffer per member would be pure overhead.
    ///
    /// A short buffer (only possible if a caller hands back something it did
    /// not obtain from [`Self::alloc_buffer`]/[`Self::into_buffer`]) is
    /// replaced with a correctly sized allocation.
    pub fn with_buffer(inner: R, buf: Box<[u8]>) -> Self {
        let buf = if buf.len() >= STREAMING_INPUT_BUFFER_SIZE + STREAMING_STRADDLE_HEADROOM {
            buf
        } else {
            Self::alloc_buffer()
        };
        Self {
            inner,
            buf,
            buf_pos: 0,
            buf_len: 0,
            acc: 0,
            acc_bits: 0,
            eof: false,
            bit_pos: 0,
        }
    }

    /// Reclaim the input buffer so the caller can hand it to the next member.
    pub fn into_buffer(self) -> Box<[u8]> {
        self.buf
    }

    /// Bytes a single fill may read: the buffer less
    /// [`STREAMING_STRADDLE_HEADROOM`]. Always that much outside tests.
    #[inline(always)]
    fn fill_limit(&self) -> usize {
        self.buf.len() - STREAMING_STRADDLE_HEADROOM
    }

    #[inline]
    fn fill_buffer(&mut self) -> RarResult<()> {
        if self.buf_pos < self.buf_len || self.eof {
            return Ok(());
        }

        let limit = self.fill_limit();
        let n = self
            .inner
            .read(&mut self.buf[..limit])
            .map_err(RarError::Io)?;
        self.buf_pos = 0;
        self.buf_len = n;
        if n == 0 {
            self.eof = true;
        }
        Ok(())
    }

    #[inline(always)]
    fn refill(&mut self) -> RarResult<()> {
        if self.acc_bits > 56 {
            return Ok(());
        }
        if self.buf_pos + 8 <= self.buf_len {
            // Branchless bulk refill: one 8-byte big-endian load, absorbing
            // whole bytes below the valid bits (low bits of `acc` are zero).
            let chunk = u64::from_be_bytes(
                self.buf[self.buf_pos..self.buf_pos + 8]
                    .try_into()
                    .expect("8-byte window"),
            );
            self.acc |= chunk >> self.acc_bits;
            self.buf_pos += (63 - self.acc_bits as usize) >> 3;
            self.acc_bits |= 56;
            return Ok(());
        }
        self.refill_slow()
    }

    #[cold]
    fn refill_slow(&mut self) -> RarResult<()> {
        while self.acc_bits <= 56 {
            self.fill_buffer()?;
            if self.buf_pos >= self.buf_len {
                break;
            }
            self.acc |= (self.buf[self.buf_pos] as u64) << (56 - self.acc_bits);
            self.buf_pos += 1;
            self.acc_bits += 8;
        }
        Ok(())
    }

    #[inline(always)]
    fn refill_if_needed(&mut self) -> RarResult<()> {
        if self.acc_bits <= 56 {
            self.refill()?;
        }
        Ok(())
    }

    #[cold]
    fn read_bits_refill(&mut self, count: u8) -> RarResult<u32> {
        self.refill()?;

        if self.acc_bits >= count {
            let result = (self.acc >> (64 - count as u32)) as u32;
            self.acc <<= count as u32;
            self.acc_bits -= count;
            self.bit_pos += count as usize;
            self.refill_if_needed()?;
            return Ok(result);
        }

        let available = self.acc_bits as usize + (self.buf_len - self.buf_pos) * 8;
        if available < count as usize && self.eof {
            return Err(RarError::CorruptArchive {
                detail: format!(
                    "bitstream: need {} bits but only {} remaining",
                    count, available
                ),
            });
        }

        let result = self.peek_bits(count)?;
        self.consume_bits(count)?;
        Ok(result)
    }

    /// Bit offset inside the current buffer fill that the cursor sits at.
    ///
    /// `refill`/`refill_slow` only ever credit whole bytes of `buf` to the
    /// accumulator, so `buf_pos * 8` counts every bit of this fill that has
    /// been loaded, consumed or not — making `buf_pos * 8 - acc_bits` the
    /// unconsumed position.
    ///
    /// The one case where that does not hold is an accumulator straddling two
    /// fills: `refill_slow` can top up across a `fill_buffer`, which resets
    /// `buf_pos` to zero while the accumulator still holds bits of the
    /// previous fill. Those bits are the oldest in the accumulator, so they
    /// are consumed first and the invariant restores itself within one
    /// symbol; until then `buf_pos * 8 < acc_bits` and this returns `None`.
    #[inline]
    fn buffer_bit_position(&self) -> Option<usize> {
        (self.buf_pos * 8).checked_sub(self.acc_bits as usize)
    }

    /// Re-establish the accumulator at bit offset `position` of the buffer.
    ///
    /// The inverse of [`Self::buffer_bit_position`], and the same argument as
    /// [`BitReader::seek_to_bit`]: committed positions always leave at least
    /// [`LZ_SPAN_SLACK_BYTES`] minus one symbol of buffer behind them, so the
    /// reload takes `refill`'s bulk path and never reaches `fill_buffer`.
    #[inline]
    fn seek_to_buffer_bit(&mut self, position: usize) -> RarResult<()> {
        self.buf_pos = position >> 3;
        self.acc = 0;
        self.acc_bits = 0;
        let offset = (position & 7) as u8;
        if offset != 0 {
            self.refill()?;
            if self.acc_bits < offset {
                return Err(RarError::CorruptArchive {
                    detail: "bitstream: truncated span commit".into(),
                });
            }
            self.acc <<= offset;
            self.acc_bits -= offset;
        }
        debug_assert_eq!(self.buffer_bit_position(), Some(position));
        Ok(())
    }

    /// Lay the unread input out contiguously from the start of the buffer and
    /// read until it holds `min` bytes or the inner reader ends.
    ///
    /// The unread bytes are the whole bytes left in the accumulator (the
    /// cursor is byte-aligned) followed by `buf[buf_pos..buf_len]`; that
    /// holds whether or not the accumulator straddles two fills. Afterwards
    /// the accumulator is empty and the cursor sits at buffer byte 0, from
    /// where `refill` reloads it lazily. Runs once per fill, on at most a
    /// few hundred bytes, except in the straddling case.
    ///
    /// Straddling, the accumulator holds bytes of the previous fill that the
    /// buffer no longer does, so the whole current fill moves up behind them
    /// and the unread bytes come to more than the fill. Only `fill_buffer`
    /// starts a fill under a loaded accumulator, and it leaves
    /// [`STREAMING_STRADDLE_HEADROOM`] free for exactly this.
    #[cold]
    #[inline(never)]
    fn gather_byte_span(&mut self, min: usize) -> RarResult<()> {
        debug_assert!(self.acc_bits.is_multiple_of(8));
        let held = usize::from(self.acc_bits / 8);
        let tail = self.buf_len - self.buf_pos;
        debug_assert!(held + tail <= self.buf.len());
        self.buf.copy_within(self.buf_pos..self.buf_len, held);
        for (index, slot) in self.buf[..held].iter_mut().enumerate() {
            *slot = (self.acc >> (56 - 8 * index)) as u8;
        }
        self.buf_len = held + tail;
        self.buf_pos = 0;
        self.acc = 0;
        self.acc_bits = 0;
        let limit = self.fill_limit();
        while self.buf_len < min && !self.eof {
            let end = (self.buf_len + limit).min(self.buf.len());
            let n = self
                .inner
                .read(&mut self.buf[self.buf_len..end])
                .map_err(RarError::Io)?;
            self.buf_len += n;
            if n == 0 {
                self.eof = true;
            }
        }
        debug_assert_eq!(self.buffer_bit_position(), Some(0));
        Ok(())
    }

    #[inline(always)]
    fn peek_bits(&mut self, count: u8) -> RarResult<u32> {
        debug_assert!(count <= 32);
        if count == 0 {
            return Ok(0);
        }

        if self.acc_bits >= count {
            return Ok((self.acc >> (64 - count as u32)) as u32);
        }

        self.refill()?;

        if self.acc_bits >= count {
            return Ok((self.acc >> (64 - count as u32)) as u32);
        }

        let available = self.acc_bits as usize + (self.buf_len - self.buf_pos) * 8;
        if available < count as usize && self.eof {
            return Err(RarError::CorruptArchive {
                detail: format!(
                    "bitstream: need {} bits to peek but only {} remaining",
                    count, available
                ),
            });
        }

        if self.acc_bits >= count {
            return Ok((self.acc >> (64 - count as u32)) as u32);
        }

        let mut result = if self.acc_bits > 0 {
            (self.acc >> (64 - self.acc_bits as u32)) as u32
        } else {
            0
        };
        let mut need = count - self.acc_bits;
        let mut pos = self.buf_pos;

        while need > 0 {
            if pos >= self.buf_len {
                if self.eof {
                    break;
                }
                return Err(RarError::CorruptArchive {
                    detail: "bitstream: truncated buffered read".into(),
                });
            }
            let byte = self.buf[pos] as u32;
            pos += 1;
            if need >= 8 {
                result = (result << 8) | byte;
                need -= 8;
            } else {
                result = (result << need) | (byte >> (8 - need));
                need = 0;
            }
        }

        Ok(result)
    }
}

impl<R: Read> BitRead for StreamingBitReader<R> {
    #[inline]
    fn bits_remaining(&mut self) -> usize {
        // Once `eof` is set nothing can enter the accumulator, so `refill`
        // below is a guaranteed-empty round trip through the cold
        // `refill_slow`. `sample` on fuzz reproducer `timeout-3b5f5167` put
        // 68% of the process in `bits_remaining -> refill -> refill_slow`
        // doing exactly that, once per LZ loop iteration. Returning early
        // removes work on a path the decode loops already walk and changes no
        // result: the count below is what `refill` would have left behind.
        if self.eof {
            return self.acc_bits as usize + (self.buf_len.saturating_sub(self.buf_pos)) * 8;
        }
        let _ = self.refill();
        let buffered = self.acc_bits as usize + (self.buf_len.saturating_sub(self.buf_pos)) * 8;
        if self.eof {
            buffered
        } else {
            buffered.saturating_add(64)
        }
    }

    #[inline(always)]
    fn has_bits(&mut self) -> bool {
        if self.acc_bits > 0 || self.buf_pos < self.buf_len {
            return true;
        }

        if self.eof {
            return false;
        }

        self.fill_buffer().is_ok() && self.buf_pos < self.buf_len
    }

    fn lease_lz_span<T>(
        &mut self,
        f: impl FnOnce(&LzSpan<'_>) -> (usize, T),
    ) -> RarResult<Option<T>> {
        let Some(border_bytes) = self.buf_len.checked_sub(LZ_SPAN_SLACK_BYTES) else {
            return Ok(None);
        };
        let border_bit = border_bytes * 8;
        let Some(start_bit) = self.buffer_bit_position() else {
            return Ok(None);
        };
        if start_bit >= border_bit {
            return Ok(None);
        }

        let (end_bit, value) = f(&LzSpan {
            data: &self.buf[..self.buf_len],
            start_bit,
            border_bit,
        });
        debug_assert!((start_bit..=self.buf_len * 8).contains(&end_bit));
        self.bit_pos += end_bit - start_bit;
        self.seek_to_buffer_bit(end_bit)?;
        Ok(Some(value))
    }

    fn has_exact_bits(&mut self, bits: usize) -> RarResult<bool> {
        self.refill()?;
        let buffered = self.acc_bits as usize + (self.buf_len.saturating_sub(self.buf_pos)) * 8;
        Ok(buffered >= bits)
    }

    fn position(&self) -> usize {
        self.bit_pos
    }

    #[inline(always)]
    fn read_bits(&mut self, count: u8) -> RarResult<u32> {
        debug_assert!(count <= 32);
        if count == 0 {
            return Ok(0);
        }

        if self.acc_bits >= count {
            let result = (self.acc >> (64 - count as u32)) as u32;
            self.acc <<= count as u32;
            self.acc_bits -= count;
            self.bit_pos += count as usize;
            self.refill_if_needed()?;
            return Ok(result);
        }

        self.read_bits_refill(count)
    }

    /// The span is the rest of the current fill while that holds `min`
    /// bytes. Near the end of a fill, or while the accumulator still
    /// straddles two fills (see [`Self::buffer_bit_position`]), the unread
    /// bytes move to the front of the buffer and further reads top it up
    /// first ([`Self::gather_byte_span`]). The span runs to the end of the
    /// input once the inner reader has reported its end.
    #[inline]
    fn byte_span(&mut self, min: usize) -> RarResult<Option<(&[u8], bool)>> {
        if !self.bit_pos.is_multiple_of(8) {
            return Ok(None);
        }
        // A fill starts on a byte of the stream, so a byte-aligned stream
        // position is a byte-aligned buffer position.
        let start = match self.buffer_bit_position() {
            Some(bit) if self.buf_len - bit / 8 >= min => bit / 8,
            _ => {
                self.gather_byte_span(min)?;
                0
            }
        };
        Ok(Some((&self.buf[start..self.buf_len], self.eof)))
    }

    #[inline]
    fn consume_byte_span(&mut self, count: usize) {
        if count == 0 {
            return;
        }
        let Some(bit) = self.buffer_bit_position() else {
            debug_assert!(false, "consume_byte_span without a lent span");
            return;
        };
        debug_assert!(bit / 8 + count <= self.buf_len);
        self.bit_pos += count * 8;
        // A byte-aligned commit never reloads, so it cannot fail.
        let committed = self.seek_to_buffer_bit(bit + count * 8);
        debug_assert!(committed.is_ok());
    }

    #[inline(always)]
    fn peek_16_raw(&mut self) -> RarResult<u32> {
        if self.acc_bits >= 16 {
            return Ok((self.acc >> 48) as u32);
        }

        self.refill()?;

        if self.acc_bits >= 16 {
            return Ok((self.acc >> 48) as u32);
        }

        let bits_avail = self.acc_bits as usize + (self.buf_len - self.buf_pos) * 8;
        if bits_avail == 0 {
            return Err(RarError::CorruptArchive {
                detail: "bitstream: unexpected end of data".into(),
            });
        }
        let peek_count = 16.min(bits_avail) as u8;
        let raw = self.peek_bits(peek_count)?;
        Ok(if peek_count < 16 {
            raw << (16 - peek_count)
        } else {
            raw
        })
    }

    #[inline(always)]
    fn peek_16_left_aligned(&mut self) -> RarResult<u32> {
        if self.acc_bits >= 16 {
            return Ok(((self.acc >> 48) as u32) & 0xfffe);
        }

        self.refill()?;

        if self.acc_bits >= 16 {
            return Ok(((self.acc >> 48) as u32) & 0xfffe);
        }

        let bits_avail = self.acc_bits as usize + (self.buf_len - self.buf_pos) * 8;
        if bits_avail == 0 {
            return Err(RarError::CorruptArchive {
                detail: "bitstream: unexpected end of data".into(),
            });
        }
        let peek_count = 16.min(bits_avail) as u8;
        let raw = self.peek_bits(peek_count)?;
        Ok(if peek_count < 16 {
            (raw << (16 - peek_count)) & 0xfffe
        } else {
            raw & 0xfffe
        })
    }

    #[inline(always)]
    fn consume_bits(&mut self, count: u8) -> RarResult<()> {
        debug_assert!(count <= 32);
        if count == 0 {
            return Ok(());
        }

        if self.acc_bits >= count {
            self.acc <<= count as u32;
            self.acc_bits -= count;
            self.bit_pos += count as usize;
            self.refill_if_needed()?;
            return Ok(());
        }

        self.refill()?;

        if self.acc_bits >= count {
            self.acc <<= count as u32;
            self.acc_bits -= count;
            self.bit_pos += count as usize;
            self.refill_if_needed()?;
            return Ok(());
        }

        let available = self.acc_bits as usize + (self.buf_len - self.buf_pos) * 8;
        if available < count as usize && self.eof {
            return Err(RarError::CorruptArchive {
                detail: format!(
                    "bitstream: cannot consume {} bits, only {} remaining",
                    count, available
                ),
            });
        }

        if self.acc_bits < count {
            return Err(RarError::CorruptArchive {
                detail: "bitstream: truncated code".into(),
            });
        }

        self.acc <<= count as u32;
        self.acc_bits -= count;
        self.bit_pos += count as usize;
        self.refill_if_needed()?;
        Ok(())
    }

    fn align_byte(&mut self) -> RarResult<()> {
        let bit_offset = self.position() % 8;
        if bit_offset != 0 {
            self.consume_bits((8 - bit_offset) as u8)?;
        }
        Ok(())
    }
}
