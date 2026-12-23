//! Bit access for the RAR4 decode loop.
//!
//! The caller has a logical bit range followed by at least 32 readable bytes. Operations may
//! inspect bytes after the range when peeking ahead, and the caller validates the final position
//! after decoding.
//!
//! Reads are served from a cached 64-bit window rather than one load per bit field. The window
//! is rebuilt whenever it falls below [`MIN_WINDOW_BITS`], so the fields of a match cost one or
//! two loads between them and every peek in between is a register shift.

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

/// Where the decode loop reads. It works on a copy that lives in registers, and writes it back
/// at every exit.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct BitCursor {
    /// The bits at `pos`, left-aligned.
    pub acc: u64,
    /// Valid high bits of `acc`.
    pub acc_bits: u32,
    /// Absolute bit position.
    pub pos: usize,
}

/// Debug-only proof that a `width`-byte load at `byte` stays inside `data`.
///
/// Release builds carry no length compare, because the caller made sure that
/// `ceil(end_bit / 8) + 32 <= data.len()`.
#[inline(always)]
fn debug_check_cursor_load(data: &[u8], byte: usize, width: usize) {
    debug_assert!(
        byte + width <= data.len(),
        "block cursor load of {width} bytes at byte {byte} exceeds {} staged bytes",
        data.len()
    );
}

/// At least 25 bits, the first one on top.
#[inline(always)]
fn cursor_peek_window_u32(cursor: &BitCursor, data: &[u8]) -> u32 {
    let byte = cursor.pos >> 3;
    let offset = (cursor.pos & 7) as u32;
    debug_check_cursor_load(data, byte, 4);
    // SAFETY: the caller's 32 bytes keep `byte + 4` inside `data`.
    let raw = unsafe { load_be_u32(data, byte) };
    raw << offset
}

/// Rebuilds the window, which is empty past the end.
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
    // SAFETY: `pos <= end_bit`, and the caller's 32 bytes keep `byte + 8` inside `data`.
    let raw = unsafe { load_be_u64(data, byte) };
    cursor.acc = raw << offset;
    cursor.acc_bits = 64 - offset;
}

/// All 64 bits, not from the window.
#[inline(always)]
fn cursor_peek_u64_direct(cursor: &BitCursor, data: &[u8]) -> u64 {
    let byte = cursor.pos >> 3;
    let offset = cursor.pos & 7;
    if offset == 0 {
        debug_check_cursor_load(data, byte, 8);
        // SAFETY: as in `cursor_refill`.
        return unsafe { load_be_u64(data, byte) };
    }

    debug_check_cursor_load(data, byte, 9);
    // SAFETY: as in `cursor_refill`.
    let high = unsafe { load_be_u64(data, byte) };
    let low = unsafe { load_be_u64(data, byte + 1) };
    (high << offset) | (low >> (8 - offset))
}

#[inline(always)]
pub(crate) fn cursor_peek_u64(cursor: &BitCursor, data: &[u8]) -> u64 {
    if cursor.acc_bits == 64 {
        return cursor.acc;
    }
    cursor_peek_u64_direct(cursor, data)
}

#[inline(always)]
pub(crate) fn cursor_peek_u16(cursor: &BitCursor, data: &[u8]) -> u16 {
    if cursor.acc_bits >= 16 {
        return (cursor.acc >> 48) as u16;
    }
    (cursor_peek_window_u32(cursor, data) >> 16) as u16
}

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

// Unaligned reads avoid constructing temporary slices in the decode loop.
//
// SAFETY (both): callers must keep `byte + size_of::<T>() <= data.len()`, which
// `debug_check_cursor_load` asserts in debug builds.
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
