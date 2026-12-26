//! Hashing for the lookup tables of all cores.

use std::hash::{BuildHasherDefault, Hasher};

const K: u64 = 0x9E37_79B9_7F4A_7C15;
const FACTORS: [u64; 4] = [
    0xFF51_AFD7_ED55_8CCD,
    0xC4CE_B9FE_1A85_EC53,
    0xBF58_476D_1CE4_E5B9,
    0x94D0_49BB_1331_11EB,
];

#[inline(always)]
fn word<const N: usize>(part: &[u8; N], index: usize) -> u64 {
    u64::from_le_bytes(part.as_chunks().0[index])
}

/// A text of 16 bytes at most as two numbers, read so that they overlap.
#[inline(always)]
fn short_words(bytes: &[u8]) -> (u64, u64) {
    if let (Some(&start), Some(&end)) = (bytes.first_chunk(), bytes.last_chunk()) {
        (u64::from_le_bytes(start), u64::from_le_bytes(end))
    } else if let (Some(&start), Some(&end)) = (bytes.first_chunk(), bytes.last_chunk()) {
        let [start, end] = [start, end].map(u32::from_le_bytes);
        (start.into(), end.into())
    } else {
        let word = |word, &byte| word << 8 | u64::from(byte);
        (bytes.iter().fold(0, word), 0)
    }
}

/// The two halves of a 128-bit product, folded into one: each bit depends on all of both.
#[cfg(not(target_arch = "wasm32"))]
#[inline(always)]
fn folded(a: u64, b: u64) -> u64 {
    let product = u128::from(a) * u128::from(b);
    product as u64 ^ (product >> 64) as u64
}

/// Folds 16 bytes per multiply, like wyhash and rapidhash.
#[cfg(not(target_arch = "wasm32"))]
#[inline]
pub fn hash_bytes(bytes: &[u8]) -> u64 {
    #[inline(always)]
    fn add(hash: u64, part: &[u8; 16], factor: u64) -> u64 {
        folded(word(part, 0) ^ factor, word(part, 1) ^ hash)
    }
    let mut hash = bytes.len() as u64 ^ K;
    let (start, end) = match bytes.last_chunk::<16>() {
        None => short_words(bytes),
        Some(end) => {
            let mut rest = &bytes[..bytes.len() - 1];
            if rest.len() >= 48 {
                let mut hashes = [hash; 3];
                while let Some((part, after)) = rest.split_first_chunk::<48>() {
                    for (index, part) in part.as_chunks().0.iter().enumerate() {
                        hashes[index] = add(hashes[index], part, FACTORS[index]);
                    }
                    rest = after;
                }
                hash = hashes[0] ^ hashes[1].rotate_left(21) ^ hashes[2].rotate_left(42);
            }
            for part in rest.as_chunks().0 {
                hash = add(hash, part, FACTORS[0]);
            }
            (word(end, 0), word(end, 1))
        }
    };
    folded(folded(start ^ FACTORS[1], end ^ hash), FACTORS[2])
}

#[cfg(target_arch = "wasm32")]
pub use portable_hash as hash_bytes;

/// A target-independent ordering key for reports. Lookups can still use the faster native hash.
/// Wasm has no 64x64->128-bit multiply. So longer texts go through four lanes of 64-bit ones,
/// 32 bytes at a time, and the last read overlaps the one before. Every word also reaches the
/// lane next to its own, so two changes cannot cancel each other.
#[inline]
pub fn portable_hash(bytes: &[u8]) -> u64 {
    let length = bytes.len() as u64;
    if length <= 16 {
        let (start, end) = short_words(bytes);
        return finish(spread(start ^ length.wrapping_mul(K)).wrapping_add(end));
    }
    let mut lanes = [length, K, !K, K.rotate_left(32)];
    let mut mix = |part: &[u8; 32]| {
        for (index, lane) in lanes.iter_mut().enumerate() {
            *lane = (*lane ^ word(part, index))
                .wrapping_mul(K)
                .rotate_left(31)
                .wrapping_add(word(part, index ^ 1).rotate_left(17));
        }
    };
    bytes.as_chunks().0.iter().for_each(&mut mix);
    match bytes.last_chunk() {
        Some(end) => mix(end),
        None => {
            let mut part = [0; 32];
            part[..16].copy_from_slice(&bytes[..16]);
            part[16..].copy_from_slice(&bytes[bytes.len() - 16..]);
            mix(&part);
        }
    }
    let sum = lanes.iter().zip(FACTORS).fold(0u64, |sum, (lane, factor)| {
        sum.wrapping_add((lane ^ lane >> 32).wrapping_mul(factor))
    });
    finish(sum)
}

/// Lets every bit reach those above it, and the upper half all of them.
#[inline(always)]
fn spread(hash: u64) -> u64 {
    (hash ^ hash >> 32).wrapping_mul(FACTORS[0])
}

#[inline(always)]
fn finish(hash: u64) -> u64 {
    let hash = spread(hash);
    hash ^ hash >> 32
}

/// One multiply per number, and [`hash_bytes`] for text.
#[derive(Default)]
pub struct FastHasher(u64);

impl Hasher for FastHasher {
    #[inline(always)]
    fn finish(&self) -> u64 {
        finish(self.0)
    }
    #[inline(always)]
    fn write(&mut self, bytes: &[u8]) {
        self.0 = self.0.rotate_left(32) ^ hash_bytes(bytes);
    }
    /// Too narrow to need a multiply: `finish` has one.
    #[inline(always)]
    fn write_u8(&mut self, value: u8) {
        self.0 = self.0.rotate_left(8) ^ u64::from(value);
    }
    #[inline(always)]
    fn write_u16(&mut self, value: u16) {
        self.0 = self.0.rotate_left(16) ^ u64::from(value);
    }
    #[inline(always)]
    fn write_u32(&mut self, value: u32) {
        self.write_u64(value.into());
    }
    #[inline(always)]
    fn write_u64(&mut self, value: u64) {
        self.0 = (self.0.rotate_left(32) ^ value).wrapping_mul(K);
    }
    #[inline(always)]
    fn write_usize(&mut self, value: usize) {
        self.write_u64(value as u64);
    }
}

pub type HashMap<K, V, S = BuildHasherDefault<FastHasher>> = std::collections::HashMap<K, V, S>;
pub type HashSet<T, S = BuildHasherDefault<FastHasher>> = std::collections::HashSet<T, S>;

#[cfg(test)]
mod tests {
    use super::*;

    /// Texts that differ in any two bits, or only in length, hash apart.
    #[test]
    fn close_texts_do_not_collide() {
        for length in [1, 3, 5, 9, 17, 31, 32, 40, 72, 100] {
            let mut text: Vec<u8> = (0..length as u8).map(|i| b'a' + i % 26).collect();
            let mut seen = std::collections::HashSet::from([hash_bytes(&text)]);
            for first in 0..length * 8 {
                text[first / 8] ^= 1 << (first % 8);
                assert!(seen.insert(hash_bytes(&text)), "{length} {first}");
                for second in 0..first {
                    text[second / 8] ^= 1 << (second % 8);
                    assert!(seen.insert(hash_bytes(&text)), "{length} {first} {second}");
                    text[second / 8] ^= 1 << (second % 8);
                }
                text[first / 8] ^= 1 << (first % 8);
            }
        }
        let zeros = [0; 200];
        let lengths: std::collections::HashSet<u64> = (0..200)
            .map(|length| hash_bytes(&zeros[..length]))
            .collect();
        assert_eq!(lengths.len(), 200);
    }
}
