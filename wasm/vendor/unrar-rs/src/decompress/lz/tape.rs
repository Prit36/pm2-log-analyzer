//! RAR5 blocks as operation tapes.
//!
//! Reading a block's Huffman codes needs nothing from the output before it, so a
//! [`Tape`] can be decoded anywhere and in any order. Only applying the tapes to the
//! dictionary has to happen in order, and that is a loop of plain copies.
//!
//! The distance cache and the last match length do carry over from block to block. A tape
//! names the ones it does not know by their position ([`UNKNOWN`]), and ends with the state
//! it leaves, so applying never has to shuffle them.

use crate::error::{RarError, RarResult};

use super::NUM_LENGTH_SLOTS;
use super::huffman::{HUFF_DCB, HUFF_DCX, HUFF_LDC, HUFF_NC, HUFF_RC};

/// Readable bytes of any value that must follow a block in its buffer.
pub const LOOKAHEAD_BYTES: usize = 32;

/// Compressed bits of the longest tape, which bounds its memory for any input.
pub(super) const MAX_TAPE_BITS: usize = 128 * 1024 * 8;

/// Bits decoded between two checks for room on the tape.
const CHUNK_BITS: usize = 32 * 1024;

/// Literal bytes that may be read past a run, as the apply loop copies 16 at a time.
const LITERAL_PADDING: usize = 16;

/// Distances from here on stand for the entries of the distance cache from before the tape.
/// No dictionary is that large, see [`crate::limits::MAX_DICT_SIZE`].
pub(super) const UNKNOWN: u32 = 0xFFFF_FFF0;
const UNKNOWN_CACHE: u128 = 0xFFFF_FFF3_FFFF_FFF2_FFFF_FFF1_FFFF_FFF0;
/// The last match length from before the tape.
pub(super) const UNKNOWN_LENGTH: u32 = u32::MAX;

/// Operations with distance 0, which no match has; the length says which one.
///
/// No action after the literals: a run longer than one operation holds.
pub(super) const LITERALS: usize = 0;
/// A filter: `[type | channels << 8, block length], [block start, 0]` follow.
pub(super) const FILTER: usize = 1;
/// Repeats the last match, which was before the tape.
pub(super) const REPEAT: usize = 2;
/// The end of the tape: the distance cache and `[last length, 0]` follow in three operations.
pub(super) const END: usize = 3;

/// Maximum accepted filter block size.
const MAX_FILTER_BLOCK_SIZE: u32 = 0x400000;

/// `lits | length << 16` and the distance: copy the next `lits` literal bytes, then `length`
/// bytes from `distance` back.
pub(super) type Op = [u32; 2];

/// Decoded operations and the literal bytes they copy.
pub struct Tape {
    ops: Vec<Op>,
    literals: Vec<u8>,
    /// Literals from here on belong to the next operation.
    pending: usize,
    /// The four last distances, the latest in the low bits.
    cache: u128,
    last_length: u32,
}

impl Default for Tape {
    fn default() -> Self {
        Self {
            ops: Vec::new(),
            literals: Vec::new(),
            pending: 0,
            cache: UNKNOWN_CACHE,
            last_length: UNKNOWN_LENGTH,
        }
    }
}

impl Tape {
    pub(super) fn clear(&mut self) {
        self.ops.clear();
        self.literals.clear();
        self.pending = 0;
        self.cache = UNKNOWN_CACHE;
        self.last_length = UNKNOWN_LENGTH;
    }

    pub(super) fn ops(&self) -> &[Op] {
        &self.ops
    }

    pub(super) fn literals(&self) -> &[u8] {
        &self.literals
    }

    /// Ends the tape with the literals no operation took and the state it leaves.
    pub(super) fn finish(&mut self) {
        let mut lits = self.literals.len() - self.pending;
        while lits > 0xFFFF {
            self.ops.push([0xFFFF | (LITERALS as u32) << 16, 0]);
            lits -= 0xFFFF;
        }
        let cache = self.cache;
        self.ops.extend_from_slice(&[
            [lits as u32 | (END as u32) << 16, 0],
            [cache as u32, (cache >> 32) as u32],
            [(cache >> 64) as u32, (cache >> 96) as u32],
            [self.last_length, 0],
        ]);
        self.literals
            .resize(self.literals.len() + LITERAL_PADDING, 0);
        self.pending = self.literals.len();
    }
}

/// Canonical codes. `R` bits look up an entry directly; longer codes are searched by length.
///
/// An entry's low four bits are its code length, which is never 0.
#[derive(Clone)]
struct Codes<const R: usize, const N: usize> {
    direct: [u32; N],
    /// The first 16-bit code above those of each length.
    limit: [u32; 16],
    /// Where the codes of each length start in `sorted`.
    first: [u32; 16],
    /// Entries in code order, then symbol 0 for the codes that damaged lengths leave open.
    sorted: [u32; HUFF_NC],
    /// How many symbols there are, with or without a code.
    symbols: usize,
}

impl<const R: usize, const N: usize> Codes<R, N> {
    const EMPTY: Self = Self {
        direct: [0; N],
        limit: [0; 16],
        first: [0; 16],
        sorted: [1; HUFF_NC],
        symbols: 0,
    };

    fn build(&mut self, lengths: &[u8], entry: impl Fn(usize) -> u32) {
        const { assert!(N == 1 << R) };
        let mut count = [0u32; 16];
        for &length in lengths {
            count[usize::from(length & 15)] += 1;
        }
        count[0] = 0;
        let mut code = 0u32;
        let mut position = 0u32;
        for length in 1..16 {
            self.first[length] = position;
            position += count[length];
            code += count[length];
            self.limit[length] = code << (16 - length);
            code <<= 1;
        }
        // The table may be reused: nothing of the last one may stay.
        self.symbols = lengths.len();
        self.sorted.fill(entry(0));
        let mut next = self.first;
        for (symbol, &length) in lengths.iter().enumerate() {
            let length = usize::from(length & 15);
            if length != 0 {
                self.sorted[next[length] as usize] = entry(symbol) | length as u32;
                next[length] += 1;
            }
        }
        let mut filled = 0;
        let mut index = 0;
        for (length, &count) in count.iter().enumerate().take(R + 1).skip(1) {
            let span = 1 << (R - length);
            for _ in 0..count {
                // Damaged lengths may ask for more codes than there are.
                let end = (filled + span).min(N);
                self.direct[filled..end].fill(self.sorted[index]);
                filled = end;
                index += 1;
            }
        }
        self.direct[filled..].fill(0);
    }

    /// The entry of the code at the top of `window`.
    #[inline(always)]
    fn get(&self, window: u64) -> u32 {
        let entry = self.direct[(window >> (64 - R)) as usize & (N - 1)];
        if entry != 0 {
            entry
        } else {
            self.search(window)
        }
    }

    #[cold]
    #[inline(never)]
    fn search(&self, window: u64) -> u32 {
        let code = (window >> 48) as u32;
        let mut length = R + 1;
        while length < 15 && code >= self.limit[length] {
            length += 1;
        }
        let offset = code.wrapping_sub(self.limit[length - 1]) >> (16 - length);
        let index = self.first[length].wrapping_add(offset) as usize;
        let index = if index < self.symbols { index } else { 0 };
        self.sorted[index] & !15 | length as u32
    }
}

/// A literal: its byte is in bits 8 to 15.
const LITERAL: u32 = 1 << 31;
/// A match: the length's extra bit count is in bits 4 to 7, its base from bit 12.
const MATCH: u32 = 1 << 30;
/// Other symbols are in the bits from 12.
const SYMBOL_SHIFT: u32 = 12;

fn main_entry(symbol: usize) -> u32 {
    match symbol {
        0..256 => LITERAL | (symbol as u32) << 8,
        256..262 => (symbol as u32) << SYMBOL_SHIFT,
        _ => MATCH | length_entry(symbol - 262),
    }
}

/// Base length and extra bits of a length slot.
fn length_entry(slot: usize) -> u32 {
    debug_assert!(slot < NUM_LENGTH_SLOTS);
    if slot < 8 {
        (2 + slot as u32) << SYMBOL_SHIFT
    } else {
        let extra = slot as u32 / 4 - 1;
        (2 + ((4 | slot as u32 & 3) << extra)) << SYMBOL_SHIFT | extra << 4
    }
}

fn symbol_entry(symbol: usize) -> u32 {
    (symbol as u32) << 4
}

/// The distance's last bits come right after its slot instead of from the low-bits code.
const NEAR: u64 = 1 << 16;

/// A distance slot: code length in the low four bits, the count of extra bits that come
/// before the low-bits code (or, for [`NEAR`] slots, all of them) in six more, what the
/// distance adds to the match length from bit 12, and the smallest distance from bit 32.
fn distance_entry(slot: usize) -> u64 {
    if slot < 4 {
        return (slot as u64 + 1) << 32 | NEAR;
    }
    let bits = (slot as u64 >> 1) - 1;
    let base = ((2 | slot as u64 & 1) << bits) + 1;
    let longer = u64::from(base > 0x100) + u64::from(base > 0x2000) + u64::from(base > 0x40000);
    // Distances above the largest dictionary only have to stay above it.
    let entry = base.min(u32::MAX.into()) << 32 | longer << 12;
    if bits < 4 {
        entry | NEAR | bits << 4
    } else {
        entry | (bits - 4) << 4
    }
}

const DISTANCE_BITS: usize = 9;

/// The Huffman codes of a block.
#[derive(Clone)]
pub(super) struct Tables {
    main: Codes<11, 2048>,
    slots: Codes<DISTANCE_BITS, 512>,
    /// `slots.direct` with everything a slot means.
    distances: [u64; 512],
    low: Codes<8, 256>,
    repeat: Codes<8, 256>,
}

impl Tables {
    pub(super) fn new() -> Box<Self> {
        Box::new(Self {
            main: Codes::EMPTY,
            slots: Codes::EMPTY,
            distances: [0; 512],
            low: Codes::EMPTY,
            repeat: Codes::EMPTY,
        })
    }

    /// Reads the tables at bit `position`, which moves behind them.
    pub(super) fn read(
        &mut self,
        input: &[u8],
        position: &mut usize,
        end: usize,
        extra_dist: bool,
    ) -> RarResult<()> {
        let mut bits = Bits::new(input, *position, end)?;
        let mut code_lengths = [0u8; 20];
        let mut index = 0;
        while index < code_lengths.len() {
            let length = bits.take(4) as u8;
            if length == 15 {
                let zeros = bits.take(4) as usize;
                if zeros != 0 {
                    index += zeros + 2;
                    continue;
                }
            }
            code_lengths[index] = length;
            index += 1;
        }
        let mut codes = Codes::<8, 256>::EMPTY;
        codes.build(&code_lengths, symbol_entry);

        let distances = if extra_dist { HUFF_DCX } else { HUFF_DCB };
        let mut lengths = [0u8; HUFF_NC + HUFF_DCX + HUFF_LDC + HUFF_RC];
        let count = HUFF_NC + distances + HUFF_LDC + HUFF_RC;
        let mut index = 0;
        while index < count {
            if bits.position >= end {
                return Err(corrupt("RAR5 Huffman tables exceed block payload"));
            }
            let entry = codes.get(bits.peek());
            bits.position += (entry & 15) as usize;
            let symbol = entry >> 4;
            if symbol < 16 {
                lengths[index] = symbol as u8;
                index += 1;
                continue;
            }
            let run = if symbol & 1 == 0 {
                bits.take(3) + 3
            } else {
                bits.take(7) + 11
            };
            let value = if symbol >= 18 {
                0
            } else if index > 0 {
                lengths[index - 1]
            } else {
                return Err(corrupt("RAR5 table repeat used at index zero"));
            };
            let to = (index + run as usize).min(count);
            lengths[index..to].fill(value);
            index = to;
        }
        if bits.position > end {
            return Err(corrupt("RAR5 Huffman tables exceed block payload"));
        }
        *position = bits.position;

        let (main, rest) = lengths[..count].split_at(HUFF_NC);
        let (slots, rest) = rest.split_at(distances);
        let (low, repeat) = rest.split_at(HUFF_LDC);
        self.main.build(main, main_entry);
        self.slots.build(slots, symbol_entry);
        self.low.build(low, symbol_entry);
        self.repeat.build(repeat, length_entry);
        for (distance, &slot) in self.distances.iter_mut().zip(&self.slots.direct) {
            *distance = if slot == 0 { 0 } else { full_slot(slot) };
        }
        Ok(())
    }

    #[cold]
    #[inline(never)]
    fn search_distance(&self, window: u64) -> u64 {
        full_slot(self.slots.search(window))
    }
}

fn full_slot(entry: u32) -> u64 {
    distance_entry((entry >> 4) as usize) | u64::from(entry & 15)
}

/// At least 57 bits from bit `position` on, the first one on top.
///
/// # Safety
///
/// The 8 bytes from `position / 8` on must be readable.
#[inline(always)]
unsafe fn load(data: *const u8, position: usize) -> u64 {
    // SAFETY: the caller's.
    let bytes = unsafe { data.add(position >> 3) };
    #[cfg(target_family = "wasm")]
    // SAFETY: the same bytes. A shuffle is one instruction, where swapping bytes takes a dozen.
    let word = unsafe {
        use std::arch::wasm32::{i8x16_shuffle, u64x2_extract_lane, v128_load64_zero};
        let word = v128_load64_zero(bytes.cast());
        u64x2_extract_lane::<0>(i8x16_shuffle::<
            7,
            6,
            5,
            4,
            3,
            2,
            1,
            0,
            8,
            9,
            10,
            11,
            12,
            13,
            14,
            15,
        >(word, word))
    };
    #[cfg(not(target_family = "wasm"))]
    // SAFETY: the same bytes.
    let word = u64::from_be_bytes(unsafe { bytes.cast::<[u8; 8]>().read_unaligned() });
    word << (position & 7)
}

/// The top `count` bits, at most 63.
#[inline(always)]
fn top(window: u64, count: u32) -> u64 {
    window >> 1 >> (63 - count & 63)
}

/// Reads bits of a block that lies in its buffer with [`LOOKAHEAD_BYTES`] behind it.
struct Bits<'a> {
    input: &'a [u8],
    position: usize,
}

impl<'a> Bits<'a> {
    fn new(input: &'a [u8], position: usize, end: usize) -> RarResult<Self> {
        if position > end || input.len() < end.div_ceil(8) + LOOKAHEAD_BYTES {
            return Err(corrupt("RAR5 block exceeds its buffer"));
        }
        Ok(Self { input, position })
    }

    fn peek(&self) -> u64 {
        let at = (self.position >> 3).min(self.input.len() - 8);
        // SAFETY: a buffer has at least the lookahead, and `at` leaves 8 bytes of it.
        unsafe { load(self.input[at..].as_ptr(), self.position & 7) }
    }

    fn take(&mut self, count: u32) -> u32 {
        let value = top(self.peek(), count) as u32;
        self.position += count as usize;
        value
    }

    /// A number of one to four bytes, the lowest first.
    fn filter_number(&mut self) -> u32 {
        let bytes = self.take(2) + 1;
        (0..bytes).map(|index| self.take(8) << (index * 8)).sum()
    }
}

/// Appends the operations of a block's payload from bit `position` on, which moves behind
/// them: up to `end`, where the block ends, or [`MAX_TAPE_BITS`] of a longer one.
pub(super) fn decode(
    tables: &Tables,
    input: &[u8],
    position: &mut usize,
    end: usize,
    tape: &mut Tape,
) -> RarResult<()> {
    let mut at = Bits::new(input, *position, end)?.position;
    let limit = end.min(at + MAX_TAPE_BITS);
    while at < limit {
        let stop = limit.min(at + CHUNK_BITS);
        // Every operation and every literal takes a bit or more; the last one may pass `stop`.
        // A run that began earlier may take several operations.
        let run = tape.literals.len() - tape.pending + CHUNK_BITS;
        tape.ops.reserve(stop - at + run / 0xFFFF + 8);
        tape.literals.reserve(stop - at + 2);
        // SAFETY: `Bits::new` checked the input up to `end` and the lookahead behind it.
        at = unsafe { decode_chunk(tables, input, at, stop, tape) };
    }
    if at > end {
        return Err(RarError::CorruptArchive {
            detail: format!("block ended at bit {at}, past its end {end}"),
        });
    }
    *position = at;
    Ok(())
}

/// Decodes symbols until one ends at or behind `stop` and returns where.
///
/// # Safety
///
/// `input` holds [`LOOKAHEAD_BYTES`] after bit `stop`: a symbol takes 80 bits at most, a filter
/// 91, and each load reads 8 bytes. `tape` has room for an operation per bit, one per 0xFFFF
/// literals of a run and 8 more, and for two more literals than there are bits.
unsafe fn decode_chunk(
    tables: &Tables,
    input: &[u8],
    mut position: usize,
    stop: usize,
    tape: &mut Tape,
) -> usize {
    let data = input.as_ptr();
    let Tape {
        ops,
        literals,
        pending,
        cache: tape_cache,
        last_length: tape_length,
    } = tape;
    let (mut cache_0, mut cache_1, mut cache_2, mut cache_3) = (
        *tape_cache as u32,
        (*tape_cache >> 32) as u32,
        (*tape_cache >> 64) as u32,
        (*tape_cache >> 96) as u32,
    );
    let mut last_length = *tape_length;
    let first_op = ops.as_mut_ptr();
    let first_literal = literals.as_mut_ptr();
    // SAFETY: both stay within the reserved room, as every step takes a bit or more.
    unsafe {
        let mut op = first_op.add(ops.len());
        let mut literal = first_literal.add(literals.len());
        let mut run = first_literal.add(*pending);
        while position < stop {
            let loaded = position;
            let mut window = load(data, position);
            let mut entry = tables.main.get(window);
            if entry & LITERAL != 0 {
                literal.write((entry >> 8) as u8);
                literal = literal.add(1);
                position += (entry & 15) as usize;
                if position >= stop {
                    break;
                }
                window <<= entry & 15;
                entry = tables.main.get(window);
                if entry & LITERAL != 0 {
                    literal.write((entry >> 8) as u8);
                    literal = literal.add(1);
                    position += (entry & 15) as usize;
                    continue;
                }
            }
            position += (entry & 15) as usize;
            window <<= entry & 15;
            let mut lits = literal.offset_from(run) as usize as u32;
            run = literal;
            while lits > 0xFFFF {
                op.write([0xFFFF | (LITERALS as u32) << 16, 0]);
                op = op.add(1);
                lits -= 0xFFFF;
            }

            let extra = entry >> 4 & 15;
            if entry & MATCH != 0 {
                // Both codes, 15 bits of a literal before them and 9 extra bits fit the window.
                let mut length = (entry & !MATCH) >> SYMBOL_SHIFT;
                length += top(window, extra) as u32;
                window <<= extra;
                let mut slot = tables.distances[(window >> (64 - DISTANCE_BITS)) as usize];
                if slot == 0 {
                    slot = tables.search_distance(window);
                }
                window <<= slot & 15;
                position += (extra + (slot as u32 & 15)) as usize;
                let extra = slot as u32 >> 4 & 63;
                if position + extra as usize + 15 > loaded + 57 {
                    window = load(data, position);
                }
                position += extra as usize;
                let mut distance = slot >> 32;
                if slot & NEAR != 0 {
                    distance += top(window, extra);
                } else {
                    distance += top(window, extra) << 4;
                    let low = tables.low.get(window << extra);
                    distance += u64::from(low >> 4);
                    position += (low & 15) as usize;
                }
                length += slot as u32 >> 12 & 3;
                let distance = distance.min(u64::from(UNKNOWN - 1)) as u32;
                op.write([lits | length << 16, distance]);
                op = op.add(1);
                cache_3 = cache_2;
                cache_2 = cache_1;
                cache_1 = cache_0;
                cache_0 = distance;
                last_length = length;
                continue;
            }

            let symbol = entry >> SYMBOL_SHIFT;
            if symbol > 257 {
                let entry = tables.repeat.get(window);
                window <<= entry & 15;
                let extra = entry >> 4 & 15;
                let length = (entry >> SYMBOL_SHIFT) + top(window, extra) as u32;
                position += ((entry & 15) + extra) as usize;
                // Moves the distance to the front of the cache.
                let distance = match symbol - 258 {
                    0 => cache_0,
                    1 => {
                        let d = cache_1;
                        cache_1 = cache_0;
                        cache_0 = d;
                        d
                    }
                    2 => {
                        let d = cache_2;
                        cache_2 = cache_1;
                        cache_1 = cache_0;
                        cache_0 = d;
                        d
                    }
                    _ => {
                        let d = cache_3;
                        cache_3 = cache_2;
                        cache_2 = cache_1;
                        cache_1 = cache_0;
                        cache_0 = d;
                        d
                    }
                };
                op.write([lits | length << 16, distance]);
                op = op.add(1);
                last_length = length;
            } else if symbol == 257 {
                let repeat = if last_length == UNKNOWN_LENGTH {
                    [lits | (REPEAT as u32) << 16, 0]
                } else {
                    [lits | last_length << 16, cache_0]
                };
                op.write(repeat);
                op = op.add(1);
            } else {
                let mut bits = Bits { input, position };
                let block_start = bits.filter_number();
                let block_length = bits.filter_number();
                let filter = bits.take(3);
                let channels = if filter == 0 { bits.take(5) + 1 } else { 0 };
                position = bits.position;
                let block_length = if block_length > MAX_FILTER_BLOCK_SIZE {
                    0
                } else {
                    block_length
                };
                op.write([lits | (FILTER as u32) << 16, 0]);
                op.add(1).write([filter | channels << 8, block_length]);
                op.add(2).write([block_start, 0]);
                op = op.add(3);
            }
        }
        ops.set_len(op.offset_from(first_op) as usize);
        literals.set_len(literal.offset_from(first_literal) as usize);
        *pending = run.offset_from(first_literal) as usize;
    }
    *tape_cache = u128::from(cache_0)
        | u128::from(cache_1) << 32
        | u128::from(cache_2) << 64
        | u128::from(cache_3) << 96;
    *tape_length = last_length;
    position
}

/// One compressed block: its payload, with the tables if it has some.
#[derive(Clone, Copy)]
pub(super) struct Block {
    /// Bit where the payload starts; the header before it is a whole number of bytes.
    pub start: usize,
    /// Bit where the payload ends.
    pub end: usize,
    pub has_tables: bool,
    pub is_last: bool,
}

/// What a buffer holds at a block boundary.
pub(super) enum Scan {
    Block(Block),
    /// Not all of a block: with these bytes from the boundary on, the buffer would hold more.
    Incomplete(usize),
}

/// Reads the block header at byte `at`.
pub(super) fn scan_block(input: &[u8], at: usize) -> RarResult<Scan> {
    let Some(&[flags, checksum]) = input[at..].first_chunk() else {
        return Ok(Scan::Incomplete(2));
    };
    let size_bytes = usize::from(flags >> 3 & 3) + 1;
    if size_bytes == 4 {
        return Err(corrupt("RAR5 block header: invalid size byte count"));
    }
    let Some(size) = input[at + 2..].get(..size_bytes) else {
        return Ok(Scan::Incomplete(2 + size_bytes));
    };
    if size
        .iter()
        .fold(0x5A ^ flags ^ checksum, |sum, byte| sum ^ byte)
        != 0
    {
        return Err(corrupt("RAR5 block header checksum mismatch"));
    }
    let size = size
        .iter()
        .rev()
        .fold(0, |size, &byte| size << 8 | usize::from(byte));
    let start = at + 2 + size_bytes;
    if input.len() < start + size {
        return Ok(Scan::Incomplete(2 + size_bytes + size));
    }
    // The last byte of the payload holds one to eight bits of it.
    let bits = if size == 0 {
        0
    } else {
        (size - 1) * 8 + usize::from(flags & 7) + 1
    };
    Ok(Scan::Block(Block {
        start: start * 8,
        end: start * 8 + bits,
        has_tables: flags & 0x80 != 0,
        is_last: flags & 0x40 != 0,
    }))
}

#[cold]
pub(super) fn corrupt(detail: &str) -> RarError {
    RarError::CorruptArchive {
        detail: detail.into(),
    }
}
