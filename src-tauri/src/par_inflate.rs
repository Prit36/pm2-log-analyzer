//! Parallel decoding of one raw deflate stream (the rapidgzip technique).
//!
//! The compressed bytes are cut into chunks. Each worker finds the first dynamic
//! Huffman block that starts in its chunk and decodes from there to the next
//! chunk's start. The 32 KiB window before a chunk is unknown while it decodes, so
//! back-references into it are written as 16-bit markers (`256 + window index`)
//! until the last 32 KiB of output holds no markers; from then on the chunk decodes
//! into plain bytes. Once every chunk is done the windows are known in order, the
//! markers are replaced, and the chunks are copied into one buffer in parallel.
//!
//! The result is only trusted when the chunk boundaries line up, the stream ends,
//! the size matches and the CRC-32 matches the caller's; otherwise callers fall
//! back to a sequential decoder.

use std::sync::atomic::AtomicBool;
use std::sync::atomic::Ordering::Relaxed;

const WINDOW: usize = 32 * 1024;
/// Compressed bytes per chunk. Small chunks keep each worker's output in cache;
/// 64-256 KiB measured alike, larger chunks were slower.
const CHUNK_BYTES: usize = 128 * 1024;
/// Below this much compressed input libdeflate alone finishes in a few ms.
const MIN_INPUT: usize = 4 * 1024 * 1024;
const LIT_ROOT: u32 = 10;
const DIST_ROOT: u32 = 8;
const CLEN_ROOT: u32 = 7;

// Table entry: bits 0-3 code length, 4-7 extra bits (or subtable bits), 8-10 kind,
// 16-31 value (literal, base, or subtable offset).
const K_LIT: u32 = 0;
const K_LEN: u32 = 1;
const K_END: u32 = 2;
const K_SUB: u32 = 3;
const K_BAD: u32 = 4;
const BAD: u32 = K_BAD << 8;

#[inline(always)]
const fn entry(extra: u32, kind: u32, value: u32) -> u32 {
    extra << 4 | kind << 8 | value << 16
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
        0..=255 => entry(0, K_LIT, sym as u32),
        256 => entry(0, K_END, 0),
        257..=285 => entry(
            u32::from(LEN_EXTRA[sym - 257]),
            K_LEN,
            u32::from(LEN_BASE[sym - 257]),
        ),
        _ => BAD,
    }
}

fn dist_symbol(sym: usize) -> u32 {
    if sym < 30 {
        entry(u32::from(DIST_EXTRA[sym]), K_LEN, u32::from(DIST_BASE[sym]))
    } else {
        BAD
    }
}

fn clen_symbol(sym: usize) -> u32 {
    entry(0, K_LIT, sym as u32)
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
    let mut count = [0u16; 16];
    for &len in lens {
        count[len as usize] += 1;
    }
    count[0] = 0;
    let mut max = 15usize;
    while max > 0 && count[max] == 0 {
        max -= 1;
    }
    let root_size = 1usize << root;
    table.clear();
    table.resize(root_size, BAD);
    if max == 0 {
        // No symbols at all: any use fails. Only a distance code may be empty.
        return code == Code::Distances;
    }
    let mut left: i32 = 1;
    for &n in &count[1..] {
        left <<= 1;
        left -= i32::from(n);
        if left < 0 {
            return false;
        }
    }
    if left > 0 && (code == Code::Lengths || max != 1) {
        return false;
    }

    let symbol = match code {
        Code::Lengths => clen_symbol,
        Code::Literals => lit_symbol,
        Code::Distances => dist_symbol,
    };
    let sub_bits = (max as u32).saturating_sub(root);
    let mut canonical: u32 = 0;
    let mut cur_prefix = usize::MAX;
    let mut sub_base = 0usize;
    for len in 1..=max as u32 {
        for (sym, &l) in lens.iter().enumerate() {
            if u32::from(l) != len {
                continue;
            }
            let rev = (canonical.reverse_bits() >> (32 - len)) as usize;
            let e = symbol(sym);
            if len <= root {
                let step = 1usize << len;
                let mut i = rev;
                while i < root_size {
                    table[i] = e | len;
                    i += step;
                }
            } else {
                let prefix = rev & (root_size - 1);
                if prefix != cur_prefix {
                    cur_prefix = prefix;
                    sub_base = table.len();
                    table.resize(sub_base + (1 << sub_bits), BAD);
                    table[prefix] = entry(sub_bits, K_SUB, sub_base as u32) | root;
                }
                let sub_len = len - root;
                let step = 1usize << sub_len;
                let mut i = rev >> root;
                while i < (1 << sub_bits) {
                    table[sub_base + i] = e | sub_len;
                    i += step;
                }
            }
            canonical += 1;
        }
        canonical <<= 1;
    }
    true
}

#[inline(always)]
fn lookup(table: &[u32], root: u32, bits: u64) -> u32 {
    // SAFETY: the root table has 1 << root entries and the mask keeps the index below it.
    let e = unsafe { *table.get_unchecked((bits & ((1 << root) - 1)) as usize) };
    if (e >> 8) & 7 != K_SUB {
        return e;
    }
    let sub_bits = (e >> 4) & 15;
    let index = (e >> 16) as usize + ((bits >> root) & ((1 << sub_bits) - 1)) as usize;
    // SAFETY: `build` sized every subtable to 1 << sub_bits entries after its offset.
    let sub = unsafe { *table.get_unchecked(index) };
    sub + root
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

const SLACK: usize = 320;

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

/// Copy `len` symbols from `dist` back to `dst`. May write up to 16 bytes past
/// the copy's end.
#[inline(always)]
unsafe fn copy_match<T: Sym>(dst: *mut T, dist: usize, len: usize) {
    let step = 16 / size_of::<T>();
    let mut i = 0;
    let mut dist = dist;
    if dist < step {
        // Write one period-aligned run of `step` symbols, after which the output
        // repeats with a period that is a multiple of `dist` and at least `step`.
        while i < step {
            *dst.add(i) = *dst.add(i).sub(dist);
            i += 1;
        }
        dist *= step.div_ceil(dist);
    }
    // Each 16-byte load reads only symbols written before it.
    while i < len {
        (dst.add(i) as *mut u128)
            .write_unaligned((dst.add(i).sub(dist) as *const u128).read_unaligned());
        i += step;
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
    let data = br.data;
    let mut pos = br.pos;
    let mut n = out.len();
    let mut room = out.capacity().saturating_sub(SLACK);
    let mut ptr = out.as_mut_ptr();
    let result = loop {
        if n >= room {
            if n > limit || abort.load(Relaxed) {
                break Err(());
            }
            // SAFETY: every slot below n was written.
            unsafe { out.set_len(n) };
            out.reserve(n.max(1 << 20));
            room = out.capacity() - SLACK;
            ptr = out.as_mut_ptr();
        }
        let mut bits = load(data, pos);
        // SAFETY: the mask keeps the index inside the root table.
        let mut e = unsafe { *lit.get_unchecked((bits & ((1 << LIT_ROOT) - 1)) as usize) };
        if e & 0x700 == 0 {
            // Root-table literal; up to two per load (each code is at most 10 bits).
            let len = e & 15;
            // SAFETY: n < room leaves SLACK free slots.
            unsafe { *ptr.add(n) = T::lit(e >> 16) };
            n += 1;
            pos += len as usize;
            bits >>= len;
            // SAFETY: as above.
            e = unsafe { *lit.get_unchecked((bits & ((1 << LIT_ROOT) - 1)) as usize) };
            if e & 0x700 == 0 {
                let len = e & 15;
                // SAFETY: SLACK leaves room for a second literal.
                unsafe { *ptr.add(n) = T::lit(e >> 16) };
                n += 1;
                pos += len as usize;
                continue;
            }
            if (e >> 8) & 7 == K_SUB {
                continue;
            }
            // 47+ bits remain: enough for a length code and its extra bits, but the
            // distance is read after a fresh load below.
        } else if (e >> 8) & 7 == K_SUB {
            let sub_bits = (e >> 4) & 15;
            let index = (e >> 16) as usize + ((bits >> LIT_ROOT) & ((1 << sub_bits) - 1)) as usize;
            // SAFETY: `build` sized every subtable to 1 << sub_bits entries.
            e = unsafe { *lit.get_unchecked(index) } + LIT_ROOT;
            if e & 0x700 == 0 {
                unsafe { *ptr.add(n) = T::lit(e >> 16) };
                n += 1;
                pos += (e & 15) as usize;
                continue;
            }
        }
        let kind = (e >> 8) & 7;
        let len = e & 15;
        if kind == K_END {
            pos += len as usize;
            break if pos > data.len() * 8 {
                Err(())
            } else {
                Ok(())
            };
        }
        if kind != K_LEN {
            break Err(());
        }
        let extra = (e >> 4) & 15;
        let rest = bits >> len;
        let length = (e >> 16) as usize + (rest & ((1 << extra) - 1)) as usize;
        pos += (len + extra) as usize;
        let rest = load(data, pos);
        let de = lookup(dist, DIST_ROOT, rest);
        if (de >> 8) & 7 != K_LEN {
            break Err(());
        }
        let dlen = de & 15;
        let dextra = (de >> 4) & 15;
        let distance = (de >> 16) as usize + ((rest >> dlen) & ((1 << dextra) - 1)) as usize;
        pos += (dlen + dextra) as usize;
        if distance > n {
            break Err(());
        }
        // SAFETY: distance <= n, and length + 16 bytes fit in the SLACK reserve.
        unsafe { copy_match(ptr.add(n), distance, length) };
        n += length;
    };
    // SAFETY: every slot below n was written.
    unsafe { out.set_len(n) };
    br.pos = pos;
    result
}

struct Decoder {
    lit: Vec<u32>,
    dist: Vec<u32>,
    clen: Vec<u32>,
    fixed_lit: Vec<u32>,
    fixed_dist: Vec<u32>,
    lens: [u8; 320],
}

impl Decoder {
    fn new() -> Self {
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
            let e = lookup(&self.clen, CLEN_ROOT, br.peek());
            if (e >> 8) & 7 != K_LIT {
                return false;
            }
            br.pos += (e & 15) as usize;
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

/// First bit position in `from..to` where a non-final dynamic block header is valid.
fn find_candidate(dec: &mut Decoder, data: &[u8], from: usize, to: usize) -> Option<usize> {
    let mut pos = from;
    while pos < to {
        let w = load(data, pos);
        // BFINAL=0, BTYPE=2 (dynamic), HLIT <= 29, HDIST <= 29.
        if w & 7 == 4 && (w >> 3) & 31 <= 29 && (w >> 8) & 31 <= 29 {
            // The code-length code must be complete (Kraft sum of exactly 1).
            let ncode = ((w >> 13) & 15) as usize + 4;
            let lens = load(data, pos + 17);
            let kraft: u32 = (0..ncode)
                .map(|i| match (lens >> (3 * i)) & 7 {
                    0 => 0,
                    len => 128 >> len,
                })
                .sum();
            if kraft == 128 {
                let mut br = Bits { data, pos: pos + 3 };
                if dec.read_dynamic(&mut br) {
                    return Some(pos);
                }
            }
        }
        pos += 1;
    }
    None
}

enum Start<'w> {
    /// The stream's first block: no window.
    First,
    /// Unknown window: back-references into it become markers.
    Markers,
    /// The 32 KiB before this chunk.
    Known(&'w [u8; WINDOW]),
}

struct Decoded {
    end: usize,
    last: bool,
    /// Where real output starts in `narrow` (after the window prefix).
    narrow_from: usize,
}

/// Decode blocks from `start` until one would start at or past `stop`. `wide`
/// holds marker-mode output (after its 32 KiB of markers), `narrow` the bytes
/// decoded once no markers remain in the window. `Err` carries how many blocks
/// decoded before the failure.
#[allow(clippy::too_many_arguments)]
fn decode(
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
fn speculate(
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

/// What the chunk before the next one left behind.
struct Baton {
    /// Chunks published so far, in order.
    done: usize,
    /// Bit where the last published chunk ended.
    end: usize,
    last: bool,
    window: Box<[u8; WINDOW]>,
    offset: usize,
    failed: bool,
}

struct OutPtr(*mut u8);
// SAFETY: workers write disjoint ranges, each checked against the buffer's length.
unsafe impl Sync for OutPtr {}
impl OutPtr {
    fn at(&self, offset: usize) -> *mut u8 {
        // SAFETY: callers keep offset within the buffer.
        unsafe { self.0.add(offset) }
    }
}

/// Inflate the raw deflate stream `data` whose output is `expected` bytes long,
/// splitting it into `chunk_bytes` pieces of compressed input. Returns the
/// output and its CRC-32, or `None` when the stream does not decode to exactly
/// `expected` bytes ending at the end of `data` (callers then decode it sequentially). Callers must still
/// compare the CRC with the container's before trusting the output.
fn inflate(data: &[u8], expected: usize, chunk_bytes: usize) -> Option<(Vec<u8>, u32)> {
    let count = data.len().div_ceil(chunk_bytes);
    // Barely compressed data is mostly stored blocks, which there is nothing to
    // search for; very high ratios mean long runs that land in one chunk.
    if count < 2 || expected < data.len() * 2 || expected > data.len() * 32 {
        return None;
    }
    let ratio = expected as f64 / data.len() as f64;
    // Expected output per chunk with headroom; buffers are reused across chunks.
    let hint = (chunk_bytes as f64 * ratio * 1.15) as usize;
    let limit = expected + WINDOW;
    let spec_limit = hint.saturating_mul(8).max(1 << 20).min(limit);
    let mut out = vec![0u8; expected];
    let out_ptr = OutPtr(out.as_mut_ptr());
    let next = std::sync::atomic::AtomicUsize::new(0);
    let baton = std::sync::Mutex::new(Baton {
        done: 0,
        end: 0,
        last: false,
        window: Box::new([0; WINDOW]),
        offset: 0,
        failed: false,
    });
    let turn = std::sync::Condvar::new();
    let crcs = std::sync::Mutex::new(vec![None::<crc32fast::Hasher>; count]);
    let bits = data.len() * 8;
    let workers = rayon::current_num_threads().min(count);

    let abort = AtomicBool::new(false);
    let fail = || {
        abort.store(true, Relaxed);
        baton.lock().unwrap().failed = true;
        turn.notify_all();
    };
    let worker = || {
        let mut dec = Decoder::new();
        let mut wide: Vec<u16> = Vec::new();
        let mut narrow: Vec<u8> = Vec::new();
        let mut lut = vec![0u8; 256 + WINDOW];
        for (i, slot) in lut[..256].iter_mut().enumerate() {
            *slot = i as u8;
        }
        loop {
            let j = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            if j >= count {
                return;
            }
            let from = j * chunk_bytes * 8;
            let stop = if j + 1 == count {
                usize::MAX
            } else {
                ((j + 1) * chunk_bytes * 8).min(bits)
            };
            let ready = {
                let b = baton.lock().unwrap();
                if b.failed {
                    return;
                }
                b.done == j
            };
            let spec = if ready {
                None
            } else {
                speculate(
                    &mut dec,
                    data,
                    from,
                    stop.min(bits),
                    stop,
                    &mut wide,
                    &mut narrow,
                    hint,
                    spec_limit,
                    &abort,
                )
            };

            if !ready && spec.is_none() && j + 1 < count {
                // No dynamic block starts in this chunk (fixed or stored blocks, or
                // very large blocks): the sequential decoder is the better choice.
                return fail();
            }
            let (prev_end, prev_last, window, offset) = {
                let mut b = baton.lock().unwrap();
                while b.done < j && !b.failed {
                    b = turn.wait(b).unwrap();
                }
                if b.failed {
                    return;
                }
                (b.end, b.last, b.window.clone(), b.offset)
            };
            if prev_last {
                // The stream already ended; nothing in this chunk belongs to it.
                let mut b = baton.lock().unwrap();
                b.done = j + 1;
                drop(b);
                turn.notify_all();
                continue;
            }
            let decoded = match spec {
                Some((start, decoded)) if start == prev_end => decoded,
                _ => {
                    let mode = if j == 0 {
                        Start::First
                    } else {
                        Start::Known(&window)
                    };
                    match decode(
                        &mut dec,
                        data,
                        prev_end,
                        stop,
                        mode,
                        &mut wide,
                        &mut narrow,
                        hint,
                        limit,
                        &abort,
                    ) {
                        Ok(decoded) => decoded,
                        Err(_) => return fail(),
                    }
                }
            };
            let wide_body = wide.get(WINDOW..).unwrap_or(&[]);
            let narrow_body = &narrow[decoded.narrow_from..];
            let len = wide_body.len() + narrow_body.len();
            if offset + len > expected {
                return fail();
            }

            // The window after this chunk: the last 32 KiB of (window ++ output).
            lut[256..].copy_from_slice(&window[..]);
            let mut after = Box::new([0u8; WINDOW]);
            if narrow.len() >= WINDOW {
                after.copy_from_slice(&narrow[narrow.len() - WINDOW..]);
            } else if !wide.is_empty() {
                for (slot, &v) in after.iter_mut().zip(&wide[wide.len() - WINDOW..]) {
                    *slot = lut[usize::from(v)];
                }
            } else {
                // First chunk shorter than a window: it follows the zero window.
                after.copy_within(narrow.len().., 0);
                after[WINDOW - narrow.len()..].copy_from_slice(&narrow);
            }
            {
                let mut b = baton.lock().unwrap();
                b.done = j + 1;
                b.end = decoded.end;
                b.last = decoded.last;
                b.window = after;
                b.offset = offset + len;
            }
            turn.notify_all();

            // SAFETY: offset + len <= expected, and each chunk owns its own range.
            let piece = unsafe { std::slice::from_raw_parts_mut(out_ptr.at(offset), len) };
            let (head, tail) = piece.split_at_mut(wide_body.len());
            let (outs, out_rest) = head.as_chunks_mut::<16>();
            let (ins, in_rest) = wide_body.as_chunks::<16>();
            for (o, i) in outs.iter_mut().zip(ins) {
                if i.iter().fold(0u16, |a, &v| a | v) < 256 {
                    for (slot, &v) in o.iter_mut().zip(i) {
                        *slot = v as u8;
                    }
                } else {
                    for (slot, &v) in o.iter_mut().zip(i) {
                        *slot = lut[usize::from(v)];
                    }
                }
            }
            for (slot, &v) in out_rest.iter_mut().zip(in_rest) {
                *slot = lut[usize::from(v)];
            }
            tail.copy_from_slice(narrow_body);
            let mut hasher = crc32fast::Hasher::new();
            hasher.update(piece);
            crcs.lock().unwrap()[j] = Some(hasher);
        }
    };
    rayon::scope(|s| {
        for _ in 0..workers {
            s.spawn(|_| worker());
        }
    });

    let b = baton.into_inner().unwrap();
    if b.failed || !b.last || b.offset != expected || b.end.div_ceil(8) != data.len() {
        return None;
    }
    let mut crc = crc32fast::Hasher::new();
    for part in crcs.into_inner().unwrap().iter().flatten() {
        crc.combine(part);
    }
    Some((out, crc.finalize()))
}

/// Inflate a large raw deflate stream on all rayon threads. Returns the output
/// only if it is exactly `expected` bytes and matches `crc`; callers decode
/// sequentially otherwise.
pub fn inflate_verified(data: &[u8], expected: usize, crc: u32) -> Option<Vec<u8>> {
    if data.len() < MIN_INPUT || rayon::current_num_threads() < 4 {
        return None;
    }
    let (out, actual) = inflate(data, expected, CHUNK_BYTES)?;
    (actual == crc).then_some(out)
}
