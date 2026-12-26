//! Byte scanning, hashing and checksums shared by all cores: AVX2 or SSE2 natively, SIMD128
//! in Wasm.

mod copy;
mod crc;
mod hash;
mod lines;
mod search;

pub use copy::{COPY_SLACK, copy_match, shuffle};
pub use crc::{crc32, crc32_combine, crc64};
pub use hash::{HashMap, HashSet, hash_bytes, portable_hash};
pub use lines::CutLine;
pub use search::{Needle, find, find_byte, rfind_byte};

// SAFETY for this module: SSE2 is part of x86-64, and the load stays inside its array and
// needs no alignment.
#[cfg(target_arch = "x86_64")]
mod lanes {
    use std::arch::x86_64::*;

    pub type Half = __m128i;

    #[inline(always)]
    pub fn load(bytes: &[u8; 16]) -> Half {
        unsafe { _mm_loadu_si128(bytes.as_ptr().cast()) }
    }

    #[inline(always)]
    pub fn splat(byte: u8) -> Half {
        unsafe { _mm_set1_epi8(byte as i8) }
    }

    /// Which bytes lie in `low..=low + span`.
    #[inline(always)]
    pub fn within(bytes: Half, low: Half, span: Half) -> u16 {
        unsafe {
            let offset = _mm_sub_epi8(bytes, low);
            equal(_mm_min_epu8(offset, span), offset)
        }
    }

    #[inline(always)]
    pub fn equal(bytes: Half, wanted: Half) -> u16 {
        unsafe { _mm_movemask_epi8(_mm_cmpeq_epi8(bytes, wanted)) as u16 }
    }

    /// Which bytes are one of `wanted`.
    #[inline(always)]
    pub fn equal_any<const N: usize>(bytes: Half, wanted: [u8; N]) -> u16 {
        unsafe {
            let found = wanted.iter().fold(_mm_setzero_si128(), |found, &byte| {
                _mm_or_si128(found, _mm_cmpeq_epi8(bytes, splat(byte)))
            });
            _mm_movemask_epi8(found) as u16
        }
    }

    /// Whether any of 128 bytes equals `wanted`.
    #[cfg(not(target_feature = "avx2"))]
    #[inline(always)]
    pub fn has_byte(bytes: &[u8; 128], wanted: u8) -> bool {
        let parts = bytes.as_chunks().0.iter();
        let found = parts.fold(splat(0), |found, part| unsafe {
            _mm_or_si128(found, _mm_cmpeq_epi8(load(part), splat(wanted)))
        });
        unsafe { _mm_movemask_epi8(found) != 0 }
    }
}

#[cfg(target_arch = "wasm32")]
mod lanes {
    use std::arch::wasm32::*;

    pub type Half = v128;

    #[inline(always)]
    pub fn load(bytes: &[u8; 16]) -> Half {
        // SAFETY: the load stays inside the array and needs no alignment.
        unsafe { v128_load(bytes.as_ptr().cast()) }
    }

    #[inline(always)]
    pub fn splat(byte: u8) -> Half {
        u8x16_splat(byte)
    }

    /// Which bytes lie in `low..=low + span`.
    #[inline(always)]
    pub fn within(bytes: Half, low: Half, span: Half) -> u16 {
        i8x16_bitmask(u8x16_le(u8x16_sub(bytes, low), span))
    }

    #[inline(always)]
    pub fn equal(bytes: Half, wanted: Half) -> u16 {
        i8x16_bitmask(u8x16_eq(bytes, wanted))
    }

    /// Which bytes are one of `wanted`.
    #[inline(always)]
    pub fn equal_any<const N: usize>(bytes: Half, wanted: [u8; N]) -> u16 {
        let found = wanted.iter().fold(splat(0), |found, &byte| {
            v128_or(found, u8x16_eq(bytes, splat(byte)))
        });
        i8x16_bitmask(found)
    }

    /// Whether any of 128 bytes equals `wanted`.
    #[inline(always)]
    pub fn has_byte(bytes: &[u8; 128], wanted: u8) -> bool {
        let parts = bytes.as_chunks().0.iter();
        let found = parts.fold(splat(0), |found, part| {
            v128_or(found, u8x16_eq(load(part), splat(wanted)))
        });
        v128_any_true(found)
    }
}

use lanes::{equal, equal_any, load, splat, within};

/// A 16-byte layout: `0` stands for any digit, `?` for any byte, the others for themselves.
pub struct Template {
    low: [u8; 16],
    span: [u8; 16],
}

impl Template {
    pub const fn new(layout: &[u8; 16]) -> Self {
        let mut low = *layout;
        let mut span = [0; 16];
        let mut index = 0;
        while index < 16 {
            match low[index] {
                b'0' => span[index] = 9,
                b'?' => (low[index], span[index]) = (0, u8::MAX),
                _ => {}
            }
            index += 1;
        }
        Self { low, span }
    }

    #[inline(always)]
    pub fn matches(&self, bytes: &[u8; 16]) -> bool {
        within(load(bytes), load(&self.low), load(&self.span)) == u16::MAX
    }
}

/// How many of the leading bytes are digits.
#[inline(always)]
pub fn leading_digits(bytes: &[u8; 16]) -> usize {
    (!u32::from(within(load(bytes), splat(b'0'), splat(9)))).trailing_zeros() as usize
}

/// One bit per byte of a 64-byte block, the first byte lowest.
#[cfg(not(all(target_arch = "x86_64", target_feature = "avx2")))]
mod blocks {
    pub use super::lanes::has_byte;
    use super::lanes::{Half, equal, equal_any, load, splat, within};

    #[inline(always)]
    fn bits(block: &[u8; 64], test: impl Fn(Half) -> u16) -> u64 {
        let (parts, _) = block.as_chunks::<16>();
        (0..4).fold(0, |mask, part| {
            mask | u64::from(test(load(&parts[part]))) << (part * 16)
        })
    }

    /// Which of 64 bytes equal `wanted`.
    #[inline(always)]
    pub fn equal_mask(block: &[u8; 64], wanted: u8) -> u64 {
        bits(block, |bytes| equal(bytes, splat(wanted)))
    }

    /// Which of 64 places hold `first` in the one block and `second` in the other.
    #[inline(always)]
    pub fn pair_mask(a: &[u8; 64], first: u8, b: &[u8; 64], second: u8) -> u64 {
        equal_mask(a, first) & equal_mask(b, second)
    }

    /// Which of 64 bytes are one of `wanted`.
    #[inline(always)]
    pub fn any_mask<const N: usize>(block: &[u8; 64], wanted: [u8; N]) -> u64 {
        #[cfg(target_arch = "wasm32")]
        {
            let mut candidates = [0u8; 16];
            // No byte with low nibble 0 equals 1, and no other slot can match 0.
            candidates[0] = 1;
            let mut used = 0u16;
            let mut distinct = true;
            for byte in wanted {
                let bit = 1u16 << (byte & 15);
                if used & bit != 0 || byte == 0 {
                    distinct = false;
                    break;
                }
                used |= bit;
                candidates[usize::from(byte & 15)] = byte;
            }
            if distinct {
                use std::arch::wasm32::{u8x16_swizzle, v128_and};
                let table = load(&candidates);
                let mask_0f = splat(0x0F);
                return bits(block, |bytes| {
                    let picked = u8x16_swizzle(table, v128_and(bytes, mask_0f));
                    equal(picked, bytes)
                });
            }
        }
        bits(block, |bytes| equal_any(bytes, wanted))
    }

    /// Which of 64 bytes are at most `limit`.
    #[inline(always)]
    pub fn at_most_mask(block: &[u8; 64], limit: u8) -> u64 {
        bits(block, |bytes| within(bytes, splat(0), splat(limit)))
    }

    /// Which of 64 bytes lie in `low..=low + span`.
    #[inline(always)]
    pub fn within_mask(block: &[u8; 64], low: u8, span: u8) -> u64 {
        bits(block, |bytes| within(bytes, splat(low), splat(span)))
    }
}

// SAFETY for this module: it is only compiled when the whole build targets AVX2, and the
// loads stay inside their 32-byte halves and need no alignment.
#[cfg(all(target_arch = "x86_64", target_feature = "avx2"))]
mod blocks {
    use std::arch::x86_64::*;

    #[inline(always)]
    fn bits(block: &[u8; 64], test: impl Fn(__m256i) -> __m256i) -> u64 {
        let (halves, _) = block.as_chunks::<32>();
        let half = |at: usize| unsafe {
            let bytes = _mm256_loadu_si256(halves[at].as_ptr().cast());
            u64::from(_mm256_movemask_epi8(test(bytes)) as u32)
        };
        half(0) | half(1) << 32
    }

    /// Which of 64 bytes equal `wanted`.
    #[inline(always)]
    pub fn equal_mask(block: &[u8; 64], wanted: u8) -> u64 {
        bits(block, |bytes| unsafe {
            _mm256_cmpeq_epi8(bytes, _mm256_set1_epi8(wanted as i8))
        })
    }

    /// Whether any of 128 bytes equals `wanted`.
    #[inline(always)]
    pub fn has_byte(bytes: &[u8; 128], wanted: u8) -> bool {
        let found = bytes.as_chunks::<32>().0.iter().map(|bytes| unsafe {
            let bytes = _mm256_loadu_si256(bytes.as_ptr().cast());
            _mm256_cmpeq_epi8(bytes, _mm256_set1_epi8(wanted as i8))
        });
        let found = found.reduce(|a, b| unsafe { _mm256_or_si256(a, b) });
        found.is_some_and(|found| unsafe { _mm256_movemask_epi8(found) != 0 })
    }

    /// Which of 64 places hold `first` in the one block and `second` in the other.
    #[inline(always)]
    pub fn pair_mask(a: &[u8; 64], first: u8, b: &[u8; 64], second: u8) -> u64 {
        #[inline(always)]
        fn equal(half: &[u8; 32], wanted: u8) -> __m256i {
            unsafe {
                let bytes = _mm256_loadu_si256(half.as_ptr().cast());
                _mm256_cmpeq_epi8(bytes, _mm256_set1_epi8(wanted as i8))
            }
        }
        let (a, b) = (a.as_chunks().0, b.as_chunks().0);
        let low = unsafe { _mm256_and_si256(equal(&a[0], first), equal(&b[0], second)) };
        let high = unsafe { _mm256_and_si256(equal(&a[1], first), equal(&b[1], second)) };
        let [low, high] = [low, high].map(|found| unsafe { _mm256_movemask_epi8(found) } as u32);
        u64::from(low) | u64::from(high) << 32
    }

    /// Which of 64 bytes are one of `wanted`, which are ASCII and differ in their low four
    /// bits. Those pick the one wanted byte a byte could be, so one compare is enough.
    #[inline(always)]
    pub fn any_mask<const N: usize>(block: &[u8; 64], wanted: [u8; N]) -> u64 {
        let mut candidates = [0; 16];
        // No byte with low bits 0 equals this one, as none with other low bits equals 0.
        candidates[0] = 1;
        for byte in wanted {
            candidates[usize::from(byte & 15)] = byte;
        }
        bits(block, |bytes| unsafe {
            let candidates = _mm_loadu_si128(candidates.as_ptr().cast());
            let candidates = _mm256_broadcastsi128_si256(candidates);
            _mm256_cmpeq_epi8(_mm256_shuffle_epi8(candidates, bytes), bytes)
        })
    }

    /// Which of 64 bytes are at most `limit`.
    #[inline(always)]
    pub fn at_most_mask(block: &[u8; 64], limit: u8) -> u64 {
        bits(block, |bytes| unsafe {
            let limit = _mm256_set1_epi8(limit as i8);
            _mm256_cmpeq_epi8(_mm256_max_epu8(bytes, limit), limit)
        })
    }

    /// Which of 64 bytes lie in `low..=low + span`.
    #[inline(always)]
    pub fn within_mask(block: &[u8; 64], low: u8, span: u8) -> u64 {
        bits(block, |bytes| unsafe {
            let offset = _mm256_sub_epi8(bytes, _mm256_set1_epi8(low as i8));
            _mm256_cmpeq_epi8(
                _mm256_min_epu8(offset, _mm256_set1_epi8(span as i8)),
                offset,
            )
        })
    }
}

pub use blocks::{any_mask, at_most_mask, equal_mask, within_mask};

/// The 64 bytes at `at`, taken from `padded` past the end of `bytes`.
#[inline(always)]
pub fn block_at<'a>(bytes: &'a [u8], at: usize, padded: &'a mut [u8; 64]) -> &'a [u8; 64] {
    let rest = &bytes[at..];
    match rest.first_chunk() {
        Some(block) => block,
        None => {
            padded[..rest.len()].copy_from_slice(rest);
            padded
        }
    }
}

/// Every bit becomes the parity of the bits up to and including it: with the quotes of a
/// text as input, the result covers each string from its opening quote to its last byte.
#[inline(always)]
pub fn prefix_xor(bits: u64) -> u64 {
    #[cfg(all(target_arch = "x86_64", target_feature = "pclmulqdq"))]
    // SAFETY: the build targets the instruction. A carry-less product with all ones is the
    // parity of every prefix.
    unsafe {
        use std::arch::x86_64::{_mm_clmulepi64_si128, _mm_cvtsi64_si128, _mm_cvtsi128_si64};
        let product = _mm_clmulepi64_si128(_mm_cvtsi64_si128(bits as i64), splat(u8::MAX), 0);
        _mm_cvtsi128_si64(product) as u64
    }
    #[cfg(not(all(target_arch = "x86_64", target_feature = "pclmulqdq")))]
    [1, 2, 4, 8, 16, 32]
        .iter()
        .fold(bits, |bits, shift| bits ^ bits << shift)
}

/// Index of the first byte at or after `from` that is at most `limit`, or the length of `bytes`.
#[inline(always)]
pub fn find_at_most(bytes: &[u8], mut from: usize, limit: u8) -> usize {
    while from < bytes.len() {
        let mask = at_most_mask(block_at(bytes, from, &mut [0xFF; 64]), limit);
        if mask != 0 {
            return (from + mask.trailing_zeros() as usize).min(bytes.len());
        }
        from += 64;
    }
    bytes.len()
}

/// Index of the first four equal bytes in a row at or after `from`.
#[inline]
pub fn find_four_equal(bytes: &[u8], mut from: usize) -> Option<usize> {
    while let Some(part) = bytes.get(from..).and_then(<[u8]>::first_chunk::<19>) {
        let [a, b, c, d] = [0, 1, 2, 3].map(|at| load(part[at..].first_chunk().unwrap()));
        let mask = equal(a, b) & equal(b, c) & equal(c, d);
        if mask != 0 {
            return Some(from + mask.trailing_zeros() as usize);
        }
        from += 16;
    }
    let mut rest = bytes.get(from..)?.windows(4);
    Some(from + rest.position(|four| four.iter().all(|byte| *byte == four[0]))?)
}

/// How many bytes from the start of `bytes` a JSON string can hold as they are: those before
/// the first control character, quote or backslash.
#[inline]
pub fn json_plain(bytes: &[u8]) -> usize {
    let (parts, rest) = bytes.as_chunks();
    for (index, part) in parts.iter().enumerate() {
        let part = load(part);
        let special = equal_any(part, [b'"', b'\\']) | within(part, splat(0), splat(0x1F));
        if special != 0 {
            return index * 16 + special.trailing_zeros() as usize;
        }
    }
    let special = |&byte: &u8| byte < b' ' || byte == b'"' || byte == b'\\';
    bytes.len() - rest.len() + rest.iter().position(special).unwrap_or(rest.len())
}

/// Index of the first of the `wanted` bytes at or after `from`. Meant for short distances,
/// where the call into a general search costs more than the search.
#[inline(always)]
pub fn find_any<const N: usize>(bytes: &[u8], mut from: usize, wanted: [u8; N]) -> Option<usize> {
    while let Some(part) = bytes.get(from..).and_then(<[u8]>::first_chunk) {
        let mask = equal_any(load(part), wanted);
        if mask != 0 {
            return Some(from + mask.trailing_zeros() as usize);
        }
        from += 16;
    }
    let rest = bytes.get(from..)?;
    let offset = rest.iter().position(|byte| wanted.contains(byte))?;
    Some(from + offset)
}

/// Index of the first byte at or after `from` that is no printable ASCII character, spaces
/// included, or the length of `bytes`. Meant for short distances.
#[inline(always)]
pub fn graphic_end(bytes: &[u8], mut from: usize) -> usize {
    while let Some(part) = bytes.get(from..).and_then(<[u8]>::first_chunk) {
        let graphic = within(load(part), splat(b'!'), splat(b'~' - b'!'));
        if graphic != u16::MAX {
            return from + graphic.trailing_ones() as usize;
        }
        from += 16;
    }
    while bytes.get(from).is_some_and(u8::is_ascii_graphic) {
        from += 1;
    }
    from
}

/// Whether two values hold the same bytes. Slice `==` calls a byte-wise `memcmp` in Wasm.
#[inline(always)]
pub fn same_bytes(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let (Some(a_end), Some(b_end)) = (a.last_chunk::<16>(), b.last_chunk()) else {
        return same_short(a, b);
    };
    #[cfg(target_arch = "wasm32")]
    let same = |a: &[u8; 16], b: &[u8; 16]| {
        use std::arch::wasm32::{v128_any_true, v128_xor};
        !v128_any_true(v128_xor(load(a), load(b)))
    };
    #[cfg(not(target_arch = "wasm32"))]
    let same = |a: &[u8; 16], b: &[u8; 16]| equal(load(a), load(b)) == u16::MAX;
    let (a_parts, b_parts) = (a.as_chunks().0, b.as_chunks().0);
    a_parts.iter().zip(b_parts).all(|(a, b)| same(a, b)) && same(a_end, b_end)
}

/// [`same_bytes`] for values of one length below 16: two reads that overlap cover them.
#[inline(always)]
fn same_short(a: &[u8], b: &[u8]) -> bool {
    if let (Some(a_start), Some(b_start)) = (a.first_chunk::<8>(), b.first_chunk()) {
        a_start == b_start && a.last_chunk::<8>() == b.last_chunk()
    } else if let (Some(a_start), Some(b_start)) = (a.first_chunk::<4>(), b.first_chunk()) {
        a_start == b_start && a.last_chunk::<4>() == b.last_chunk()
    } else {
        a.iter().eq(b)
    }
}

/// Appends the position of every byte in `range` that is one of `wanted`, in order; see
/// [`any_mask`].
#[inline]
pub fn index_bytes<const N: usize>(
    bytes: &[u8],
    range: std::ops::Range<usize>,
    wanted: [u8; N],
    found: &mut Vec<usize>,
) {
    // Room for a hit on every byte, so the writes below need no checks.
    found.reserve(range.len() + 64);
    let mut length = found.len();
    let mut add = |at: usize, block: &[u8; 64]| {
        let mut mask = any_mask(block, wanted);
        let mut next = length;
        length += mask.count_ones() as usize;
        // Most blocks hold a few, so four are written without asking how many there are.
        while mask != 0 {
            for place in next..next + 4 {
                // SAFETY: every block adds at most as many as it has bytes, and there is
                // room for 64 more than that.
                unsafe {
                    found
                        .as_mut_ptr()
                        .add(place)
                        .write(at + mask.trailing_zeros() as usize)
                };
                mask &= mask.wrapping_sub(1);
            }
            next += 4;
        }
    };
    let (blocks, rest) = bytes[range.clone()].as_chunks();
    let mut at = range.start;
    for block in blocks {
        add(at, block);
        at += 64;
    }
    let mut last = [0xFF; 64];
    last[..rest.len()].copy_from_slice(rest);
    add(at, &last);
    // SAFETY: the calls above wrote every place up to `length`.
    unsafe { found.set_len(length) };
}

/// Every position of one byte, in order. Close hits share a 64-byte block, so this costs a
/// few instructions per hit where a search per hit starts over each time.
pub struct Positions<'a> {
    bytes: &'a [u8],
    wanted: u8,
    base: usize,
    mask: u64,
}

/// Every position of `wanted` in `bytes`.
#[inline]
pub fn positions(bytes: &[u8], wanted: u8) -> Positions<'_> {
    let mut positions = Positions {
        bytes,
        wanted,
        base: 0,
        mask: 0,
    };
    positions.read_block();
    positions
}

impl Positions<'_> {
    #[inline(always)]
    fn read_block(&mut self) {
        if self.base < self.bytes.len() {
            // Padding that differs from the wanted byte never matches.
            let mut padded = [!self.wanted; 64];
            self.mask = equal_mask(block_at(self.bytes, self.base, &mut padded), self.wanted);
        }
    }
}

impl Iterator for Positions<'_> {
    type Item = usize;

    #[inline(always)]
    fn next(&mut self) -> Option<usize> {
        while self.mask == 0 {
            self.base += 64;
            if self.base >= self.bytes.len() {
                return None;
            }
            self.read_block();
        }
        let index = self.base + self.mask.trailing_zeros() as usize;
        self.mask &= self.mask - 1;
        Some(index)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn searches_agree_with_plain_loops() {
        let mut state = 7u32;
        for length in 0..600 {
            let bytes: Vec<u8> = (0..length)
                .map(|_| {
                    state = state.wrapping_mul(1_103_515_245).wrapping_add(12_345);
                    b"aab\"\\\n"[(state >> 16) as usize % if length % 2 == 0 { 3 } else { 6 }]
                })
                .collect();
            for from in [0, 1, length / 2, length, length + 1] {
                let rest = bytes.get(from..).unwrap_or_default();
                let four = rest
                    .windows(4)
                    .position(|four| four.iter().all(|byte| *byte == four[0]));
                assert_eq!(find_four_equal(&bytes, from), four.map(|at| from + at));
                let any = rest.iter().position(|byte| b"\"\n".contains(byte));
                assert_eq!(find_any(&bytes, from, *b"\"\n"), any.map(|at| from + at));
                let special = |byte: &u8| b"\"\\\n".contains(byte);
                assert_eq!(
                    json_plain(rest),
                    rest.iter().position(special).unwrap_or(rest.len())
                );
            }
        }
    }
}
