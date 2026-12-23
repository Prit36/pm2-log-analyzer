//! Searches that may run over many blocks. For short distances see [`find_any`](crate::find_any).

use crate::blocks::{equal_mask, has_byte, pair_mask};
use crate::{block_at, same_bytes};

/// Index of the first `wanted`.
#[inline]
pub fn find_byte(bytes: &[u8], wanted: u8) -> Option<usize> {
    let mut at = 0;
    while at < bytes.len() {
        let mask = equal_mask(block_at(bytes, at, &mut [!wanted; 64]), wanted);
        if mask != 0 {
            return Some(at + mask.trailing_zeros() as usize);
        }
        at += 64;
        // Far from the start, a look at two blocks at once only asks whether there is any.
        while let Some(blocks) = bytes.get(at..).and_then(<[u8]>::first_chunk)
            && !has_byte(blocks, wanted)
        {
            at += 128;
        }
    }
    None
}

/// Index of the last `wanted`.
#[inline]
pub fn rfind_byte(bytes: &[u8], wanted: u8) -> Option<usize> {
    let (rest, blocks) = bytes.as_rchunks::<64>();
    for (index, block) in blocks.iter().enumerate().rev() {
        let mask = equal_mask(block, wanted);
        if mask != 0 {
            return Some(rest.len() + index * 64 + mask.ilog2() as usize);
        }
    }
    rest.iter().rposition(|&byte| byte == wanted)
}

/// Text to search for, with the places of the two bytes that logs hold least often. Only
/// where both match is the rest compared.
#[derive(Clone, Copy)]
pub struct Needle<'a> {
    bytes: &'a [u8],
    first: usize,
    second: usize,
}

/// A rough order of how often a byte occurs in JSON and log lines.
const fn commonness(byte: u8) -> u8 {
    match byte {
        b'"' | b' ' => 9,
        b':' | b',' | b'e' | b't' | b'a' | b'i' | b'n' | b'o' | b's' | b'r' => 8,
        b'0'..=b'9' | b'c' | b'd' | b'l' | b'm' | b'p' | b'u' => 7,
        b'a'..=b'z' | b'.' | b'-' | b'/' => 6,
        b'{' | b'}' | b'[' | b']' | b'_' | b'$' | b'\\' => 5,
        b'A'..=b'Z' => 4,
        _ => 3,
    }
}

impl<'a> Needle<'a> {
    pub const fn new(bytes: &'a [u8]) -> Self {
        let mut best = (0, 0);
        let mut ranks = (u8::MAX, u8::MAX);
        let mut index = 0;
        while index < bytes.len() {
            let rank = commonness(bytes[index]);
            if rank < ranks.0 {
                (best, ranks) = ((index, best.0), (rank, ranks.0));
            } else if rank < ranks.1 {
                (best.1, ranks.1) = (index, rank);
            }
            index += 1;
        }
        Self {
            bytes,
            first: best.0,
            second: best.1,
        }
    }

    pub const fn bytes(&self) -> &'a [u8] {
        self.bytes
    }

    /// Which of the 64 places from `at` on may start the needle, unless that takes bytes past
    /// the end.
    #[inline(always)]
    fn candidates(&self, bytes: &[u8], at: usize) -> Option<u64> {
        let first = bytes.get(at + self.first..)?.first_chunk()?;
        let second = bytes.get(at + self.second..)?.first_chunk()?;
        let [a, b] = [self.bytes[self.first], self.bytes[self.second]];
        Some(pair_mask(first, a, second, b))
    }

    /// [`Self::candidates`] near the end, up to the `last` place with room for the needle.
    #[inline(never)]
    fn last_candidates(&self, bytes: &[u8], at: usize, last: usize) -> u64 {
        let mut padded = [[0; 64]; 2];
        let [first, second] = &mut padded;
        let first = block_at(bytes, at + self.first, first);
        let second = block_at(bytes, at + self.second, second);
        let [a, b] = [self.bytes[self.first], self.bytes[self.second]];
        let places = u64::MAX >> 63usize.saturating_sub(last - at);
        pair_mask(first, a, second, b) & places
    }

    #[inline(always)]
    fn is_at(&self, bytes: &[u8], start: usize) -> bool {
        let there = bytes.get(start..start + self.bytes.len());
        there.is_some_and(|there| same_bytes(there, self.bytes))
    }

    /// Index of the first occurrence.
    #[inline]
    pub fn find(&self, bytes: &[u8]) -> Option<usize> {
        if self.bytes.is_empty() {
            return Some(0);
        }
        let last = bytes.len().checked_sub(self.bytes.len())?;
        let first_of = |at: usize, mut mask: u64| {
            while mask != 0 {
                let start = at + mask.trailing_zeros() as usize;
                if self.is_at(bytes, start) {
                    return Some(start);
                }
                mask &= mask - 1;
            }
            None
        };
        let mut at = 0;
        while let Some(mask) = self.candidates(bytes, at) {
            if mask != 0
                && let Some(start) = first_of(at, mask)
            {
                return Some(start);
            }
            at += 64;
        }
        while at <= last {
            if let Some(start) = first_of(at, self.last_candidates(bytes, at, last)) {
                return Some(start);
            }
            at += 64;
        }
        None
    }

    /// Index of the last occurrence.
    pub fn rfind(&self, bytes: &[u8]) -> Option<usize> {
        if self.bytes.is_empty() {
            return Some(bytes.len());
        }
        let last = bytes.len().checked_sub(self.bytes.len())?;
        for at in (0..=last / 64).rev().map(|block| block * 64) {
            let mut mask = match self.candidates(bytes, at) {
                Some(mask) => mask,
                None => self.last_candidates(bytes, at, last),
            };
            while mask != 0 {
                let bit = mask.ilog2();
                if self.is_at(bytes, at + bit as usize) {
                    return Some(at + bit as usize);
                }
                mask ^= 1 << bit;
            }
        }
        None
    }
}

/// Index of the first `needle`. A [`Needle`] spares repeated searches the choice of bytes.
#[inline]
pub fn find(bytes: &[u8], needle: &[u8]) -> Option<usize> {
    Needle::new(needle).find(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_what_a_plain_search_finds() {
        let mut state = 1u32;
        let mut random = |below: usize| {
            state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            (state >> 8) as usize % below
        };
        for _ in 0..20_000 {
            let length = random(200);
            let bytes: Vec<u8> = (0..length).map(|_| b"ab\"S"[random(4)]).collect();
            let needle: Vec<u8> = (0..1 + random(5)).map(|_| b"ab\"S"[random(4)]).collect();
            let mut windows = bytes.windows(needle.len());
            let first = windows.clone().position(|window| window == needle);
            let last = windows.rposition(|window| window == needle);
            assert_eq!(find(&bytes, &needle), first);
            assert_eq!(Needle::new(&needle).rfind(&bytes), last);
            let byte = needle[0];
            assert_eq!(
                find_byte(&bytes, byte),
                bytes.iter().position(|&other| other == byte)
            );
            assert_eq!(
                rfind_byte(&bytes, byte),
                bytes.iter().rposition(|&other| other == byte)
            );
        }
    }
}
