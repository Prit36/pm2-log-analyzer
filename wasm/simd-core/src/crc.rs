//! CRC-32 as ZIP, gzip, 7z and RAR use it, and CRC-64 as xz does: carry-less multiplies
//! natively, XORs in Wasm, which has no such instruction. Both leave a short rest to lookup
//! tables, as does CRC-64 in Wasm all of its input.

const POLYNOMIAL: u32 = 0xEDB8_8320;
const POLYNOMIAL_64: u64 = 0xC96C_5795_D787_0F42;

/// `tables[n][byte]` is what `byte` adds to the register once `n` more bytes follow it.
macro_rules! tables {
    ($register:ty, $polynomial:expr) => {{
        let mut tables = [[0; 256]; 16];
        let mut byte = 0;
        while byte < 256 {
            let mut register = byte as $register;
            let mut n = 0;
            while n < 16 {
                let mut bit = 0;
                while bit < 8 {
                    register = register >> 1 ^ (register & 1).wrapping_neg() & $polynomial;
                    bit += 1;
                }
                tables[n][byte] = register;
                n += 1;
            }
            byte += 1;
        }
        tables
    }};
}

static TABLES: [[u32; 256]; 16] = tables!(u32, POLYNOMIAL);
static TABLES_64: [[u64; 256]; 16] = tables!(u64, POLYNOMIAL_64);

/// Runs `bytes` through the register, 16 at a time.
fn table_register(mut register: u32, bytes: &[u8]) -> u32 {
    let (blocks, rest) = bytes.as_chunks::<16>();
    for block in blocks {
        let mut words = [0; 4];
        for (word, bytes) in words.iter_mut().zip(block.as_chunks().0) {
            *word = u32::from_le_bytes(*bytes);
        }
        words[0] ^= register;
        register = 0;
        for (word, tables) in words
            .into_iter()
            .zip(TABLES.as_chunks::<4>().0.iter().rev())
        {
            for (byte, table) in tables.iter().rev().enumerate() {
                register ^= table[usize::from((word >> (byte * 8)) as u8)];
            }
        }
    }
    rest.iter().fold(register, |register, &byte| {
        register >> 8 ^ TABLES[0][usize::from(register as u8 ^ byte)]
    })
}

/// [`table_register`] for CRC-64.
fn table_register_64(mut register: u64, bytes: &[u8]) -> u64 {
    let (blocks, rest) = bytes.as_chunks::<16>();
    for block in blocks {
        let block = u128::from_le_bytes(*block) ^ u128::from(register);
        let parts = block.to_le_bytes().into_iter().zip(TABLES_64.iter().rev());
        register = parts.fold(0, |register, (byte, table)| {
            register ^ table[usize::from(byte)]
        });
    }
    rest.iter().fold(register, |register, &byte| {
        register >> 8 ^ TABLES_64[0][usize::from(register as u8 ^ byte)]
    })
}

/// The product of two polynomials modulo the CRC's, all with the lowest power in the top bit.
const fn multiply(a: u32, mut b: u32) -> u32 {
    let mut product = 0;
    let mut bit = 32;
    while bit > 0 {
        bit -= 1;
        product ^= (a >> bit & 1).wrapping_neg() & b;
        b = b >> 1 ^ (b & 1).wrapping_neg() & POLYNOMIAL;
    }
    product
}

/// `x^bits` modulo the CRC's polynomial.
const fn power(mut bits: u64) -> u32 {
    let mut result = 1 << 31;
    let mut square = 1 << 30;
    while bits != 0 {
        if bits & 1 != 0 {
            result = multiply(square, result);
        }
        square = multiply(square, square);
        bits >>= 1;
    }
    result
}

/// The CRC-32 of two parts in a row, from the CRC-32 of each and the length of the second.
pub fn crc32_combine(first: u32, second: u32, second_length: u64) -> u32 {
    // `x^(2^32 - 1)` is 1, so the bit count may be reduced where it would overflow.
    let bits = second_length % u64::from(u32::MAX) * 8;
    multiply(power(bits), first) ^ second
}

/// CRC-32 of `bytes`, continuing from the CRC-32 of the bytes before them (0 at the start).
pub fn crc32(bytes: &[u8], previous: u32) -> u32 {
    !fold(!previous, bytes)
}

/// CRC-64 of `bytes`, continuing from the CRC-64 of the bytes before them (0 at the start).
pub fn crc64(bytes: &[u8], previous: u64) -> u64 {
    !fold_64(!previous, bytes)
}

#[cfg(not(any(
    target_arch = "wasm32",
    all(target_arch = "x86_64", target_feature = "pclmulqdq")
)))]
use table_register as fold;
#[cfg(not(all(target_arch = "x86_64", target_feature = "pclmulqdq")))]
use table_register_64 as fold_64;

#[cfg(all(target_arch = "x86_64", target_feature = "pclmulqdq"))]
use carryless::{fold, fold_64};

// SAFETY for this module: it is only compiled when the build targets the instructions, every
// load is from an array of the vector's size, and none needs alignment.
#[cfg(all(target_arch = "x86_64", target_feature = "pclmulqdq"))]
mod carryless {
    use super::{POLYNOMIAL_64, power, table_register, table_register_64};
    use std::arch::x86_64::*;

    /// What moves a block some bits further on: one factor for each half.
    type Keys = [i64; 2];

    const fn keys(bits: u64) -> Keys {
        [
            (power(bits + 32) as i64) << 1,
            (power(bits - 32) as i64) << 1,
        ]
    }

    /// [`keys`] for CRC-64.
    const fn keys_64(bits: u64) -> Keys {
        const fn power(mut bits: u64) -> i64 {
            let mut register = 1u64 << 63;
            while bits > 0 {
                register = register >> 1 ^ (register & 1).wrapping_neg() & POLYNOMIAL_64;
                bits -= 1;
            }
            register as i64
        }
        [power(bits + 63), power(bits - 1)]
    }

    #[inline(always)]
    fn load(bytes: &[u8; 16]) -> __m128i {
        unsafe { _mm_loadu_si128(bytes.as_ptr().cast()) }
    }

    /// `block` moved on by 16 bytes, onto the block there.
    #[inline(always)]
    fn onto_next(block: __m128i, next: __m128i, keys: Keys) -> __m128i {
        unsafe {
            let keys = _mm_set_epi64x(keys[1], keys[0]);
            let low = _mm_clmulepi64_si128(block, keys, 0x00);
            let high = _mm_clmulepi64_si128(block, keys, 0x11);
            _mm_xor_si128(_mm_xor_si128(low, high), next)
        }
    }

    /// Blocks per vector.
    #[cfg(target_feature = "vpclmulqdq")]
    const WIDTH: usize = 2;
    #[cfg(not(target_feature = "vpclmulqdq"))]
    const WIDTH: usize = 1;
    const GROUP: usize = WIDTH * 4;

    /// `blocks` moved on by a whole group, onto the blocks there.
    #[inline(always)]
    fn onto_group(
        blocks: [__m128i; WIDTH],
        next: &[[u8; 16]; WIDTH],
        keys: Keys,
    ) -> [__m128i; WIDTH] {
        #[cfg(target_feature = "vpclmulqdq")]
        unsafe {
            let keys = _mm256_set_epi64x(keys[1], keys[0], keys[1], keys[0]);
            let blocks = std::mem::transmute::<[__m128i; 2], __m256i>(blocks);
            let low = _mm256_clmulepi64_epi128(blocks, keys, 0x00);
            let high = _mm256_clmulepi64_epi128(blocks, keys, 0x11);
            let next = _mm256_loadu_si256(next.as_ptr().cast());
            std::mem::transmute(_mm256_xor_si256(_mm256_xor_si256(low, high), next))
        }
        #[cfg(not(target_feature = "vpclmulqdq"))]
        unsafe {
            let keys = _mm_set_epi64x(keys[1], keys[0]);
            let low = _mm_clmulepi64_si128(blocks[0], keys, 0x00);
            let high = _mm_clmulepi64_si128(blocks[0], keys, 0x11);
            [_mm_xor_si128(_mm_xor_si128(low, high), load(&next[0]))]
        }
    }

    pub fn fold(register: u32, bytes: &[u8]) -> u32 {
        const KEYS: [Keys; 2] = [keys(128), keys(GROUP as u64 * 128)];
        match reduce(u64::from(register), bytes, KEYS) {
            Some((block, rest)) => table_register(table_register(0, &block), rest),
            None => table_register(register, bytes),
        }
    }

    pub fn fold_64(register: u64, bytes: &[u8]) -> u64 {
        const KEYS: [Keys; 2] = [keys_64(128), keys_64(GROUP as u64 * 128)];
        match reduce(register, bytes, KEYS) {
            Some((block, rest)) => table_register_64(table_register_64(0, &block), rest),
            None => table_register_64(register, bytes),
        }
    }

    /// A block that leaves the same remainder as the register and all bytes before the rest,
    /// which is returned too; `None` for short input. Folds groups of blocks into the group after them, after Intel's
    /// "Fast CRC Computation for Generic Polynomials Using PCLMULQDQ".
    #[inline(always)]
    fn reduce(
        register: u64,
        bytes: &[u8],
        [next_keys, group_keys]: [Keys; 2],
    ) -> Option<([u8; 16], &[u8])> {
        let (blocks, rest) = bytes.as_chunks::<16>();
        let (first, blocks) = blocks.split_first_chunk::<GROUP>()?;
        let mut group = first.map(|block| load(&block));
        group[0] = unsafe { _mm_xor_si128(group[0], _mm_cvtsi64_si128(register as i64)) };
        let (groups, blocks) = blocks.as_chunks::<GROUP>();
        for next in groups {
            let next = next.as_chunks::<WIDTH>().0;
            for (old, next) in group.as_chunks_mut::<WIDTH>().0.iter_mut().zip(next) {
                *old = onto_group(*old, next, group_keys);
            }
        }
        let [first, others @ ..] = group;
        let blocks = others.into_iter().chain(blocks.iter().map(load));
        let block = blocks.fold(first, |block, next| onto_next(block, next, next_keys));
        let mut bytes = [0; 16];
        unsafe { _mm_storeu_si128(bytes.as_mut_ptr().cast(), block) };
        Some((bytes, rest))
    }
}

/// Only needs XOR: modulo the CRC's polynomial `x^4018 = x^2091 + x^1837 + 1`, and squaring
/// that three times gives the same relation between bytes. So each byte can be added to the ones
/// 1927, 2181 and 4018 places later, until only the last 4018 are left for the tables. About
/// 8x faster than those.
#[cfg(target_arch = "wasm32")]
fn fold(register: u32, bytes: &[u8]) -> u32 {
    use std::arch::wasm32::*;
    const LAGS: [usize; 3] = [4018, 2181, 1927];
    const LAG: usize = LAGS[0];
    /// Vectors that are handled at once.
    const UNROLL: usize = 8;
    /// Bytes that do not reach each other.
    const STEP: usize = LAGS[2] / (16 * UNROLL) * (16 * UNROLL);
    const STEPS: usize = 8;

    let folded = bytes.len().saturating_sub(LAG) / STEP * STEP;
    if folded == 0 {
        return table_register(register, bytes);
    }
    // The last `LAG` folded bytes, then room for the next ones.
    let mut sums = [0; LAG + STEP * STEPS];
    let mut end = LAG;
    let mut register = u32x4(register, 0, 0, 0);
    let (now, rest) = bytes.split_at(folded);
    for step in now.as_chunks::<STEP>().0 {
        if end == sums.len() {
            sums.copy_within(end - LAG.., 0);
            end = LAG;
        }
        let (before, new) = sums.split_at_mut(end);
        let new: &mut [u8; STEP] = new.first_chunk_mut().unwrap();
        let [a, b, c] = LAGS.map(|lag| before[end - lag..].first_chunk::<STEP>().unwrap());
        for at in (0..STEP).step_by(16 * UNROLL) {
            for at in std::array::from_fn::<_, UNROLL, _>(|i| at + i * 16) {
                // SAFETY: all four are `STEP` bytes long, a multiple of the 16 that each load and
                // the store use, and neither needs alignment.
                unsafe {
                    let load = |from: &[u8; STEP]| v128_load(from.as_ptr().add(at).cast());
                    let sum = v128_xor(v128_xor(load(a), load(b)), v128_xor(load(c), load(step)));
                    // The register belongs to the first bytes.
                    v128_store(new.as_mut_ptr().add(at).cast(), sum);
                }
            }
        }
        // SAFETY: as above.
        unsafe {
            let first = new.as_mut_ptr().cast();
            v128_store(first, v128_xor(v128_load(first), register));
        }
        register = u64x2_splat(0);
        end += STEP;
    }
    let (tail, rest) = rest.split_first_chunk::<LAG>().unwrap();
    let mut tail = *tail;
    for lag in LAGS {
        for (byte, sum) in tail.iter_mut().zip(&sums[end - lag..end]) {
            *byte ^= sum;
        }
    }
    table_register(table_register(0, &tail), rest)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_the_64_bit_definition() {
        let bytes: Vec<u8> = (0..999u32).map(|i| ((i * i) >> 3) as u8).collect();
        assert_eq!(crc64(b"123456789", 0), 0x995D_C9BB_DF19_39FA);
        for length in 0..bytes.len() {
            let whole = !bytes[..length].iter().fold(!0u64, |register, &byte| {
                (0..8).fold(register ^ u64::from(byte), |register, _| {
                    register >> 1 ^ (register & 1).wrapping_neg() & POLYNOMIAL_64
                })
            });
            let (first, second) = bytes[..length].split_at(length / 3);
            assert_eq!(crc64(second, crc64(first, 0)), whole, "{length}");
        }
    }

    #[test]
    fn matches_the_definition() {
        let bytes: Vec<u8> = (0..70_000u32)
            .map(|i| (i.wrapping_mul(0x9E37_79B9) >> 24) as u8)
            .collect();
        let slow = |bytes: &[u8]| {
            !bytes.iter().fold(!0u32, |register, &byte| {
                (0..8).fold(register ^ u32::from(byte), |register, _| {
                    register >> 1 ^ (register & 1).wrapping_neg() & POLYNOMIAL
                })
            })
        };
        assert_eq!(crc32(b"123456789", 0), 0xCBF4_3926);
        for length in (0..600).chain([4_017, 5_809, 5_810, 5_811, 33_333, 69_990]) {
            let (first, second) = bytes[length % 7..][..length].split_at(length / 3);
            let whole = slow(&bytes[length % 7..][..length]);
            assert_eq!(crc32(second, crc32(first, 0)), whole, "{length}");
            let combined = crc32_combine(crc32(first, 0), crc32(second, 0), second.len() as u64);
            assert_eq!(combined, whole, "{length}");
        }
    }
}
