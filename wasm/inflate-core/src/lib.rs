//! Deflate decoding: a stream from its start on, in pieces of any size ([`Inflater`]), or
//! one chunk out of its middle (the rapidgzip technique).
//!
//! For the latter, a worker finds the first dynamic Huffman block that starts in its chunk and decodes
//! from there to the next chunk's start. The 32 KiB window before a chunk is unknown
//! while it decodes, so back-references into it are written as 16-bit markers
//! (`256 + window index`) until the last 32 KiB of output holds no markers; from then on
//! the chunk decodes into plain bytes. The markers are replaced once the window is known.
//!
//! The desktop app runs the chunks on threads (`par_inflate.rs`), the browser on
//! Web Workers (`ChunkInflater` in `zip-core`).

mod gzip;
mod stream;

pub use gzip::{Gunzip, gunzip, header_length};
pub use stream::{Inflater, Status, inflate};

use simd_core::{COPY_SLACK, copy_match};
use std::sync::atomic::AtomicBool;
use std::sync::atomic::Ordering::Relaxed;

/// Back-references reach at most this far.
pub const WINDOW: usize = 32 * 1024;
const LIT_ROOT: u32 = 11;
const DIST_ROOT: u32 = 8;
const CLEN_ROOT: u32 = 7;

// Table entry: bits 0-7 bits to consume (code plus extra bits), 8-12 code length (or
// subtable bits), 13-15 and 31 kind, 16-30 value (literal, base, or subtable offset).
const LITERAL: u32 = 1 << 31;
/// Anything but a literal or a base: the end of a block, a subtable or no code at all.
const SPECIAL: u32 = 1 << 15;
const SUBTABLE: u32 = 1 << 14;
const END: u32 = 1 << 13;
const BAD: u32 = SPECIAL;

/// The entry of a symbol whose code is `len` bits long, followed by `extra` bits.
#[inline(always)]
const fn with_len(symbol: u32, len: u32) -> u32 {
    // `symbol` holds its extra bits in the low byte.
    symbol + (len << 8 | len)
}

const LEN_BASE: [u16; 29] = [
    3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131,
    163, 195, 227, 258,
];
const LEN_EXTRA: [u8; 29] = [
    0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
];
const DIST_BASE: [u16; 30] = [
    1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537,
    2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
];
const DIST_EXTRA: [u8; 30] = [
    0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13,
    13,
];
const CLEN_ORDER: [usize; 19] = [
    16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
];

fn lit_symbol(sym: usize) -> u32 {
    match sym {
        0..=255 => LITERAL | (sym as u32) << 16,
        256 => SPECIAL | END,
        257..=285 => u32::from(LEN_BASE[sym - 257]) << 16 | u32::from(LEN_EXTRA[sym - 257]),
        _ => BAD,
    }
}

fn dist_symbol(sym: usize) -> u32 {
    if sym < 30 {
        u32::from(DIST_BASE[sym]) << 16 | u32::from(DIST_EXTRA[sym])
    } else {
        BAD
    }
}

fn clen_symbol(sym: usize) -> u32 {
    (sym as u32) << 16
}

#[derive(Clone, Copy, PartialEq)]
enum Code {
    Lengths,
    Literals,
    Distances,
}

/// Build a two-level decode table with zlib's acceptance rules. Returns false for
/// an over-subscribed or (disallowed) incomplete code.
fn build(table: &mut Vec<u32>, lens: &[u8], root: u32, code: Code) -> bool {
    let mut count = [0usize; 16];
    for &len in lens {
        count[len as usize] += 1;
    }
    let unused = std::mem::take(&mut count[0]);
    let root_size = 1usize << root;
    table.clear();
    let max = match count.iter().rposition(|&n| n > 0) {
        Some(max) => max as u32,
        None => {
            // No symbols at all: any use fails. Only a distance code may be empty.
            table.resize(root_size, BAD);
            return code == Code::Distances;
        }
    };
    let mut left: i32 = 1;
    for &n in &count[1..] {
        left = (left << 1) - n as i32;
        if left < 0 {
            return false;
        }
    }

    let symbol = match code {
        Code::Lengths => clen_symbol,
        Code::Literals => lit_symbol,
        Code::Distances => dist_symbol,
    };
    if left > 0 {
        // The only incomplete code allowed has a single symbol, one bit long.
        if code == Code::Lengths || max != 1 {
            return false;
        }
        let only = lens.iter().position(|&len| len == 1).expect("counted");
        table.resize(root_size, BAD);
        table
            .iter_mut()
            .step_by(2)
            .for_each(|slot| *slot = with_len(symbol(only), 1));
        return true;
    }

    // Symbols in code order: by length, then by value.
    let mut next = [0usize; 16];
    for len in 1..15 {
        next[len + 1] = next[len] + count[len];
    }
    let mut sorted = [0u16; 320];
    for (sym, &len) in lens.iter().enumerate() {
        if len > 0 {
            sorted[next[len as usize]] = sym as u16;
            next[len as usize] += 1;
        }
    }
    let mut sorted = sorted[..lens.len() - unused].iter();

    // Codes are read from their first bit on, so the table is indexed by reversed codes.
    // It starts with the shortest length and doubles with every longer one.
    table.resize(root_size, 0);
    let mut code: usize = 0;
    let mut size = 1;
    for len in 1..=max.min(root) {
        table.copy_within(..size, size);
        size *= 2;
        for &sym in sorted.by_ref().take(count[len as usize]) {
            table[code] = with_len(symbol(sym as usize), len);
            code = next_reversed(code, size);
        }
    }
    while size < root_size {
        table.copy_within(..size, size);
        size *= 2;
    }
    let mut prefix = usize::MAX;
    let mut sub_base = 0;
    let mut sub_bits;
    for len in root + 1..=max {
        for taken in 0..count[len as usize] {
            let &sym = sorted.next().expect("counted");
            if code & (root_size - 1) != prefix {
                prefix = code & (root_size - 1);
                // As many bits as the codes that share this prefix need.
                sub_bits = len - root;
                let mut room = (1i32 << sub_bits) - (count[len as usize] - taken) as i32;
                while room > 0 {
                    sub_bits += 1;
                    room = (room << 1) - count[(root + sub_bits) as usize] as i32;
                }
                sub_base = table.len();
                table.resize(sub_base + (1 << sub_bits), BAD);
                table[prefix] = (sub_base as u32) << 16 | SPECIAL | SUBTABLE | sub_bits << 8 | root;
            }
            let entry = with_len(symbol(sym as usize), len - root);
            table[sub_base + (code >> root)..]
                .iter_mut()
                .step_by(1 << (len - root))
                .for_each(|slot| *slot = entry);
            code = next_reversed(code, 1 << len);
        }
        // A longer code continues the last one with a zero bit, which reads the same.
    }
    true
}

/// The code after `code` among those of one length, all bit-reversed and below `size`.
#[inline(always)]
fn next_reversed(code: usize, size: usize) -> usize {
    // Adding one clears the trailing ones, which reversed are the leading ones.
    let Some(bit) = (code ^ (size - 1)).checked_ilog2() else {
        return 0;
    };
    code & ((1 << bit) - 1) | 1 << bit
}

struct Bits<'a> {
    data: &'a [u8],
    pos: usize,
}

impl Bits<'_> {
    /// At least 57 bits starting at `pos`; zeros past the end of the input.
    #[inline(always)]
    fn peek(&self) -> u64 {
        let byte = self.pos >> 3;
        let word = if byte + 8 <= self.data.len() {
            // SAFETY: bounds checked just above.
            u64::from_le(unsafe { (self.data.as_ptr().add(byte) as *const u64).read_unaligned() })
        } else {
            let mut buf = [0u8; 8];
            if byte < self.data.len() {
                let tail = &self.data[byte..];
                buf[..tail.len()].copy_from_slice(tail);
            }
            u64::from_le_bytes(buf)
        };
        word >> (self.pos & 7)
    }

    #[inline(always)]
    fn take(&mut self, n: u32) -> u32 {
        let v = (self.peek() & ((1u64 << n) - 1)) as u32;
        self.pos += n as usize;
        v
    }

    /// Read one code, without its extra bits, and return its entry.
    #[inline(always)]
    fn symbol(&mut self, table: &[u32], root: u32) -> u32 {
        let mut entry = table[low(self.peek(), root) as usize];
        if entry & SUBTABLE != 0 && entry & LITERAL == 0 {
            self.pos += root as usize;
            entry = table[(entry >> 16) as usize + low(self.peek(), (entry >> 8) & 31) as usize];
        }
        self.pos += ((entry >> 8) & 31) as usize;
        entry
    }

    /// The base of `entry` plus its extra bits, which follow the code just read.
    #[inline(always)]
    fn value(&mut self, entry: u32) -> usize {
        (entry >> 16) as usize + self.take((entry & 0xFF) - ((entry >> 8) & 31)) as usize
    }

    fn overrun(&self) -> bool {
        self.pos > self.data.len() * 8
    }
}

trait Sym: Copy + 'static {
    fn lit(byte: u32) -> Self;
}
impl Sym for u8 {
    #[inline(always)]
    fn lit(byte: u32) -> Self {
        byte as u8
    }
}
impl Sym for u16 {
    #[inline(always)]
    fn lit(byte: u32) -> Self {
        byte as u16
    }
}

/// Free slots past the output while a block decodes: the longest match, what its copy
/// writes past it, and three literals.
const SLACK: usize = 258 + COPY_SLACK + 3;

/// At least 57 bits from bit `pos`; zeros past the end of `data`.
#[inline(always)]
fn load(data: &[u8], pos: usize) -> u64 {
    let byte = pos >> 3;
    let word = if byte + 8 <= data.len() {
        // SAFETY: bounds checked just above.
        u64::from_le(unsafe { (data.as_ptr().add(byte) as *const u64).read_unaligned() })
    } else {
        let mut buf = [0u8; 8];
        if byte < data.len() {
            let tail = &data[byte..];
            buf[..tail.len()].copy_from_slice(tail);
        }
        u64::from_le_bytes(buf)
    };
    word >> (pos & 7)
}

/// The low `count` bits of `bits`.
#[inline(always)]
fn low(bits: u64, count: u32) -> u64 {
    #[cfg(all(target_arch = "x86_64", target_feature = "bmi2"))]
    // SAFETY: the build targets the instruction.
    unsafe {
        std::arch::x86_64::_bzhi_u64(bits, count)
    }
    #[cfg(not(all(target_arch = "x86_64", target_feature = "bmi2")))]
    {
        bits & ((1 << (count & 63)) - 1)
    }
}

/// Decode one Huffman block body. `Err` on any invalid code or distance.
#[inline(always)]
fn body<T: Sym>(
    br: &mut Bits,
    lit: &[u32],
    dist: &[u32],
    out: &mut Vec<T>,
    limit: usize,
    abort: &AtomicBool,
) -> Result<(), ()> {
    assert!(lit.len() >= 1 << LIT_ROOT && dist.len() >= 1 << DIST_ROOT);
    let data = br.data;
    loop {
        if out.len() > limit || abort.load(Relaxed) {
            return Err(());
        }
        if out.capacity() - out.len() < 2 * SLACK {
            out.reserve(out.len().max(1 << 20));
        }
        let done = if br.pos / 8 + FAST_INPUT < data.len() {
            let (room, mut n) = (out.capacity(), out.len());
            // SAFETY: the vector has this room, and every slot below n was written.
            unsafe {
                let done = fast(br, lit, dist, out.as_mut_ptr(), &mut n, room);
                out.set_len(n);
                done
            }
        } else {
            careful(br, lit, dist, out)
        }?;
        if done {
            return Ok(());
        }
    }
}

/// Input that must be left for `fast`.
const FAST_INPUT: usize = 64;

/// Decode until the block ends (`true`), or the input or the room at `base` is nearly used
/// up. `written` is how many symbols are there already.
///
/// # Safety
/// `base` must be valid for writing `room` symbols, and at least `SLACK` of them must be
/// free. There must be `FAST_INPUT` bytes of input left.
#[inline(always)]
unsafe fn fast<T: Sym>(
    br: &mut Bits,
    lit: &[u32],
    dist: &[u32],
    base: *mut T,
    written: &mut usize,
    room: usize,
) -> Result<bool, ()> {
    let data = br.data;
    // SAFETY: the caller's promises keep these in bounds.
    let (input_end, room) = unsafe { (data.as_ptr().add(data.len() - 32), base.add(room - SLACK)) };
    // Pointers rather than indexes, since x86 has few registers for all the state.
    let mut from = data.as_ptr().wrapping_add(br.pos >> 3);
    let mut to = base.wrapping_add(*written);
    let mut bits: u64 = 0;
    // Only the low byte counts: subtracting whole entries leaves garbage above it.
    let mut left: u32 = 0;
    macro_rules! refill {
        () => {
            // SAFETY: `from` advances at most 8 bytes a refill and at most 3 refills pass
            // between two checks against `input_end`, which leaves 32 bytes.
            let word = unsafe { from.cast::<u64>().read_unaligned() };
            bits |= u64::from_le(word) << (left & 63);
            from = from.wrapping_add(7 - ((left >> 3) & 7) as usize);
            left |= 56;
        };
    }
    macro_rules! consume {
        ($entry:expr) => {
            bits >>= $entry & 63;
            left = left.wrapping_sub($entry);
        };
    }
    macro_rules! root {
        ($table:expr, $root:expr) => {
            // SAFETY: the caller checked that the table holds `1 << root` entries.
            unsafe { *$table.get_unchecked(low(bits, $root) as usize) }
        };
    }
    macro_rules! sub {
        ($table:expr, $entry:expr) => {
            // SAFETY: `build` sized every subtable to `1 << sub_bits` entries.
            unsafe {
                *$table
                    .get_unchecked(($entry >> 16) as usize + low(bits, ($entry >> 8) & 31) as usize)
            }
        };
    }
    // The base of an entry plus its extra bits, which follow the code in `$bits`.
    macro_rules! value {
        ($entry:expr, $bits:expr) => {
            // Bit 13 is not set in these entries, and a mask of 6 bits comes for free.
            ($entry >> 16) as usize + (low($bits, $entry & 0xFF) >> (($entry >> 8) & 63)) as usize
        };
    }
    macro_rules! push {
        ($entry:expr) => {
            // SAFETY: `to < room` at the last check, and an iteration writes less than `SLACK`.
            unsafe { *to = T::lit(($entry >> 16) & 0xFF) };
            to = to.wrapping_add(1);
        };
    }
    refill!();
    let skipped = (br.pos & 7) as u32;
    bits >>= skipped;
    left -= skipped;
    refill!();
    let mut entry = root!(lit, LIT_ROOT);
    let result = loop {
        if from >= input_end || to >= room {
            break Ok(false);
        }
        // At least 56 bits: three literals from the root table, or two before a length with
        // its extra bits (20). What is left holds the next root lookup, which is made before
        // each refill, as waiting for the refill's load would double its latency.
        let mut saved = bits;
        consume!(entry);
        if entry & LITERAL != 0 {
            push!(entry);
            entry = root!(lit, LIT_ROOT);
            saved = bits;
            consume!(entry);
            if entry & LITERAL != 0 {
                push!(entry);
                entry = root!(lit, LIT_ROOT);
                saved = bits;
                consume!(entry);
                if entry & LITERAL != 0 {
                    push!(entry);
                    entry = root!(lit, LIT_ROOT);
                    refill!();
                    continue;
                }
            }
        }
        if entry & SPECIAL != 0 {
            if entry & SUBTABLE == 0 {
                break if entry & END != 0 { Ok(true) } else { Err(()) };
            }
            entry = sub!(lit, entry);
            saved = bits;
            consume!(entry);
            if entry & LITERAL != 0 {
                push!(entry);
                entry = root!(lit, LIT_ROOT);
                refill!();
                continue;
            }
            if entry & SPECIAL != 0 {
                break if entry & END != 0 { Ok(true) } else { Err(()) };
            }
        }
        let length = value!(entry, saved);

        entry = root!(dist, DIST_ROOT);
        if entry & SPECIAL != 0 {
            if entry & SUBTABLE == 0 {
                break Err(());
            }
            refill!();
            consume!(entry);
            entry = sub!(dist, entry);
            if entry & SPECIAL != 0 {
                break Err(());
            }
        } else if left & 0xFF < DIST_ROOT + 13 + LIT_ROOT {
            // Rare, and a predicted branch does not hold up what follows like a refill does.
            refill!();
        }
        let distance = value!(entry, bits);
        consume!(entry);
        // SAFETY: both point into the output.
        let before = unsafe { to.offset_from_unsigned(base) };
        if distance > before {
            break Err(());
        }
        // Looking the next symbol up before the copy lets both run side by side.
        entry = root!(lit, LIT_ROOT);
        refill!();
        // SAFETY: `distance` was checked, and the match and what its copy writes past it fit
        // in SLACK.
        unsafe { copy_match(to, before, distance, length) };
        to = to.wrapping_add(length);
    };
    // SAFETY: the pointers never left the buffers.
    unsafe {
        *written = to.offset_from_unsigned(base);
        br.pos = from.offset_from_unsigned(data.as_ptr()) * 8 - (left & 0xFF) as usize;
    }
    result
}

/// `fast` one symbol at a time, for the end of the input.
fn careful<T: Sym>(br: &mut Bits, lit: &[u32], dist: &[u32], out: &mut Vec<T>) -> Result<bool, ()> {
    while out.capacity() - out.len() > SLACK {
        let entry = br.symbol(lit, LIT_ROOT);
        if entry & LITERAL != 0 {
            out.push(T::lit((entry >> 16) & 0xFF));
            continue;
        }
        if entry & SPECIAL != 0 {
            return if entry & END != 0 && !br.overrun() {
                Ok(true)
            } else {
                Err(())
            };
        }
        let length = br.value(entry);
        let entry = br.symbol(dist, DIST_ROOT);
        if entry & SPECIAL != 0 {
            return Err(());
        }
        let distance = br.value(entry);
        let n = out.len();
        if distance > n || br.overrun() {
            return Err(());
        }
        // SAFETY: distance <= n, and the match and what its copy writes past it fit in SLACK.
        unsafe {
            copy_match(out.as_mut_ptr().add(n), n, distance, length);
            out.set_len(n + length);
        }
    }
    Ok(false)
}

/// Huffman tables, reused between chunks.
pub struct Decoder {
    lit: Vec<u32>,
    dist: Vec<u32>,
    clen: Vec<u32>,
    fixed_lit: Vec<u32>,
    fixed_dist: Vec<u32>,
    lens: [u8; 320],
}

impl Default for Decoder {
    fn default() -> Self {
        Self::new()
    }
}

impl Decoder {
    pub fn new() -> Self {
        let mut fixed = [0u8; 288];
        fixed[..144].fill(8);
        fixed[144..256].fill(9);
        fixed[256..280].fill(7);
        fixed[280..].fill(8);
        let mut fixed_lit = Vec::new();
        build(&mut fixed_lit, &fixed, LIT_ROOT, Code::Literals);
        let mut fixed_dist = Vec::new();
        build(&mut fixed_dist, &[5u8; 32], DIST_ROOT, Code::Distances);
        Self {
            lit: Vec::new(),
            dist: Vec::new(),
            clen: Vec::new(),
            fixed_lit,
            fixed_dist,
            lens: [0; 320],
        }
    }

    /// Read a dynamic block header (after BFINAL/BTYPE) into `lit`/`dist`.
    fn read_dynamic(&mut self, br: &mut Bits) -> bool {
        let w = br.peek();
        let nlen = (w & 31) as usize + 257;
        let ndist = ((w >> 5) & 31) as usize + 1;
        let ncode = ((w >> 10) & 15) as usize + 4;
        br.pos += 14;
        if nlen > 286 || ndist > 30 {
            return false;
        }
        let mut clens = [0u8; 19];
        for &slot in &CLEN_ORDER[..ncode] {
            clens[slot] = br.take(3) as u8;
        }
        if !build(&mut self.clen, &clens, CLEN_ROOT, Code::Lengths) {
            return false;
        }
        let total = nlen + ndist;
        let mut i = 0;
        while i < total {
            let e = br.symbol(&self.clen, CLEN_ROOT);
            if e & SPECIAL != 0 {
                return false;
            }
            let sym = e >> 16;
            let (value, repeat) = match sym {
                0..=15 => (sym as u8, 1),
                16 => {
                    if i == 0 {
                        return false;
                    }
                    (self.lens[i - 1], 3 + br.take(2) as usize)
                }
                17 => (0, 3 + br.take(3) as usize),
                _ => (0, 11 + br.take(7) as usize),
            };
            if i + repeat > total {
                return false;
            }
            self.lens[i..i + repeat].fill(value);
            i += repeat;
        }
        if br.overrun() || self.lens[256] == 0 {
            return false;
        }
        let (lit_lens, dist_lens) = self.lens[..total].split_at(nlen);
        build(&mut self.lit, lit_lens, LIT_ROOT, Code::Literals)
            && build(&mut self.dist, dist_lens, DIST_ROOT, Code::Distances)
    }

    /// Decode one block starting at its header. Returns whether it was final.
    fn block<T: Sym>(
        &mut self,
        br: &mut Bits,
        out: &mut Vec<T>,
        limit: usize,
        abort: &AtomicBool,
    ) -> Result<bool, ()> {
        if abort.load(Relaxed) {
            return Err(());
        }
        let header = br.take(3);
        let last = header & 1 == 1;
        match header >> 1 {
            0 => {
                br.pos = (br.pos + 7) & !7;
                let start = br.pos / 8;
                if start + 4 > br.data.len() {
                    return Err(());
                }
                let d = &br.data[start..];
                let len = usize::from(u16::from_le_bytes([d[0], d[1]]));
                let nlen = u16::from_le_bytes([d[2], d[3]]);
                if len as u16 != !nlen || start + 4 + len > br.data.len() || out.len() > limit {
                    return Err(());
                }
                out.extend(d[4..4 + len].iter().map(|&b| T::lit(u32::from(b))));
                br.pos += (4 + len) * 8;
            }
            1 => body(br, &self.fixed_lit, &self.fixed_dist, out, limit, abort)?,
            2 => {
                if !self.read_dynamic(br) {
                    return Err(());
                }
                body(br, &self.lit, &self.dist, out, limit, abort)?;
            }
            _ => return Err(()),
        }
        Ok(last)
    }
}

fn markers() -> impl Iterator<Item = u16> {
    (0..WINDOW as u16).map(|i| 256 + i)
}

/// Bit `i` is set when a non-final dynamic block header can start at bit `i` of `word`:
/// BFINAL=0, BTYPE=2, HLIT <= 29, HDIST <= 29. Only the low 51 bits are certain.
fn header_starts(word: u64) -> u64 {
    let four = |at: u32| {
        let pair = word >> at & word >> (at + 1);
        pair & pair >> 2
    };
    !word & !(word >> 1) & word >> 2 & !four(4) & !four(9)
}

/// Kraft sums of four 3-bit code lengths, in 128ths.
static KRAFT: [u16; 4096] = {
    let mut sums = [0; 4096];
    let mut lens = 0;
    while lens < 4096 {
        let mut at = 0;
        while at < 12 {
            let len = lens >> at & 7;
            if len > 0 {
                sums[lens] += 128 >> len;
            }
            at += 3;
        }
        lens += 1;
    }
    sums
};

/// Room for every 16-bit symbol, and for the 4 bytes a wide lookup of the last one reads.
const SYMBOLS: usize = (1 << 16) + 3;

/// The byte every 16-bit symbol stands for: bytes 0-255 as they are, then the window.
pub struct Symbols(Box<[u8; SYMBOLS]>);

impl Default for Symbols {
    fn default() -> Self {
        let mut bytes = Box::new([0; SYMBOLS]);
        for (byte, slot) in bytes[..256].iter_mut().enumerate() {
            *slot = byte as u8;
        }
        Self(bytes)
    }
}

impl Symbols {
    /// Read the markers from `window` from now on.
    pub fn set_window(&mut self, window: &[u8; WINDOW]) {
        self.0[256..256 + WINDOW].copy_from_slice(window);
    }

    #[inline(always)]
    pub fn byte(&self, symbol: u16) -> u8 {
        self.0[usize::from(symbol)]
    }

    /// Write the byte of each of the `count` symbols at `from` to `to`.
    ///
    /// # Safety
    /// `from` must be valid for reading `count` symbols and `to` for writing `count` bytes.
    /// They may overlap when `to` is not past `from`.
    pub unsafe fn resolve(&self, from: *const u16, to: *mut u8, count: usize) {
        const STEP: usize = 16;
        let mut at = 0;
        // SAFETY: in bounds by the caller's promise. Each step reads its symbols before it
        // writes their bytes, which take less room, so it never overwrites unread ones.
        unsafe {
            while at + STEP <= count {
                let symbols = from.add(at).cast::<[u16; STEP]>().read_unaligned();
                let bytes = self.bytes(symbols);
                to.add(at).cast::<[u8; STEP]>().write_unaligned(bytes);
                at += STEP;
            }
            while at < count {
                to.add(at).write(self.byte(from.add(at).read()));
                at += 1;
            }
        }
    }

    #[cfg(not(all(target_arch = "x86_64", target_feature = "avx2")))]
    #[inline(always)]
    fn bytes(&self, symbols: [u16; 16]) -> [u8; 16] {
        // Two independent u64 lookups avoid u128 packing on Wasm32.
        let lo = u64::from(self.byte(symbols[0]))
            | u64::from(self.byte(symbols[1])) << 8
            | u64::from(self.byte(symbols[2])) << 16
            | u64::from(self.byte(symbols[3])) << 24
            | u64::from(self.byte(symbols[4])) << 32
            | u64::from(self.byte(symbols[5])) << 40
            | u64::from(self.byte(symbols[6])) << 48
            | u64::from(self.byte(symbols[7])) << 56;
        let hi = u64::from(self.byte(symbols[8]))
            | u64::from(self.byte(symbols[9])) << 8
            | u64::from(self.byte(symbols[10])) << 16
            | u64::from(self.byte(symbols[11])) << 24
            | u64::from(self.byte(symbols[12])) << 32
            | u64::from(self.byte(symbols[13])) << 40
            | u64::from(self.byte(symbols[14])) << 48
            | u64::from(self.byte(symbols[15])) << 56;
        let mut out = [0u8; 16];
        out[..8].copy_from_slice(&lo.to_le_bytes());
        out[8..].copy_from_slice(&hi.to_le_bytes());
        out
    }

    #[cfg(all(target_arch = "x86_64", target_feature = "avx2"))]
    #[inline(always)]
    fn bytes(&self, symbols: [u16; 16]) -> [u8; 16] {
        use std::arch::x86_64::*;
        // SAFETY: a symbol is at most 65,535, and the table is 3 bytes longer than that.
        unsafe {
            let [low, high] = std::mem::transmute::<[u16; 16], [__m128i; 2]>(symbols);
            let lookup = |symbols| {
                let words = _mm256_i32gather_epi32::<1>(
                    self.0.as_ptr().cast(),
                    _mm256_cvtepu16_epi32(symbols),
                );
                _mm256_and_si256(words, _mm256_set1_epi32(0xFF))
            };
            // Packing works per 128-bit half, so the quarters have to be put in order.
            let pairs = _mm256_permute4x64_epi64::<0b11_01_10_00>(_mm256_packus_epi32(
                lookup(low),
                lookup(high),
            ));
            let bytes = _mm_packus_epi16(
                _mm256_castsi256_si128(pairs),
                _mm256_extracti128_si256::<1>(pairs),
            );
            std::mem::transmute::<__m128i, [u8; 16]>(bytes)
        }
    }
}

/// First bit position in `from..to` where a non-final dynamic block header is valid.
fn find_candidate(dec: &mut Decoder, data: &[u8], from: usize, to: usize) -> Option<usize> {
    const STEP: usize = 48;
    let mut base = from;
    while base < to {
        let mut starts = header_starts(load(data, base)) & ((1 << STEP) - 1);
        while starts != 0 {
            let pos = base + starts.trailing_zeros() as usize;
            starts &= starts - 1;
            if pos >= to {
                return None;
            }
            // The code-length code must be complete (Kraft sum of exactly 1).
            let ncode = (load(data, pos + 13) & 15) as u32 + 4;
            let lens = low(load(data, pos + 17), 3 * ncode);
            let kraft: u16 = (0..5)
                .map(|four| KRAFT[(lens >> (12 * four) & 4095) as usize])
                .sum();
            if kraft == 128 {
                let mut br = Bits { data, pos: pos + 3 };
                if dec.read_dynamic(&mut br) {
                    return Some(pos);
                }
            }
        }
        base += STEP;
    }
    None
}

pub enum Start<'w> {
    /// The stream's first block: no window.
    First,
    /// Unknown window: back-references into it become markers.
    Markers,
    /// The 32 KiB before this chunk.
    Known(&'w [u8; WINDOW]),
}

pub struct Decoded {
    /// Bit where the next block starts.
    pub end: usize,
    /// Whether the stream's final block was decoded.
    pub last: bool,
    /// Where real output starts in `narrow` (after the window prefix).
    pub narrow_from: usize,
}

/// Decode blocks from `start` until one would start at or past `stop`. `wide`
/// holds marker-mode output (after its 32 KiB of markers), `narrow` the bytes
/// decoded once no markers remain in the window. `Err` carries how many blocks
/// decoded before the failure.
#[allow(clippy::too_many_arguments)]
pub fn decode(
    dec: &mut Decoder,
    data: &[u8],
    start: usize,
    stop: usize,
    mode: Start,
    wide: &mut Vec<u16>,
    narrow: &mut Vec<u8>,
    hint: usize,
    limit: usize,
    abort: &AtomicBool,
) -> Result<Decoded, usize> {
    wide.clear();
    narrow.clear();
    let mut br = Bits { data, pos: start };
    let mut blocks: usize = 0;
    let mut narrow_from = 0;
    match mode {
        Start::First => narrow.reserve(hint + SLACK),
        Start::Known(window) => {
            narrow.reserve(WINDOW + hint + SLACK);
            narrow.extend_from_slice(window);
            narrow_from = WINDOW;
        }
        Start::Markers => {
            wide.reserve(WINDOW + hint + SLACK);
            wide.extend(markers());
            loop {
                if br.pos >= stop {
                    return Ok(Decoded {
                        end: br.pos,
                        last: false,
                        narrow_from,
                    });
                }
                let last = dec.block(&mut br, wide, limit, abort).map_err(|_| blocks)?;
                blocks += 1;
                if last {
                    return Ok(Decoded {
                        end: br.pos,
                        last,
                        narrow_from,
                    });
                }
                let tail = &wide[wide.len() - WINDOW..];
                if wide.len() >= 2 * WINDOW && tail.iter().all(|&v| v < 256) {
                    narrow.reserve(WINDOW + hint.saturating_sub(wide.len()) + SLACK);
                    narrow.extend(tail.iter().map(|&v| v as u8));
                    narrow_from = WINDOW;
                    break;
                }
            }
        }
    }
    loop {
        if br.pos >= stop {
            return Ok(Decoded {
                end: br.pos,
                last: false,
                narrow_from,
            });
        }
        let last = dec
            .block(&mut br, narrow, limit, abort)
            .map_err(|_| blocks)?;
        blocks += 1;
        if last {
            return Ok(Decoded {
                end: br.pos,
                last,
                narrow_from,
            });
        }
    }
}

/// Decode from the first plausible block start in `from..to` with an unknown
/// window. A candidate whose first two blocks do not decode is skipped.
#[allow(clippy::too_many_arguments)]
pub fn speculate(
    dec: &mut Decoder,
    data: &[u8],
    from: usize,
    to: usize,
    stop: usize,
    wide: &mut Vec<u16>,
    narrow: &mut Vec<u8>,
    hint: usize,
    limit: usize,
    abort: &AtomicBool,
) -> Option<(usize, Decoded)> {
    let mut pos = from;
    while let Some(candidate) = find_candidate(dec, data, pos, to) {
        match decode(
            dec,
            data,
            candidate,
            stop,
            Start::Markers,
            wide,
            narrow,
            hint,
            limit,
            abort,
        ) {
            Ok(decoded) => return Some((candidate, decoded)),
            Err(blocks) if blocks < 2 => pos = candidate + 1,
            Err(_) => return None,
        }
    }
    None
}
