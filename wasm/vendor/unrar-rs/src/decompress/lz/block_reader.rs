//! Bounded bit access for an already validated compressed block.
//!
//! The caller supplies a logical bit range followed by at least
//! [`LOOKAHEAD_BYTES`] readable bytes. The reader checks that contract once, then
//! exposes small infallible operations for the decode loop.  Operations may
//! inspect bytes after the logical block when peeking ahead. The caller validates
//! the final logical position after decoding.
//!
//! Reads are served from a cached 64-bit window rather than one load per bit
//! field. Decoding a single match touches five bit fields — the length/literal
//! code, its length extra, the distance code, its distance extra and the
//! low-distance code — which used to be five unaligned loads of the same one or
//! two cache lines. The window is rebuilt by [`BlockReader::advance`] whenever
//! it falls below [`MIN_WINDOW_BITS`], so those five fields cost one or two
//! loads between them and every peek in between is a register shift.

use std::fmt;

/// Readable bytes required after the logical block for one complete symbol.
pub const LOOKAHEAD_BYTES: usize = 32;

/// Widest peek served by a single unaligned 32-bit load.
///
/// A load at `position >> 3` covers `32 - (position & 7)` valid bits, so 24
/// is the widest request that is always satisfied by one load.
const NARROW_PEEK_BITS: u8 = 24;

/// Bits the cached window is kept at or above.
///
/// A refill yields `64 - (position & 7)` bits, i.e. at least 57, so the window
/// is rebuilt at most once per 25 consumed bits. Any request up to this width —
/// every Huffman peek and every length or distance extra a RAR5 stream can
/// ask for — is therefore always answered from the register. Wider requests
/// fall through to the same direct loads this reader has always used.
const MIN_WINDOW_BITS: u8 = 32;

/// Failure returned while establishing or validating a bounded reader.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum BlockReaderError {
    InvalidRange {
        start_bit: usize,
        end_bit: usize,
    },
    RangeOutOfBounds {
        end_bit: usize,
        available_bits: usize,
    },
    MissingLookahead {
        required_end: usize,
        available: usize,
    },
    EndOvershoot {
        position: usize,
        end_bit: usize,
    },
}

impl fmt::Display for BlockReaderError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidRange { start_bit, end_bit } => {
                write!(f, "invalid block bit range {start_bit}..{end_bit}")
            }
            Self::RangeOutOfBounds {
                end_bit,
                available_bits,
            } => write!(
                f,
                "block end bit {end_bit} exceeds available input bits {available_bits}"
            ),
            Self::MissingLookahead {
                required_end,
                available,
            } => write!(
                f,
                "block input needs {required_end} readable bytes, only {available} available"
            ),
            Self::EndOvershoot { position, end_bit } => {
                write!(f, "block ended at bit {position}, past its end {end_bit}")
            }
        }
    }
}

impl std::error::Error for BlockReaderError {}

/// A fast reader over one caller-validated bit range.
#[derive(Debug, PartialEq, Eq)]
pub struct BlockReader<'a> {
    data: &'a [u8],
    end_bit: usize,
    position: usize,
    /// The bits at `position`, left-aligned: bit 63 is the bit at `position`.
    ///
    /// Only the top `acc_bits` are data; everything below is shifted-in zero
    /// padding and is never served.
    acc: u64,
    /// Valid high bits of [`Self::acc`]. Zero means "no window": every read
    /// then takes the direct-load path, exactly as it did before the window
    /// existed.
    acc_bits: u8,
}

impl<'a> BlockReader<'a> {
    /// Establish a reader over `start_bit..end_bit`.
    ///
    /// `data` must include enough readable bytes after the logical block for
    /// one complete symbol. These bytes can belong to the next compressed
    /// block; the logical end still controls what may be consumed.
    pub fn new(data: &'a [u8], start_bit: usize, end_bit: usize) -> Result<Self, BlockReaderError> {
        if start_bit > end_bit {
            return Err(BlockReaderError::InvalidRange { start_bit, end_bit });
        }

        let available_bits = data.len().saturating_mul(8);
        if end_bit > available_bits {
            return Err(BlockReaderError::RangeOutOfBounds {
                end_bit,
                available_bits,
            });
        }

        let guard_start = end_bit.saturating_add(7) / 8;
        let required_end = guard_start.saturating_add(LOOKAHEAD_BYTES);
        if required_end > data.len() {
            return Err(BlockReaderError::MissingLookahead {
                required_end,
                available: data.len(),
            });
        }

        let mut reader = Self {
            data,
            end_bit,
            position: start_bit,
            acc: 0,
            acc_bits: 0,
        };
        reader.refill();
        Ok(reader)
    }

    /// Return the logical end position supplied to the constructor.
    #[inline]
    pub fn end(&self) -> usize {
        self.end_bit
    }

    /// Return the current absolute bit position.
    #[inline]
    pub fn position(&self) -> usize {
        self.position
    }

    /// Debug-only proof that a `width`-byte load at `byte` stays inside the
    /// staged source.
    ///
    /// Release builds carry no length compare: the constructor already proved
    /// `ceil(end_bit / 8) + LOOKAHEAD_BYTES <= data.len()`, and the decode loop
    /// re-tests `position < end` before every symbol while a single symbol
    /// consumes at most ~150 bits, so no load reaches past the staged guard.
    /// [`Self::refill`] is bounded more tightly still — it never loads past
    /// `end_bit`, which the constructor contract alone puts inside `data`.
    #[inline(always)]
    fn debug_check_load(&self, byte: usize, width: usize) {
        debug_assert!(
            byte + width <= self.data.len(),
            "block reader load of {width} bytes at byte {byte} exceeds {} staged bytes",
            self.data.len()
        );
    }

    /// Load the 32-bit window that starts at the current bit position.
    ///
    /// Mirrors UnRAR `getbits()` (getbits.hpp:34-46): one unaligned big-endian
    /// 32-bit load shifted so the current bit becomes the MSB. The top
    /// `32 - (position & 7)` bits are valid, hence [`NARROW_PEEK_BITS`].
    #[inline(always)]
    fn peek_window_u32(&self) -> u32 {
        let byte = self.position >> 3;
        let offset = (self.position & 7) as u32;
        self.debug_check_load(byte, 4);
        // SAFETY: `debug_check_load` documents the constructor contract that
        // keeps `byte + 4` inside `data`; the guard bytes after the logical
        // block are caller-supplied and readable.
        let raw = unsafe { load_be_u32(self.data, byte) };
        raw << offset
    }

    /// Rebuild the cached window at the current position.
    ///
    /// One unaligned 64-bit load at the byte holding `position`, shifted so
    /// that bit becomes the MSB — the same primitive and the same MSB-first
    /// order as [`Self::peek_window_u32`], one size up. Discarding the partial
    /// leading byte leaves `64 - (position & 7)` valid bits, so a refill never
    /// needs the second load the unaligned [`Self::peek_u64`] path takes.
    ///
    /// Refills stop at the logical end. Within the block the load is covered by
    /// the constructor's proof — `ceil(end_bit / 8) + LOOKAHEAD_BYTES <=
    /// data.len()` puts `(position >> 3) + 8` at least 24 bytes inside `data`
    /// for every `position <= end_bit`. Past the end the window is dropped
    /// instead, which leaves the lookahead region reachable only through the
    /// direct loads below, whose bounds argument is unchanged: the decode loop
    /// re-tests `position < end` before every symbol and one symbol consumes at
    /// most ~150 bits, so no load reaches past the staged guard.
    #[inline(always)]
    fn refill(&mut self) {
        if self.position > self.end_bit {
            self.acc = 0;
            self.acc_bits = 0;
            return;
        }
        let byte = self.position >> 3;
        let offset = (self.position & 7) as u32;
        self.debug_check_load(byte, 8);
        // SAFETY: see the doc comment; `position <= end_bit` plus the
        // constructor contract keeps `byte + 8` inside the staged source.
        let raw = unsafe { load_be_u64(self.data, byte) };
        self.acc = raw << offset;
        self.acc_bits = 64 - offset as u8;
    }

    /// Peek at up to 64 MSB-first bits without advancing.
    ///
    /// This operation is intentionally not a logical-range check.  A decoder
    /// may use following staged bytes for lookahead, but it must finish at the
    /// logical boundary.
    #[inline(always)]
    pub fn peek_bits(&self, count: u8) -> u64 {
        debug_assert!(count <= 64);
        if count == 0 {
            return 0;
        }
        if count <= self.acc_bits {
            // Served from the register. `count == 64` only reaches here with a
            // full window, where no shift is needed.
            return if count == 64 {
                self.acc
            } else {
                self.acc >> (64 - count)
            };
        }
        if count <= NARROW_PEEK_BITS {
            // One load covers the request; skip the wider two-load path.
            return u64::from(self.peek_window_u32() >> (32 - count as u32));
        }
        // Reaching here means `acc_bits < count <= 64`, so the window is never
        // wide enough to serve this and `peek_u64` goes straight to the loads.
        let value = self.peek_u64();
        if count == 64 {
            value
        } else {
            value >> (64 - count)
        }
    }

    /// Peek at the next 16 MSB-first bits as a big-endian value.
    #[inline(always)]
    pub fn peek_u16(&self) -> u16 {
        if self.acc_bits >= 16 {
            return (self.acc >> 48) as u16;
        }
        (self.peek_window_u32() >> 16) as u16
    }

    /// Peek at the next 64 MSB-first bits as a big-endian value.
    #[inline(always)]
    pub fn peek_u64(&self) -> u64 {
        if self.acc_bits == 64 {
            return self.acc;
        }
        self.peek_u64_direct()
    }

    /// The pre-window 64-bit peek: one aligned load, or two unaligned ones.
    #[inline(always)]
    fn peek_u64_direct(&self) -> u64 {
        let byte = self.position >> 3;
        let offset = self.position & 7;
        if offset == 0 {
            self.debug_check_load(byte, 8);
            // SAFETY: see `debug_check_load`; the constructor contract keeps
            // `byte + 8` inside the staged source.
            return unsafe { load_be_u64(self.data, byte) };
        }

        self.debug_check_load(byte, 9);
        // SAFETY: see `debug_check_load`; the constructor contract keeps
        // `byte + 9` inside the staged source for an unaligned window.
        let high = unsafe { load_be_u64(self.data, byte) };
        let low = unsafe { load_be_u64(self.data, byte + 1) };
        (high << offset) | (low >> (8 - offset))
    }

    /// Read and consume up to 64 MSB-first bits.
    #[inline(always)]
    pub fn read_bits(&mut self, count: u8) -> u64 {
        debug_assert!(count <= 64);
        let value = self.peek_bits(count);
        self.advance(count as usize);
        value
    }

    /// Advance by a number of bits. Final validation rejects logical overrun.
    ///
    /// Consuming from the window is a shift; an advance that would leave fewer
    /// than [`MIN_WINDOW_BITS`] behind rebuilds it, and one wider than the
    /// window holds — a byte alignment, a skip over a whole payload — drops it
    /// and recomputes from `data`. `count` is unrestricted either way: the
    /// position arithmetic is still saturating and still the only thing
    /// [`Self::validate_end`] judges.
    #[inline(always)]
    pub fn advance(&mut self, count: usize) {
        self.position = self.position.saturating_add(count);
        if count < usize::from(self.acc_bits) {
            // `count < acc_bits <= 64` keeps the shift in range.
            self.acc <<= count;
            self.acc_bits -= count as u8;
            if self.acc_bits >= MIN_WINDOW_BITS {
                return;
            }
        } else {
            self.acc_bits = 0;
        }
        self.refill();
    }

    /// Validate that decoding stayed inside the logical block range.
    ///
    /// UnRAR ends a block as soon as the cursor reaches the block border and
    /// simply leaves whatever padding bits follow (unpack50mt.cpp:318-322), so
    /// only overshoot is a real failure. Undershoot is tolerated.
    #[inline]
    pub fn validate_end(&self) -> Result<(), BlockReaderError> {
        if self.position <= self.end_bit {
            Ok(())
        } else {
            Err(BlockReaderError::EndOvershoot {
                position: self.position,
                end_bit: self.end_bit,
            })
        }
    }

    /// The staged source this reader was built over.
    ///
    /// Returned with the source lifetime, not the borrow's, so a decode loop
    /// can hold the slice while it hands the reader back its cursor.
    #[inline(always)]
    pub(super) fn data(&self) -> &'a [u8] {
        self.data
    }

    /// Copy the bit cursor out for a register-resident decode loop.
    ///
    /// See [`BitCursor`]: the loop drives the copy and writes it back once, so
    /// the three fields live in registers instead of being re-stored and
    /// re-loaded around every symbol.
    #[inline(always)]
    pub(super) fn export_cursor(&self) -> BitCursor {
        BitCursor {
            acc: self.acc,
            acc_bits: u32::from(self.acc_bits),
            pos: self.position,
        }
    }

    /// Install a cursor a decode loop advanced.
    ///
    /// A plain field write: the cursor operations maintain exactly the
    /// invariants [`Self::advance`] does, and logical-range judgement is still
    /// [`Self::validate_end`]'s alone — the caller's loop guard is what keeps
    /// `pos` monotonic.
    #[inline(always)]
    pub(super) fn import_cursor(&mut self, cursor: BitCursor) {
        debug_assert!(cursor.acc_bits <= 64);
        self.acc = cursor.acc;
        self.acc_bits = cursor.acc_bits as u8;
        self.position = cursor.pos;
    }
}

/// The mutable half of a [`BlockReader`], detached so it can live in registers.
///
/// A worker decode loop reaches its reader through a `&mut` its caller owns, so
/// LLVM has to treat `acc`/`acc_bits`/`position` as memory: every symbol stores
/// the shifted accumulator back and reloads it, and on x86-64 the narrow
/// `acc_bits` reload from the middle of the 8-byte accumulator slot adds a
/// store-forwarding stall on top. Measured on the RAR5 decode loop, that
/// round-trip was 42.6% of loop samples.
///
/// The loop instead exports this copy once, runs entirely on it through the
/// `cursor_*` functions below, and imports it back at every exit. The
/// operations are the [`BlockReader`] methods verbatim — same refill threshold,
/// same narrow/wide split, same drop-window-past-the-end rule, same
/// constructor-proven bounds contract — with the reader's fields replaced by
/// this struct plus the `data`/`end_bit` the caller passes in. `acc_bits` is
/// widened to `u32` purely to keep it a register-width field; every value it
/// takes is still `0..=64`.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct BitCursor {
    /// The bits at `pos`, left-aligned — [`BlockReader::acc`].
    pub acc: u64,
    /// Valid high bits of `acc` — [`BlockReader::acc_bits`], widened.
    pub acc_bits: u32,
    /// Absolute bit position — [`BlockReader::position`].
    pub pos: usize,
}

/// Debug-only proof that a `width`-byte load at `byte` stays inside `data`.
///
/// The cursor half of [`BlockReader::debug_check_load`], and the same argument:
/// release builds carry no length compare because the reader's constructor
/// already proved `ceil(end_bit / 8) + LOOKAHEAD_BYTES <= data.len()`, and a
/// cursor is only ever created from a constructed reader.
#[inline(always)]
fn debug_check_cursor_load(data: &[u8], byte: usize, width: usize) {
    debug_assert!(
        byte + width <= data.len(),
        "block cursor load of {width} bytes at byte {byte} exceeds {} staged bytes",
        data.len()
    );
}

/// Cursor form of [`BlockReader::peek_window_u32`].
#[inline(always)]
fn cursor_peek_window_u32(cursor: &BitCursor, data: &[u8]) -> u32 {
    let byte = cursor.pos >> 3;
    let offset = (cursor.pos & 7) as u32;
    debug_check_cursor_load(data, byte, 4);
    // SAFETY: as `BlockReader::peek_window_u32` — the constructor contract that
    // built this cursor's reader keeps `byte + 4` inside `data`.
    let raw = unsafe { load_be_u32(data, byte) };
    raw << offset
}

/// Cursor form of [`BlockReader::refill`].
#[inline(always)]
pub(crate) fn cursor_refill(cursor: &mut BitCursor, data: &[u8], end_bit: usize) {
    if cursor.pos > end_bit {
        cursor.acc = 0;
        cursor.acc_bits = 0;
        return;
    }
    let byte = cursor.pos >> 3;
    let offset = (cursor.pos & 7) as u32;
    debug_check_cursor_load(data, byte, 8);
    // SAFETY: as `BlockReader::refill` — `pos <= end_bit` plus the constructor
    // contract keeps `byte + 8` inside the staged source.
    let raw = unsafe { load_be_u64(data, byte) };
    cursor.acc = raw << offset;
    cursor.acc_bits = 64 - offset;
}

/// Cursor form of [`BlockReader::peek_u64_direct`].
#[inline(always)]
fn cursor_peek_u64_direct(cursor: &BitCursor, data: &[u8]) -> u64 {
    let byte = cursor.pos >> 3;
    let offset = cursor.pos & 7;
    if offset == 0 {
        debug_check_cursor_load(data, byte, 8);
        // SAFETY: as `BlockReader::peek_u64_direct`.
        return unsafe { load_be_u64(data, byte) };
    }

    debug_check_cursor_load(data, byte, 9);
    // SAFETY: as `BlockReader::peek_u64_direct`.
    let high = unsafe { load_be_u64(data, byte) };
    let low = unsafe { load_be_u64(data, byte + 1) };
    (high << offset) | (low >> (8 - offset))
}

/// Cursor form of [`BlockReader::peek_u64`].
#[inline(always)]
pub(crate) fn cursor_peek_u64(cursor: &BitCursor, data: &[u8]) -> u64 {
    if cursor.acc_bits == 64 {
        return cursor.acc;
    }
    cursor_peek_u64_direct(cursor, data)
}

/// Cursor form of [`BlockReader::peek_u16`].
#[inline(always)]
pub(crate) fn cursor_peek_u16(cursor: &BitCursor, data: &[u8]) -> u16 {
    if cursor.acc_bits >= 16 {
        return (cursor.acc >> 48) as u16;
    }
    (cursor_peek_window_u32(cursor, data) >> 16) as u16
}

/// Cursor form of [`BlockReader::peek_bits`].
#[inline(always)]
pub(crate) fn cursor_peek_bits(cursor: &BitCursor, data: &[u8], count: u8) -> u64 {
    debug_assert!(count <= 64);
    if count == 0 {
        return 0;
    }
    if u32::from(count) <= cursor.acc_bits {
        return if count == 64 {
            cursor.acc
        } else {
            cursor.acc >> (64 - count)
        };
    }
    if count <= NARROW_PEEK_BITS {
        return u64::from(cursor_peek_window_u32(cursor, data) >> (32 - u32::from(count)));
    }
    let value = cursor_peek_u64(cursor, data);
    if count == 64 {
        value
    } else {
        value >> (64 - count)
    }
}

/// Cursor form of [`BlockReader::advance`].
#[inline(always)]
pub(crate) fn cursor_advance(cursor: &mut BitCursor, data: &[u8], end_bit: usize, count: usize) {
    cursor.pos = cursor.pos.saturating_add(count);
    if count < cursor.acc_bits as usize {
        // `count < acc_bits <= 64` keeps the shift in range.
        cursor.acc <<= count;
        cursor.acc_bits -= count as u32;
        if cursor.acc_bits >= u32::from(MIN_WINDOW_BITS) {
            return;
        }
    } else {
        cursor.acc_bits = 0;
    }
    cursor_refill(cursor, data, end_bit);
}

/// Cursor form of [`BlockReader::read_bits`].
#[inline(always)]
pub(crate) fn cursor_read_bits(
    cursor: &mut BitCursor,
    data: &[u8],
    end_bit: usize,
    count: u8,
) -> u64 {
    debug_assert!(count <= 64);
    let value = cursor_peek_bits(cursor, data, count);
    cursor_advance(cursor, data, end_bit, count as usize);
    value
}

// The constructor proves that every load for one complete symbol remains in
// the supplied source. Unaligned reads avoid constructing temporary slices in
// the decode loop and are valid on every supported target.
//
// SAFETY (both helpers): callers must keep `byte + size_of::<T>() <=
// data.len()`. Every call site goes through `BlockReader::debug_check_load`,
// which asserts that in debug builds and documents why the constructor
// contract makes it hold in release builds.
#[inline(always)]
unsafe fn load_be_u32(data: &[u8], byte: usize) -> u32 {
    unsafe {
        u32::from_be(std::ptr::read_unaligned(
            data.as_ptr().add(byte) as *const u32
        ))
    }
}

#[inline(always)]
unsafe fn load_be_u64(data: &[u8], byte: usize) -> u64 {
    unsafe {
        u64::from_be(std::ptr::read_unaligned(
            data.as_ptr().add(byte) as *const u64
        ))
    }
}
