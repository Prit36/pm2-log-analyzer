//! A raw DEFLATE encoder for callers that know where their data repeats. Worksheet XML is
//! mostly markup seen one row or one cell earlier, so the row writer names the positions to
//! match against, and only cell text is searched for repeats.

use crate::crc;

const MAX_DISTANCE: u32 = 32 * 1024;
const MAX_LENGTH: usize = 258;
const MIN_LENGTH: u32 = 4;
/// Data gathered per block; the previous 32 KiB stay in front of it to match against.
const WINDOW: usize = 256 * 1024;
/// Bytes past the end of the data that fixed-size copies and loads may touch.
pub const SLACK: usize = 64;
const HASH_BITS: u32 = 14;

const LITLEN_SYMBOLS: usize = 286;
const DISTANCE_SYMBOLS: usize = 30;
const FIRST_DISTANCE: usize = LITLEN_SYMBOLS;
const END_OF_BLOCK: usize = 256;
/// Four codewords of this length and 7 leftover bits fit the 64-bit buffer.
const MAX_LITLEN_BITS: usize = 14;
const PRECODE_ORDER: [usize; 19] = [
    16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
];

/// A literal, a match length or a match distance, in one form so that counting and writing
/// them takes no branches: from the low bits, the symbol (distances come after the literals
/// and lengths), the number of extra bits, and the extra bits.
type Token = u32;
const SYMBOL_BITS: u32 = 9;
const EXTRA_COUNT_BITS: u32 = 4;
const SYMBOLS: usize = 1 << SYMBOL_BITS;

const fn token(symbol: usize, extra_bits: u32, extra: u32) -> Token {
    symbol as u32 | extra_bits << SYMBOL_BITS | extra << (SYMBOL_BITS + EXTRA_COUNT_BITS)
}

/// Positions are offsets in the whole stream, so they stay valid when the window moves.
pub struct Deflater {
    data: Vec<u8>,
    len: usize,
    /// Position of `data[0]`.
    base: u32,
    /// Position up to which matches cover the data; what follows is literals so far.
    coded: u32,
    /// Index in `data` where the current block starts.
    block: usize,
    /// The block so far is `tokens[..token_count]`, up to `coded`.
    tokens: Vec<Token>,
    token_count: usize,
    table: Vec<u32>,
    out: BitWriter,
    crc: u32,
    size: u32,
}

impl Deflater {
    pub fn new() -> Deflater {
        Deflater {
            data: vec![0; WINDOW + 64 * 1024],
            len: 0,
            base: 0,
            coded: 0,
            block: 0,
            tokens: vec![0; WINDOW + 64 * 1024],
            token_count: 0,
            table: vec![0; 1 << HASH_BITS],
            out: BitWriter::default(),
            crc: 0,
            size: 0,
        }
    }

    /// Position of the next byte.
    #[inline(always)]
    pub fn position(&self) -> u32 {
        self.base.wrapping_add(self.len as u32)
    }

    #[inline(always)]
    pub fn coded(&self) -> u32 {
        self.coded
    }

    #[inline(always)]
    fn index(&self, position: u32) -> usize {
        position.wrapping_sub(self.base) as usize
    }

    /// Makes room for `len` more bytes and the slack.
    #[inline(always)]
    pub fn reserve(&mut self, len: usize) {
        let needed = self.len + len + SLACK;
        if needed > self.data.len() {
            self.data.resize(needed * 2, 0);
            self.tokens.resize(needed * 2, 0);
        }
    }

    /// Appends the first `len` bytes of `block`.
    #[inline(always)]
    pub fn put<const N: usize>(&mut self, block: &[u8; N], len: usize) {
        *self.data[self.len..].first_chunk_mut().unwrap() = *block;
        self.len += len;
    }

    #[inline(always)]
    pub fn extend(&mut self, bytes: &[u8]) {
        self.data[self.len..self.len + bytes.len()].copy_from_slice(bytes);
        self.len += bytes.len();
    }

    /// Appends the first `len` of `bytes` as whole blocks, which is faster for short text.
    /// `bytes` must hold up to `SLACK` more.
    #[inline(always)]
    pub fn extend_padded(&mut self, bytes: &[u8], len: usize) {
        let mut copied = 0;
        while copied < len {
            let block: &[u8; 32] = bytes[copied..].first_chunk().unwrap();
            *self.data[self.len + copied..].first_chunk_mut().unwrap() = *block;
            copied += 32;
        }
        self.len += len;
    }

    /// Appends up to 32 bytes.
    #[inline(always)]
    pub fn extend_short(&mut self, bytes: &[u8]) {
        let out = &mut self.data[self.len..][..32];
        // Two overlapping copies cover every length from one block to two.
        if !copy_ends::<16>(out, bytes)
            && !copy_ends::<8>(out, bytes)
            && !copy_ends::<4>(out, bytes)
        {
            for (to, &byte) in out.iter_mut().zip(bytes) {
                *to = byte;
            }
        }
        self.len += bytes.len();
    }

    /// Whether a match that starts at the next byte could copy from `from`.
    #[inline(always)]
    pub fn in_reach(&self, from: u32) -> bool {
        let distance = self.position().wrapping_sub(from);
        distance.wrapping_sub(1) < MAX_DISTANCE && distance as usize <= self.len
    }

    /// Appends a copy of up to 32 bytes at `from`, which must be in reach.
    #[inline(always)]
    pub fn repeat(&mut self, from: u32, len: usize) {
        let block: [u8; 32] = *self.data[self.index(from)..].first_chunk().unwrap();
        self.put(&block, len);
    }

    /// How many bytes at `at` repeat those at `from`; 0 if `from` is out of reach.
    #[inline(always)]
    pub fn repeated(&self, at: u32, from: u32) -> u32 {
        let distance = at.wrapping_sub(from);
        let start = self.index(at);
        if distance.wrapping_sub(1) >= MAX_DISTANCE || distance as usize > start {
            return 0;
        }
        let limit = (self.len - start).min(MAX_LENGTH);
        let new = &self.data[start..start + limit + 8];
        let old = &self.data[start - distance as usize..][..limit + 8];
        let mut length = 0;
        while length < limit {
            let a = u64::from_le_bytes(*new[length..].first_chunk().unwrap());
            let b = u64::from_le_bytes(*old[length..].first_chunk().unwrap());
            if a != b {
                length += ((a ^ b).trailing_zeros() / 8) as usize;
                break;
            }
            length += 8;
        }
        length.min(limit) as u32
    }

    /// Codes `length` bytes at `at` as a copy of those at `from`, if that is worth it.
    #[inline(always)]
    pub fn code(&mut self, at: u32, from: u32, length: u32) {
        if length >= MIN_LENGTH {
            self.add_literals(at);
            let pair = self.tokens[self.token_count..].first_chunk_mut().unwrap();
            *pair = [
                LENGTHS[length as usize],
                distance_token(at.wrapping_sub(from)),
            ];
            self.token_count += 2;
            self.coded = at.wrapping_add(length);
        }
    }

    /// Codes the data up to `end` as literals.
    #[inline(always)]
    fn add_literals(&mut self, end: u32) {
        let from = self.index(self.coded);
        let count = end.wrapping_sub(self.coded) as usize;
        let mut done = 0;
        while done < count {
            let bytes: &[u8; 16] = self.data[from + done..].first_chunk().unwrap();
            let tokens = self.tokens[self.token_count + done..].first_chunk_mut();
            *tokens.unwrap() = bytes.map(Token::from);
            done += 16;
        }
        self.token_count += count;
    }

    /// Finds repeats that start in `at..end` through the hash table.
    #[inline(always)]
    pub fn search(&mut self, mut at: u32, end: u32) {
        while end.wrapping_sub(at) as i32 >= MIN_LENGTH as i32 {
            let word = u32::from_le_bytes(*self.data[self.index(at)..].first_chunk().unwrap());
            let slot = (word.wrapping_mul(0x9E37_79B1) >> (32 - HASH_BITS)) as usize;
            let from = std::mem::replace(&mut self.table[slot], at);
            let length = self.repeated(at, from);
            self.code(at, from, length);
            at = at.wrapping_add(if length >= MIN_LENGTH { length } else { 1 });
        }
    }

    /// Writes a block once the window is full.
    #[inline(always)]
    pub fn end_if_full(&mut self) {
        if self.len >= WINDOW {
            self.write_block(false);
            let dropped = self.len - MAX_DISTANCE as usize;
            self.data.copy_within(dropped..self.len, 0);
            self.len = MAX_DISTANCE as usize;
            self.block = self.len;
            self.base = self.base.wrapping_add(dropped as u32);
        }
    }

    /// Ends the stream and returns the CRC-32 and size of its data. The next write starts
    /// another stream.
    pub fn finish(&mut self) -> (u32, u32) {
        self.write_block(true);
        self.out.put(0, self.out.bit_count.wrapping_neg() & 7);
        self.out.flush();
        // `repeated` and `in_reach` never look before `base`, so streams stay independent.
        self.base = self.position();
        self.len = 0;
        self.block = 0;
        (
            std::mem::take(&mut self.crc),
            std::mem::take(&mut self.size),
        )
    }

    pub fn output(&self) -> &[u8] {
        &self.out.bytes[..self.out.len]
    }

    pub fn clear_output(&mut self) {
        self.out.len = 0;
    }

    fn write_block(&mut self, last: bool) {
        self.add_literals(self.position());
        self.coded = self.position();
        let block = &self.data[self.block..self.len];
        self.crc = crc::update(self.crc, block);
        self.size = self.size.wrapping_add(block.len() as u32);

        let tokens = &self.tokens[..self.token_count];
        let mut counts = [0u32; SYMBOLS];
        counts[END_OF_BLOCK] = 1;
        for &token in tokens {
            counts[token as usize % SYMBOLS] += 1;
        }
        let (litlen, distances) = counts.split_at(FIRST_DISTANCE);
        let litlen = huffman_code(litlen, MAX_LITLEN_BITS);
        let distances = huffman_code(&distances[..DISTANCE_SYMBOLS], 15);

        // Local, so that the bit buffer stays in registers.
        let mut out = std::mem::take(&mut self.out);
        // A literal takes at most 14 bits, a match 47 and the header under 400 bytes.
        let bound = out.len + block.len() * 2 + 512;
        if out.bytes.len() < bound {
            out.bytes.resize(bound, 0);
        }
        out.put(u64::from(last) | 2 << 1, 3);
        out.write_header(&litlen, &distances);
        let mut codes = [(0, 0); SYMBOLS];
        codes[..FIRST_DISTANCE].copy_from_slice(&litlen);
        codes[FIRST_DISTANCE..][..DISTANCE_SYMBOLS].copy_from_slice(&distances);
        let (pairs, odd) = tokens.as_chunks::<2>();
        for pair in pairs {
            for &token in pair {
                out.put_token(&codes, token);
            }
            out.flush();
        }
        for &token in odd {
            out.put_token(&codes, token);
        }
        out.put_token(&codes, END_OF_BLOCK as Token);
        out.flush();
        self.out = out;
        self.token_count = 0;
    }
}

/// Compressed bytes are `bytes[..len]`, and up to 63 bits wait for whole bytes.
#[derive(Default)]
struct BitWriter {
    bits: u64,
    bit_count: u32,
    bytes: Vec<u8>,
    len: usize,
}

impl BitWriter {
    #[inline(always)]
    fn put(&mut self, value: u64, count: u32) {
        self.bits |= value << self.bit_count;
        self.bit_count += count;
    }

    #[inline(always)]
    fn put_token(&mut self, codes: &[(u32, u32); SYMBOLS], token: Token) {
        let (code, bits) = codes[token as usize % SYMBOLS];
        let extra_bits = token >> SYMBOL_BITS & ((1 << EXTRA_COUNT_BITS) - 1);
        let extra = token >> (SYMBOL_BITS + EXTRA_COUNT_BITS);
        self.put(
            u64::from(code) | u64::from(extra) << bits,
            bits + extra_bits,
        );
    }

    /// Moves whole bytes out, which leaves at most 7 bits.
    #[inline(always)]
    fn flush(&mut self) {
        *self.bytes[self.len..].first_chunk_mut().unwrap() = self.bits.to_le_bytes();
        self.len += (self.bit_count / 8) as usize;
        self.bits >>= self.bit_count & !7;
        self.bit_count &= 7;
    }

    /// Writes both codes' lengths, run-length coded and then Huffman coded themselves.
    fn write_header(&mut self, litlen: &[(u32, u32)], distances: &[(u32, u32)]) {
        let used = |code: &[(u32, u32)]| code.iter().rposition(|&(_, bits)| bits > 0).unwrap() + 1;
        let litlen_count = used(litlen);
        let distance_count = used(distances);
        let lengths: Vec<u32> = litlen[..litlen_count]
            .iter()
            .chain(&distances[..distance_count])
            .map(|&(_, bits)| bits)
            .collect();

        // Precode symbol, extra value, extra bit count.
        let mut items: Vec<(usize, u32, u32)> = Vec::new();
        for run in lengths.chunk_by(|a, b| a == b) {
            let mut left = run.len();
            let literal = (run[0] as usize, 0, 0);
            if run[0] > 0 {
                items.push(literal);
                left -= 1;
            }
            while left >= 3 {
                let (item, count) = match (run[0], left) {
                    (0, 11..) => ((18, left.min(138) as u32 - 11, 7), left.min(138)),
                    (0, _) => ((17, left as u32 - 3, 3), left),
                    _ => ((16, left.min(6) as u32 - 3, 2), left.min(6)),
                };
                items.push(item);
                left -= count;
            }
            items.extend(std::iter::repeat_n(literal, left));
        }
        let mut counts = [0u32; 19];
        for &(symbol, ..) in &items {
            counts[symbol] += 1;
        }
        let precode = huffman_code(&counts, 7);
        let precode_count = PRECODE_ORDER
            .iter()
            .rposition(|&symbol| precode[symbol].1 > 0)
            .map_or(4, |last| (last + 1).max(4));

        self.put(litlen_count as u64 - 257, 5);
        self.put(distance_count as u64 - 1, 5);
        self.put(precode_count as u64 - 4, 4);
        self.flush();
        for &symbol in &PRECODE_ORDER[..precode_count] {
            self.put(u64::from(precode[symbol].1), 3);
            self.flush();
        }
        for &(symbol, extra, extra_bits) in &items {
            let (code, bits) = precode[symbol];
            self.put(u64::from(code), bits);
            self.put(u64::from(extra), extra_bits);
            self.flush();
        }
    }
}

/// A canonical Huffman code: each symbol's bit-reversed codeword and its length.
fn huffman_code(counts: &[u32], max_bits: usize) -> Vec<(u32, u32)> {
    let mut symbols: Vec<(u32, usize)> = counts
        .iter()
        .enumerate()
        .filter(|&(_, &count)| count > 0)
        .map(|(symbol, &count)| (count, symbol))
        .collect();
    // Decoders want complete codes, which take two symbols.
    for (symbol, _) in counts.iter().enumerate().filter(|&(_, &count)| count == 0) {
        if symbols.len() >= 2 {
            break;
        }
        symbols.push((0, symbol));
    }
    symbols.sort_unstable();
    let per_length = length_histogram(&symbols, max_bits);

    let mut code = vec![(0, 0); counts.len()];
    let mut rarest_first = symbols.iter();
    for bits in (1..=max_bits).rev() {
        for &(_, symbol) in rarest_first.by_ref().take(per_length[bits]) {
            code[symbol].1 = bits as u32;
        }
    }
    let mut next = [0u32; 16];
    for bits in 1..max_bits {
        next[bits + 1] = (next[bits] + per_length[bits] as u32) << 1;
    }
    for (codeword, bits) in code.iter_mut().filter(|(_, bits)| *bits > 0) {
        *codeword = next[*bits as usize].reverse_bits() >> (32 - *bits);
        next[*bits as usize] += 1;
    }
    code
}
/// How many symbols get each codeword length, for symbols sorted by ascending count.
fn length_histogram(symbols: &[(u32, usize)], max_bits: usize) -> [usize; 16] {
    // Two-queue Huffman: the leaves are sorted, and inner nodes get made in order.
    let leaves = symbols.len();
    let nodes = 2 * leaves - 1;
    let mut weights: Vec<u32> = symbols.iter().map(|&(count, _)| count).collect();
    let mut parents = vec![0; nodes];
    let (mut leaf, mut inner) = (0, leaves);
    for node in leaves..nodes {
        let mut weight = 0;
        for _ in 0..2 {
            let lightest = if leaf < leaves && (inner >= node || weights[leaf] <= weights[inner]) {
                &mut leaf
            } else {
                &mut inner
            };
            weight += weights[*lightest];
            parents[*lightest] = node;
            *lightest += 1;
        }
        weights.push(weight);
    }
    let mut depths = vec![0; nodes];
    let mut per_length = [0; 16];
    for node in (0..nodes - 1).rev() {
        depths[node] = depths[parents[node]] + 1;
        if node < leaves {
            per_length[depths[node].min(max_bits)] += 1;
        }
    }
    // Leaves cut to `max_bits` take too much of the code, so shorter ones get longer.
    let mut used: usize = (1..=max_bits)
        .map(|bits| per_length[bits] << (max_bits - bits))
        .sum();
    while used > 1 << max_bits {
        let bits = (1..max_bits).rfind(|&bits| per_length[bits] > 0).unwrap();
        per_length[bits] -= 1;
        per_length[bits + 1] += 2;
        per_length[max_bits] -= 1;
        used -= 1;
    }
    per_length
}

#[inline(always)]
fn copy_ends<const N: usize>(out: &mut [u8], bytes: &[u8]) -> bool {
    let (Some(first), Some(last)) = (bytes.first_chunk::<N>(), bytes.last_chunk::<N>()) else {
        return false;
    };
    *out.first_chunk_mut().unwrap() = *first;
    *out[bytes.len() - N..].first_chunk_mut().unwrap() = *last;
    true
}

/// The token of each match length.
const LENGTHS: [Token; MAX_LENGTH + 1] = {
    let mut table = [token(285, 0, 0); MAX_LENGTH + 1];
    let mut length = 3;
    while length < MAX_LENGTH {
        let offset = length as u32 - 3;
        let extra_bits = if offset < 8 { 0 } else { offset.ilog2() - 2 };
        table[length] = token(
            (257 + 4 * extra_bits + (offset >> extra_bits)) as usize,
            extra_bits,
            offset & ((1 << extra_bits) - 1),
        );
        length += 1;
    }
    table
};

#[inline(always)]
fn distance_token(distance: u32) -> Token {
    let offset = distance - 1;
    if offset < 4 {
        return token(FIRST_DISTANCE + offset as usize, 0, 0);
    }
    let extra_bits = offset.ilog2() - 1;
    let symbol = 2 * extra_bits + (offset >> extra_bits);
    token(
        FIRST_DISTANCE + symbol as usize,
        extra_bits,
        offset & ((1 << extra_bits) - 1),
    )
}
