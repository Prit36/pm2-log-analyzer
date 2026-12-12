//! CRC-32 without carry-less multiplication, which Wasm lacks. The CRC does not change when
//! a multiple of its polynomial is added to the message, and y^300 + y^155 + y^117 + y^89 + 1
//! is one for y = x^128: a 16-byte block can be cancelled by XORing it into the blocks 145,
//! 183, 211 and 300 further on. That leaves the last 300 blocks for the table-based CRC.

const WORD: usize = 8;
const WORDS_PER_BLOCK: usize = 2;
/// The blocks above, counted in words.
const REACH: usize = 300 * WORDS_PER_BLOCK;
const OFFSETS: [usize; 4] = [
    REACH,
    211 * WORDS_PER_BLOCK,
    183 * WORDS_PER_BLOCK,
    145 * WORDS_PER_BLOCK,
];
/// Words folded at once: none of them reaches another.
const STEP: usize = 145 * WORDS_PER_BLOCK;
const STEPS: usize = 8;

/// Extends `crc`, the CRC-32 of the data so far, by `data`.
pub fn update(crc: u32, data: &[u8]) -> u32 {
    let steps = (data.len() / WORD).saturating_sub(REACH) / STEP;
    if steps == 0 {
        return table_crc(crc, data);
    }
    // The last `REACH` folded words, then room for the next ones.
    let mut words = [0u64; REACH + STEP * STEPS];
    let mut end = REACH;
    let (folded, tail) = data.split_at(steps * STEP * WORD);
    // The register is added to the first bytes, so the rest starts from a zero register.
    let mut register = u64::from(!crc);
    for step in folded.as_chunks::<{ STEP * WORD }>().0 {
        if end == words.len() {
            words.copy_within(end - REACH.., 0);
            end = REACH;
        }
        fold(&mut words, end, step);
        words[end] ^= std::mem::take(&mut register);
        end += STEP;
    }

    // What the folded blocks add to the 300 after them.
    let mut last = [0u64; 2 * REACH];
    last[..REACH].copy_from_slice(&words[end - REACH..end]);
    let mut bytes = [0u8; REACH * WORD];
    bytes.copy_from_slice(&tail[..REACH * WORD]);
    for (i, word) in bytes.as_chunks_mut::<WORD>().0.iter_mut().enumerate() {
        let added = OFFSETS
            .iter()
            .fold(0, |added, offset| added ^ last[REACH + i - offset]);
        *word = (u64::from_le_bytes(*word) ^ added).to_le_bytes();
    }
    table_crc(table_crc(!0, &bytes), &tail[REACH * WORD..])
}

#[inline(always)]
fn fold(words: &mut [u64], at: usize, data: &[u8; STEP * WORD]) {
    let (before, new) = words.split_at_mut(at);
    let new: &mut [u64; STEP] = new.first_chunk_mut().unwrap();
    let [a, b, c, d] = OFFSETS.map(|offset| before[at - offset..].first_chunk::<STEP>().unwrap());
    let data = data.as_chunks::<WORD>().0;
    for i in 0..STEP {
        new[i] = u64::from_le_bytes(data[i]) ^ a[i] ^ b[i] ^ c[i] ^ d[i];
    }
}

fn table_crc(crc: u32, data: &[u8]) -> u32 {
    let mut hasher = crc32fast::Hasher::new_with_initial(crc);
    hasher.update(data);
    hasher.finalize()
}
