//! Huffman table construction and decoding for RAR LZ decompression.
//!
//! RAR5 uses 5 canonical Huffman tables:
//! - `HUFF_BC = 20` — bit-length bootstrap codes (used to decode other tables)
//! - `HUFF_NC = 306` — literal/length codes (256 literals + 50 length codes)
//! - `HUFF_DCB = 64` — RAR5 distance codes
//! - `HUFF_DCX = 80` — RAR7 distance codes
//! - `HUFF_LDC = 16` — lower distance bits codes
//! - `HUFF_RC = 44` — repeating/cached distance codes
//!
//! Decoding uses RAR canonical ordering with two
//! precomputed lookup layers:
//! - Quick table (9-bit lookup) for the most common short codes
//! - Full 15-bit direct lookup for longer codes
//! - No tree pointers — just flat arrays (cache-friendly)

use crate::error::{RarError, RarResult};

use super::bitstream::{BitRead, BitReader};
use super::block_reader::BlockReader;

/// Number of bit-length bootstrap codes.
pub const HUFF_BC: usize = 20;
/// Number of literal/length codes (256 literals + 50 length codes).
pub const HUFF_NC: usize = 306;
/// Number of RAR5 distance codes.
pub const HUFF_DCB: usize = 64;
/// Number of RAR7 distance codes.
pub const HUFF_DCX: usize = 80;
/// Number of lower distance bit codes.
pub const HUFF_LDC: usize = 16;
/// Number of repeating/cached distance codes.
pub const HUFF_RC: usize = 44;

/// Maximum Huffman code length in bits.
const MAX_CODE_LENGTH: usize = 15;

/// Maximum quick decode bits.
const MAX_QUICK_BITS: u8 = 9;

/// Maximum number of symbols across supported Huffman tables.
const MAX_NUM_SYMBOLS: usize = HUFF_NC;

/// Maximum quick decode table size.
const MAX_QUICK_ENTRIES: usize = 1 << MAX_QUICK_BITS;

/// A Huffman decoding table using RAR's sorted-threshold scheme.
#[derive(Clone)]
///
/// Instead of a binary tree, uses left-aligned upper-limit codes per bit
/// length (`decode_len`) and a flat symbol array (`decode_num`). The hot
/// path does a single 16-bit peek + quick table lookup. The slow path
/// scans at most 15 threshold values (fits in one cache line).
pub struct HuffmanTable {
    /// Left-aligned upper limit codes for each bit length.
    /// `decode_len[i]` is the left-aligned (16-bit) upper limit code for
    /// bit length `i`. Codes below `decode_len[i]` have bit length at most `i`.
    decode_len: [u32; 16],

    /// Start position in decode_num for each bit length.
    decode_pos: [u32; 16],

    /// Maps position in code list to alphabet symbol.
    decode_num: [u16; MAX_NUM_SYMBOLS],

    /// Quick lookup: bit length for each quick-decodable prefix.
    quick_len: [u8; MAX_QUICK_ENTRIES],

    /// Quick lookup: alphabet symbol for each quick-decodable prefix.
    quick_num: [u16; MAX_QUICK_ENTRIES],

    /// Number of bits used for quick decode (6 for small tables, 9 for NC).
    quick_bits: u8,

    /// Number of symbols in this table.
    num_symbols: usize,
}

impl HuffmanTable {
    /// Build a Huffman table from an array of bit-lengths.
    ///
    /// `bit_lengths[i]` is the code length for symbol `i`.
    /// A length of 0 means the symbol is not present.
    ///
    /// Builds the RAR decode-length/decode-position tables.
    pub fn build(bit_lengths: &[u8]) -> RarResult<Self> {
        let num_symbols = bit_lengths.len();
        if num_symbols > MAX_NUM_SYMBOLS {
            return Err(RarError::InvalidHuffmanTable);
        }

        let quick_bits = quick_bits_for_size(num_symbols);

        let mut length_count = [0u32; 16];
        for &bl in bit_lengths {
            // MakeDecodeTables counts and fills with the same 4-bit mask
            // (unpack.cpp:255 and :301). Every reader in this crate produces
            // 0..=15, so the mask is an identity here; the assert pins that.
            debug_assert!(bl as usize <= MAX_CODE_LENGTH);
            let bl = bl & 0xF;
            if bl != 0 {
                length_count[bl as usize] += 1;
            }
        }
        length_count[0] = 0;

        if length_count.iter().all(|&count| count == 0) {
            return Ok(Self {
                decode_len: [0; 16],
                decode_pos: [0; 16],
                decode_num: [0; MAX_NUM_SYMBOLS],
                quick_len: [0; MAX_QUICK_ENTRIES],
                quick_num: [0; MAX_QUICK_ENTRIES],
                quick_bits,
                num_symbols,
            });
        }

        let mut decode_len = [0u32; 16];
        let mut decode_pos = [0u32; 16];
        let mut upper_limit: u32 = 0;
        for i in 1..16 {
            upper_limit += length_count[i];
            let left_aligned = upper_limit << (16 - i);
            upper_limit *= 2;
            decode_len[i] = left_aligned;
            decode_pos[i] = decode_pos[i - 1] + length_count[i - 1];
        }

        let mut decode_num = [0u16; MAX_NUM_SYMBOLS];
        let mut copy_pos = decode_pos;
        for (sym, &bl) in bit_lengths.iter().enumerate() {
            let bl = bl & 0xF;
            if bl != 0 {
                let pos = copy_pos[bl as usize] as usize;
                if pos < num_symbols {
                    decode_num[pos] = sym as u16;
                }
                copy_pos[bl as usize] += 1;
            }
        }

        let mut quick_len_table = [0u8; MAX_QUICK_ENTRIES];
        let mut quick_num_table = [0u16; MAX_QUICK_ENTRIES];
        let quick_data_size = 1usize << quick_bits;
        let mut cur_bit_length: usize = 1;
        for code in 0..quick_data_size {
            let bit_field = (code as u32) << (16 - quick_bits);
            while cur_bit_length < decode_len.len() && bit_field >= decode_len[cur_bit_length] {
                cur_bit_length += 1;
            }
            quick_len_table[code] = cur_bit_length as u8;

            let dist = bit_field.wrapping_sub(decode_len[cur_bit_length - 1]);
            let dist = dist >> (16 - cur_bit_length);
            if cur_bit_length < decode_pos.len() {
                let pos = (decode_pos[cur_bit_length] + dist) as usize;
                if pos < num_symbols {
                    quick_num_table[code] = decode_num[pos];
                }
            }
        }

        Ok(Self {
            decode_len,
            decode_pos,
            decode_num,
            quick_len: quick_len_table,
            quick_num: quick_num_table,
            quick_bits,
            num_symbols,
        })
    }

    #[inline(always)]
    fn slow_path_bits(&self, bit_field: u32) -> usize {
        let mut bits = MAX_CODE_LENGTH;
        for i in (self.quick_bits as usize + 1)..MAX_CODE_LENGTH {
            if bit_field < self.decode_len[i] {
                bits = i;
                break;
            }
        }
        bits
    }

    #[inline(always)]
    fn symbol_for_bits(&self, bit_field: u32, bits: usize) -> u16 {
        debug_assert!((1..=MAX_CODE_LENGTH).contains(&bits));
        let dist = bit_field.wrapping_sub(self.decode_len[bits - 1]);
        let dist = dist >> (16 - bits);
        let pos = (self.decode_pos[bits] + dist) as usize;
        // DecodeNumber's damaged-archive clamp (unpackinline.cpp).
        let pos = if pos >= self.num_symbols { 0 } else { pos };
        // `num_symbols <= MAX_NUM_SYMBOLS` is checked in `build`, so this is a
        // no-op; it makes the bound const so the array index check is elided.
        let pos = pos.min(MAX_NUM_SYMBOLS - 1);
        self.decode_num[pos]
    }

    /// Quick-table index for a left-aligned bit field.
    ///
    /// Masked with the const table size so the index bound is provable and the
    /// array checks disappear from the hot path.
    #[inline(always)]
    fn quick_index(&self, bit_field: u32) -> usize {
        ((bit_field >> (16 - self.quick_bits)) as usize) & (MAX_QUICK_ENTRIES - 1)
    }

    /// `DecodeLen[QuickBits]` — the quick-path threshold.
    ///
    /// `quick_bits` is only ever 6 or 9, but the mask makes that bound
    /// provable so this indexed load carries no check either.
    #[inline(always)]
    fn quick_threshold(&self) -> u32 {
        self.decode_len[(self.quick_bits as usize) & 0xF]
    }

    /// Decode the next symbol from the bitstream.
    ///
    /// DecodeNumber-style path: peek 16 left-aligned bits, try quick
    /// table, fall back to linear threshold scan.
    ///
    /// `build` seeds `cur_bit_length` at 1, so every quick entry reachable
    /// through the `decode_len[quick_bits]` test has a non-zero length; the
    /// all-zero table leaves `decode_len[quick_bits]` at 0 and can never pass
    /// that test. The quick path therefore needs no length re-check.
    #[inline(always)]
    pub fn decode<R: BitRead>(&self, reader: &mut R) -> RarResult<u16> {
        // Peek 16 left-aligned bits, or fewer if near end of stream.
        let bit_field = reader.peek_16_left_aligned()?;

        // Quick path: if bit_field is below the threshold for quick_bits length.
        if bit_field < self.quick_threshold() {
            let code = self.quick_index(bit_field);
            reader.consume_bits(self.quick_len[code])?;
            return Ok(self.quick_num[code]);
        }

        let bits = self.slow_path_bits(bit_field);
        reader.consume_bits(bits as u8)?;
        Ok(self.symbol_for_bits(bit_field, bits))
    }

    /// Slice-reader specialization of `DecodeNumber`.
    #[inline(always)]
    pub fn decode_bitreader(&self, reader: &mut BitReader<'_>) -> RarResult<u16> {
        // One refill per symbol; the peek and the addbits below then run
        // entirely out of the accumulator register.
        reader.ensure_bits(16);
        let bit_field = reader.getbits()?;

        if bit_field < self.quick_threshold() {
            let code = self.quick_index(bit_field);
            reader.addbits(self.quick_len[code])?;
            return Ok(self.quick_num[code]);
        }

        let bits = self.slow_path_bits(bit_field);
        reader.addbits(bits as u8)?;
        Ok(self.symbol_for_bits(bit_field, bits))
    }

    /// Whether `bit_field` would take the quick path (diagnostics only).
    ///
    /// Equivalent to the quick-path test in the decoders: a reachable quick
    /// entry always has a non-zero length, so the threshold test alone decides.
    #[inline(always)]
    pub(super) fn is_quick_code(&self, bit_field: u32) -> bool {
        bit_field < self.quick_threshold()
    }

    #[inline(always)]
    pub(super) fn decode_block_reader(&self, reader: &mut BlockReader<'_>) -> (u16, bool) {
        let bit_field = u32::from(reader.peek_u16()) & 0xfffe;

        if bit_field < self.quick_threshold() {
            let code = self.quick_index(bit_field);
            reader.advance(self.quick_len[code] as usize);
            return (self.quick_num[code], true);
        }

        let bits = self.slow_path_bits(bit_field);
        reader.advance(bits);
        (self.symbol_for_bits(bit_field, bits), false)
    }

    /// Register-cursor specialization of [`Self::decode_block_reader`].
    ///
    /// Keep in lockstep with `decode_block_reader`: identical peek mask,
    /// identical quick-path threshold test, identical slow-path scan and
    /// identical advance widths. The only difference is where the bit cursor
    /// lives — a caller-owned [`BitCursor`](super::block_reader::BitCursor)
    /// copy plus its slice and logical end, instead of the reader's in-memory
    /// fields. It exists here, rather than in the decode loop, only because
    /// this table's lookup state is private to this module.
    #[inline(always)]
    pub(crate) fn decode_cursor(
        &self,
        cursor: &mut super::block_reader::BitCursor,
        data: &[u8],
        end_bit: usize,
    ) -> (u16, bool) {
        let bit_field = u32::from(super::block_reader::cursor_peek_u16(cursor, data)) & 0xfffe;

        if bit_field < self.quick_threshold() {
            let code = self.quick_index(bit_field);
            super::block_reader::cursor_advance(
                cursor,
                data,
                end_bit,
                self.quick_len[code] as usize,
            );
            return (self.quick_num[code], true);
        }

        let bits = self.slow_path_bits(bit_field);
        super::block_reader::cursor_advance(cursor, data, end_bit, bits);
        (self.symbol_for_bits(bit_field, bits), false)
    }
}

#[inline(always)]
fn quick_bits_for_size(num_symbols: usize) -> u8 {
    match num_symbols {
        306 | 299 | 298 => MAX_QUICK_BITS,
        _ if MAX_QUICK_BITS > 3 => MAX_QUICK_BITS - 3,
        _ => 0,
    }
}

pub(crate) fn total_symbols(extra_dist: bool) -> usize {
    HUFF_NC + if extra_dist { HUFF_DCX } else { HUFF_DCB } + HUFF_LDC + HUFF_RC
}

fn build_tables_from_combined_lengths(
    all_lengths: &[u8],
    extra_dist: bool,
) -> RarResult<(HuffmanTable, HuffmanTable, HuffmanTable, HuffmanTable)> {
    let mut offset = 0;
    let nc_table = HuffmanTable::build(&all_lengths[offset..offset + HUFF_NC])?;
    offset += HUFF_NC;
    let dc_symbols = if extra_dist { HUFF_DCX } else { HUFF_DCB };
    let dc_table = HuffmanTable::build(&all_lengths[offset..offset + dc_symbols])?;
    offset += dc_symbols;
    let ldc_table = HuffmanTable::build(&all_lengths[offset..offset + HUFF_LDC])?;
    offset += HUFF_LDC;
    let rc_table = HuffmanTable::build(&all_lengths[offset..offset + HUFF_RC])?;

    Ok((nc_table, dc_table, ldc_table, rc_table))
}

/// Read the 5 Huffman tables from the bitstream (called at the start of an LZ block
/// when table_present is set).
///
/// `prev_lengths` carries code lengths across blocks for delta encoding.
/// On first call, pass a zero-initialized vec of length `HUFF_NC + HUFF_DC + HUFF_LDC + HUFF_RC`.
///
/// Returns (nc_table, dc_table, ldc_table, rc_table).
pub fn read_tables<R: BitRead>(
    reader: &mut R,
    prev_lengths: &mut [u8],
    extra_dist: bool,
) -> RarResult<(HuffmanTable, HuffmanTable, HuffmanTable, HuffmanTable)> {
    let mut bc_lengths = [0u8; HUFF_BC];
    let mut i = 0;
    while i < HUFF_BC {
        let length = reader.read_bits(4)? as u8;
        if length == 15 {
            let mut zero_count = reader.read_bits(4)? as usize;
            if zero_count == 0 {
                bc_lengths[i] = 15;
            } else {
                zero_count += 2;
                while zero_count > 0 && i < HUFF_BC {
                    bc_lengths[i] = 0;
                    i += 1;
                    zero_count -= 1;
                }
                continue;
            }
        } else {
            bc_lengths[i] = length;
        }
        i += 1;
    }
    let bc_table = HuffmanTable::build(&bc_lengths)?;

    let total_symbols = total_symbols(extra_dist);
    let all_lengths = prev_lengths;
    let mut i = 0;

    while i < total_symbols {
        if reader.bits_remaining() == 0 {
            // Fail the whole table read when input runs out mid-table; building
            // from a partial array would leak stale lengths from the previous
            // block's tables.
            return Err(RarError::CorruptArchive {
                detail: format!("RAR5 Huffman table truncated: {i} of {total_symbols} lengths"),
            });
        }

        let sym = bc_table.decode(reader)? as usize;

        if sym < 16 {
            all_lengths[i] = sym as u8;
            i += 1;
        } else if sym < 18 {
            let count = if sym == 16 {
                reader.read_bits(3)? as usize + 3
            } else {
                reader.read_bits(7)? as usize + 11
            };
            if i == 0 {
                return Err(RarError::CorruptArchive {
                    detail: "RAR5 table repeat used at index zero".into(),
                });
            }
            let value = all_lengths[i - 1];
            for _ in 0..count {
                if i >= total_symbols {
                    break;
                }
                all_lengths[i] = value;
                i += 1;
            }
        } else {
            let count = if sym == 18 {
                reader.read_bits(3)? as usize + 3
            } else {
                reader.read_bits(7)? as usize + 11
            };
            for _ in 0..count {
                if i >= total_symbols {
                    break;
                }
                all_lengths[i] = 0;
                i += 1;
            }
        }
    }

    build_tables_from_combined_lengths(all_lengths, extra_dist)
}

pub fn read_tables_bitreader(
    reader: &mut BitReader<'_>,
    prev_lengths: &mut [u8],
    extra_dist: bool,
) -> RarResult<(HuffmanTable, HuffmanTable, HuffmanTable, HuffmanTable)> {
    let mut bc_lengths = [0u8; HUFF_BC];
    let mut i = 0usize;
    while i < HUFF_BC {
        // `getbits()` clears the LSB (the DecodeNumber shape); these are raw
        // fixed-width fields, so use the faithful `fgetbits` analogue instead.
        reader.ensure_bits(16);
        let length = (reader.peek_16_raw()? >> 12) as u8;
        reader.addbits(4)?;
        if length == 15 {
            reader.ensure_bits(16);
            let mut zero_count = (reader.peek_16_raw()? >> 12) as usize;
            reader.addbits(4)?;
            if zero_count == 0 {
                bc_lengths[i] = 15;
            } else {
                zero_count += 2;
                while zero_count > 0 && i < HUFF_BC {
                    bc_lengths[i] = 0;
                    i += 1;
                    zero_count -= 1;
                }
                continue;
            }
        } else {
            bc_lengths[i] = length;
        }
        i += 1;
    }

    let bc_table = HuffmanTable::build(&bc_lengths)?;
    let total_symbols = total_symbols(extra_dist);
    let all_lengths = prev_lengths;
    let mut i = 0usize;

    while i < total_symbols {
        if !reader.has_bits() {
            return Err(RarError::CorruptArchive {
                detail: format!("RAR5 Huffman table truncated: {i} of {total_symbols} lengths"),
            });
        }

        let number = bc_table.decode_bitreader(reader)? as usize;
        if number < 16 {
            all_lengths[i] = number as u8;
            i += 1;
        } else if number < 18 {
            reader.ensure_bits(16);
            let count = if number == 16 {
                ((reader.peek_16_raw()? >> 13) as usize) + 3
            } else {
                ((reader.peek_16_raw()? >> 9) as usize) + 11
            };
            reader.addbits(if number == 16 { 3 } else { 7 })?;
            if i == 0 {
                return Err(RarError::CorruptArchive {
                    detail: "RAR5 table repeat used at index zero".into(),
                });
            }
            let value = all_lengths[i - 1];
            for _ in 0..count {
                if i >= total_symbols {
                    break;
                }
                all_lengths[i] = value;
                i += 1;
            }
        } else {
            reader.ensure_bits(16);
            let count = if number == 18 {
                ((reader.peek_16_raw()? >> 13) as usize) + 3
            } else {
                ((reader.peek_16_raw()? >> 9) as usize) + 11
            };
            reader.addbits(if number == 18 { 3 } else { 7 })?;
            for _ in 0..count {
                if i >= total_symbols {
                    break;
                }
                all_lengths[i] = 0;
                i += 1;
            }
        }
    }

    build_tables_from_combined_lengths(all_lengths, extra_dist)
}
