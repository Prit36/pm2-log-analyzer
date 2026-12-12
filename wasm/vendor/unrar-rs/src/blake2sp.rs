//! BLAKE2sp, the checksum of archives made with `-htb`.
//!
//! Input is dealt to eight BLAKE2s leaves in 64-byte blocks, and a root
//! BLAKE2s hashes the eight leaf digests (RFC 7693 and BLAKE2 §2.10). The
//! leaves always advance together, so every state word is a pair of vectors with
//! one lane per leaf.

const LANES: usize = 8;
const BLOCK: usize = 64;
const STRIPE: usize = LANES * BLOCK;
/// Bytes kept back so that no leaf's last block is compressed as an ordinary
/// one: seven whole blocks and one byte must follow a stripe.
const TAIL: usize = STRIPE - BLOCK + 1;

const IV: [u32; 8] = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
];
const SIGMA: [[usize; 16]; 10] = [
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
    [14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
    [11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4],
    [7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8],
    [9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13],
    [2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9],
    [12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11],
    [13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10],
    [6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5],
    [10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0],
];

/// One state word of all eight leaves.
type Words = [u32; LANES];
/// The same, four leaves to a vector.
type Lanes = [simd::V; 2];

#[cfg(target_arch = "x86_64")]
mod simd {
    use core::arch::x86_64::*;

    pub(super) type V = __m128i;

    // SAFETY, for every block here: SSE2 is part of x86-64, and the loads and
    // stores are unaligned ones on arrays of exactly one vector.
    #[inline(always)]
    pub(super) fn load(bytes: &[u8; 16]) -> V {
        unsafe { _mm_loadu_si128(bytes.as_ptr().cast()) }
    }

    #[inline(always)]
    pub(super) fn store(v: V) -> [u8; 16] {
        let mut bytes = [0; 16];
        unsafe { _mm_storeu_si128(bytes.as_mut_ptr().cast(), v) };
        bytes
    }

    #[inline(always)]
    pub(super) fn add(a: V, b: V) -> V {
        unsafe { _mm_add_epi32(a, b) }
    }

    #[inline(always)]
    pub(super) fn xor(a: V, b: V) -> V {
        unsafe { _mm_xor_si128(a, b) }
    }

    #[inline(always)]
    pub(super) fn rotate<const RIGHT: i32, const LEFT: i32>(a: V) -> V {
        unsafe { _mm_or_si128(_mm_srli_epi32::<RIGHT>(a), _mm_slli_epi32::<LEFT>(a)) }
    }

    /// `[a0, b0, a1, b1]` and `[a2, b2, a3, b3]`.
    #[inline(always)]
    pub(super) fn interleave(a: V, b: V) -> [V; 2] {
        unsafe { [_mm_unpacklo_epi32(a, b), _mm_unpackhi_epi32(a, b)] }
    }
}

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
mod simd {
    use core::arch::wasm32::*;

    pub(super) type V = v128;

    #[inline(always)]
    pub(super) fn load(bytes: &[u8; 16]) -> V {
        // SAFETY: an unaligned load of an array of exactly one vector.
        unsafe { v128_load(bytes.as_ptr().cast()) }
    }

    #[inline(always)]
    pub(super) fn store(v: V) -> [u8; 16] {
        let mut bytes = [0; 16];
        // SAFETY: an unaligned store to an array of exactly one vector.
        unsafe { v128_store(bytes.as_mut_ptr().cast(), v) };
        bytes
    }

    #[inline(always)]
    pub(super) fn add(a: V, b: V) -> V {
        i32x4_add(a, b)
    }

    #[inline(always)]
    pub(super) fn xor(a: V, b: V) -> V {
        v128_xor(a, b)
    }

    #[inline(always)]
    pub(super) fn rotate<const RIGHT: i32, const LEFT: i32>(a: V) -> V {
        v128_or(u32x4_shr(a, RIGHT as u32), i32x4_shl(a, LEFT as u32))
    }

    /// `[a0, b0, a1, b1]` and `[a2, b2, a3, b3]`.
    #[inline(always)]
    pub(super) fn interleave(a: V, b: V) -> [V; 2] {
        [
            i32x4_shuffle::<0, 4, 1, 5>(a, b),
            i32x4_shuffle::<2, 6, 3, 7>(a, b),
        ]
    }
}

fn load(words: &Words) -> Lanes {
    [0, 4].map(|half| {
        let mut bytes = [0; 16];
        for (out, word) in bytes.chunks_exact_mut(4).zip(&words[half..half + 4]) {
            out.copy_from_slice(&word.to_le_bytes());
        }
        simd::load(&bytes)
    })
}

fn store(lanes: Lanes) -> Words {
    let halves = lanes.map(simd::store);
    std::array::from_fn(|i| u32::from_le_bytes(halves[i / 4][i % 4 * 4..][..4].try_into().unwrap()))
}

#[inline(always)]
fn add(a: Lanes, b: Lanes) -> Lanes {
    [simd::add(a[0], b[0]), simd::add(a[1], b[1])]
}

#[inline(always)]
fn xor(a: Lanes, b: Lanes) -> Lanes {
    [simd::xor(a[0], b[0]), simd::xor(a[1], b[1])]
}

#[inline(always)]
fn xor_rotate<const RIGHT: i32, const LEFT: i32>(a: Lanes, b: Lanes) -> Lanes {
    xor(a, b).map(simd::rotate::<RIGHT, LEFT>)
}

/// Message words `at..at + 4` of the four blocks from `first` on.
#[inline(always)]
fn message(blocks: &[u8; STRIPE], first: usize, at: usize) -> [simd::V; 4] {
    let row = |leaf: usize| {
        let from = (first + leaf) * BLOCK + at * 4;
        simd::load(blocks[from..from + 16].try_into().unwrap())
    };
    let [ac_low, ac_high] = simd::interleave(row(0), row(2));
    let [bd_low, bd_high] = simd::interleave(row(1), row(3));
    let [w0, w1] = simd::interleave(ac_low, bd_low);
    let [w2, w3] = simd::interleave(ac_high, bd_high);
    [w0, w1, w2, w3]
}

#[inline(always)]
fn mix(v: &mut [Lanes; 16], [a, b, c, d]: [usize; 4], x: Lanes, y: Lanes) {
    v[a] = add(add(v[a], v[b]), x);
    v[d] = xor_rotate::<16, 16>(v[d], v[a]);
    v[c] = add(v[c], v[d]);
    v[b] = xor_rotate::<12, 20>(v[b], v[c]);
    v[a] = add(add(v[a], v[b]), y);
    v[d] = xor_rotate::<8, 24>(v[d], v[a]);
    v[c] = add(v[c], v[d]);
    v[b] = xor_rotate::<7, 25>(v[b], v[c]);
}

/// A constant round number turns the message schedule into fixed indices.
#[inline(always)]
fn round<const R: usize>(v: &mut [Lanes; 16], m: &[Lanes; 16]) {
    let s = const { &SIGMA[R] };
    mix(v, [0, 4, 8, 12], m[s[0]], m[s[1]]);
    mix(v, [1, 5, 9, 13], m[s[2]], m[s[3]]);
    mix(v, [2, 6, 10, 14], m[s[4]], m[s[5]]);
    mix(v, [3, 7, 11, 15], m[s[6]], m[s[7]]);
    mix(v, [0, 5, 10, 15], m[s[8]], m[s[9]]);
    mix(v, [1, 6, 11, 12], m[s[10]], m[s[11]]);
    mix(v, [2, 7, 8, 13], m[s[12]], m[s[13]]);
    mix(v, [3, 4, 9, 14], m[s[14]], m[s[15]]);
}

/// Compress one block into each of eight independent BLAKE2s states. Only the
/// counter and the two flag words differ between ordinary and last blocks.
fn compress(
    h: &mut [Lanes; 8],
    blocks: &[u8; STRIPE],
    count: &[u64; LANES],
    last_block: &Words,
    last_node: &Words,
) {
    let mut m = [h[0]; 16];
    for at in (0..16).step_by(4) {
        let (low, high) = (message(blocks, 0, at), message(blocks, 4, at));
        for i in 0..4 {
            m[at + i] = [low[i], high[i]];
        }
    }
    let iv: [Lanes; 8] = std::array::from_fn(|i| load(&[IV[i]; LANES]));
    let mut v: [Lanes; 16] = std::array::from_fn(|i| if i < 8 { h[i] } else { iv[i - 8] });
    v[12] = xor(v[12], load(&count.map(|count| count as u32)));
    v[13] = xor(v[13], load(&count.map(|count| (count >> 32) as u32)));
    v[14] = xor(v[14], load(last_block));
    v[15] = xor(v[15], load(last_node));
    round::<0>(&mut v, &m);
    round::<1>(&mut v, &m);
    round::<2>(&mut v, &m);
    round::<3>(&mut v, &m);
    round::<4>(&mut v, &m);
    round::<5>(&mut v, &m);
    round::<6>(&mut v, &m);
    round::<7>(&mut v, &m);
    round::<8>(&mut v, &m);
    round::<9>(&mut v, &m);
    for i in 0..8 {
        h[i] = xor(h[i], xor(v[i], v[i + 8]));
    }
}

/// Initial state words of a tree node: 32-byte digests, fanout 8, depth 2.
fn node_words(offset: u32, depth: u32) -> [u32; 8] {
    let mut words = IV;
    words[0] ^= 32 | (8 << 16) | (2 << 24);
    words[2] ^= offset;
    words[3] ^= (depth << 16) | (32 << 24);
    words
}

/// Incremental BLAKE2sp hasher.
#[derive(Clone)]
pub(crate) struct Blake2sp {
    h: [Lanes; 8],
    tail: [u8; STRIPE + TAIL],
    len: usize,
    /// Bytes each leaf has compressed so far.
    count: u64,
}

impl Blake2sp {
    pub(crate) fn new() -> Self {
        let leaves: [[u32; 8]; LANES] = std::array::from_fn(|leaf| node_words(leaf as u32, 0));
        Self {
            h: std::array::from_fn(|word| load(&leaves.map(|leaf| leaf[word]))),
            tail: [0; STRIPE + TAIL],
            len: 0,
            count: 0,
        }
    }

    pub(crate) fn update(&mut self, mut input: &[u8]) {
        while !input.is_empty() {
            if self.len == 0 && input.len() >= STRIPE + TAIL {
                self.count += BLOCK as u64;
                let count = [self.count; LANES];
                let blocks = input[..STRIPE].try_into().unwrap();
                compress(&mut self.h, blocks, &count, &[0; LANES], &[0; LANES]);
                input = &input[STRIPE..];
                continue;
            }
            let take = input.len().min(STRIPE + TAIL - self.len);
            self.tail[self.len..self.len + take].copy_from_slice(&input[..take]);
            self.len += take;
            input = &input[take..];
            if self.len == STRIPE + TAIL {
                self.count += BLOCK as u64;
                let count = [self.count; LANES];
                let blocks = self.tail[..STRIPE].try_into().unwrap();
                compress(&mut self.h, blocks, &count, &[0; LANES], &[0; LANES]);
                self.tail.copy_within(STRIPE.., 0);
                self.len -= STRIPE;
            }
        }
    }

    pub(crate) fn finalize(&self) -> [u8; 32] {
        // Each leaf ends in the first or the second of the two stripes left.
        let mut h = self.h;
        let mut digests = [0u8; STRIPE / 2];
        for step in 0..2 {
            let mut block = [0u8; STRIPE];
            let mut count = [0u64; LANES];
            let mut last_block = [0u32; LANES];
            let mut last_node = [0u32; LANES];
            let mut ends = [false; LANES];
            for leaf in 0..LANES {
                let at = step * STRIPE + leaf * BLOCK;
                let take = self.len.saturating_sub(at).min(BLOCK);
                block[leaf * BLOCK..][..take]
                    .copy_from_slice(&self.tail[at.min(self.len)..][..take]);
                count[leaf] = self.count + (step * BLOCK + take) as u64;
                let ends_first = self.len <= STRIPE + leaf * BLOCK;
                ends[leaf] = ends_first == (step == 0);
                if ends[leaf] {
                    last_block[leaf] = !0;
                    last_node[leaf] = if leaf == LANES - 1 { !0 } else { 0 };
                }
            }
            compress(&mut h, &block, &count, &last_block, &last_node);
            let words = h.map(store);
            for leaf in (0..LANES).filter(|&leaf| ends[leaf]) {
                for word in 0..8 {
                    digests[leaf * 32 + word * 4..][..4]
                        .copy_from_slice(&words[word][leaf].to_le_bytes());
                }
            }
        }
        // The root is a single state, so it uses the first lane only.
        let mut root = node_words(0, 1).map(|word| load(&[word; LANES]));
        for (i, half) in digests.chunks_exact(BLOCK).enumerate() {
            let mut block = [0u8; STRIPE];
            block[..BLOCK].copy_from_slice(half);
            let last = if i == 3 { !0 } else { 0 };
            let count = (i as u64 + 1) * BLOCK as u64;
            compress(
                &mut root,
                &block,
                &[count; LANES],
                &[last; LANES],
                &[last; LANES],
            );
        }
        let mut out = [0u8; 32];
        for (bytes, word) in out.chunks_exact_mut(4).zip(root) {
            bytes.copy_from_slice(&store(word)[0].to_le_bytes());
        }
        out
    }
}
