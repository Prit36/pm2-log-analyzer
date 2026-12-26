//! bzip2 decoding.
//!
//! A block is sorted, and undoing that means following a chain through all of its bytes,
//! where each step waits for a load from a random place. The chain is one big circle, so it
//! can be walked from many places at once: each walk ends where another one starts, and the
//! pieces are put in order afterwards.

use crate::{Decode, Fault, Output, Status};
use simd_core::crc32;

pub const BLOCK_MAGIC: u64 = 0x3141_5926_5359;
pub const END_MAGIC: u64 = 0x1772_4538_5090;

/// The most bytes in a block, before its last run-length step.
const BLOCK: usize = 900_000;
const GROUP: usize = 50;
const MAX_CODE: u32 = 20;
/// Codes up to this length are decoded with one lookup.
const ROOT: u32 = 10;
/// More input than most blocks take.
const BLOCK_INPUT: usize = 256 * 1024;

/// Why a block did not decode.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Trouble {
    /// The input ends inside the block.
    Cut,
    Damaged,
}
use Trouble::{Cut, Damaged};

/// Reads bits, the highest first.
struct Bits<'a> {
    bytes: &'a [u8],
    at: usize,
}

impl Bits<'_> {
    /// The next 57 bits or more in the top of a word, with zeros past the end.
    #[inline(always)]
    fn peek(&self) -> u64 {
        let byte = self.at / 8;
        let word = match self.bytes.get(byte..byte + 8) {
            Some(bytes) => u64::from_be_bytes(bytes.try_into().unwrap()),
            None => {
                let mut word = [0; 8];
                let rest = self.bytes.get(byte..).unwrap_or(&[]);
                word[..rest.len()].copy_from_slice(rest);
                u64::from_be_bytes(word)
            }
        };
        word << (self.at % 8)
    }

    #[inline(always)]
    fn take(&mut self, count: u32) -> u32 {
        let bits = self.peek() >> (64 - count);
        self.at += count as usize;
        bits as u32
    }

    fn take_48(&mut self) -> u64 {
        u64::from(self.take(24)) << 24 | u64::from(self.take(24))
    }

    fn overrun(&self) -> bool {
        self.at > self.bytes.len() * 8
    }
}

/// One of a block's Huffman codes.
#[derive(Clone)]
struct Code {
    /// By the next `ROOT` bits: a symbol and its length, or 0 for longer codes.
    short: [u16; 1 << ROOT],
    /// By length: the first word, left-aligned, that is above all codes of that length.
    limits: [u32; MAX_CODE as usize + 2],
    /// By length: what added to a code gives its place in `symbols`.
    offsets: [i32; MAX_CODE as usize + 1],
    symbols: [u16; 258],
}

impl Code {
    const EMPTY: Self = Self {
        short: [0; 1 << ROOT],
        limits: [0; MAX_CODE as usize + 2],
        offsets: [0; MAX_CODE as usize + 1],
        symbols: [0; 258],
    };

    fn build(&mut self, lengths: &[u8]) {
        self.short.fill(0);
        let (mut code, mut place) = (0u32, 0usize);
        for length in 1..=MAX_CODE {
            self.offsets[length as usize] = place as i32 - code as i32;
            for (symbol, _) in (0u16..)
                .zip(lengths)
                .filter(|(_, own)| u32::from(**own) == length)
            {
                self.symbols[place] = symbol;
                place += 1;
                if length <= ROOT {
                    let first = (code as usize) << (ROOT - length);
                    let entries = self.short.get_mut(first..first + (1 << (ROOT - length)));
                    // Codes past the end belong to lengths that no code can have.
                    if let Some(entries) = entries {
                        entries.fill(symbol << 5 | length as u16);
                    }
                }
                code += 1;
            }
            self.limits[length as usize] = code.saturating_mul(1 << (32 - length));
            code <<= 1;
        }
    }

    /// The symbol at the top of `word` and its length, or a length of 0 where there is none.
    #[inline(always)]
    fn symbol(&self, word: u64) -> (u16, u32) {
        let entry = self.short[(word >> (64 - ROOT)) as usize];
        if entry != 0 {
            (entry >> 5, u32::from(entry & 31))
        } else {
            self.long_symbol(word)
        }
    }

    #[cold]
    fn long_symbol(&self, word: u64) -> (u16, u32) {
        let top = (word >> 32) as u32;
        for length in 1..=MAX_CODE {
            if top < self.limits[length as usize] {
                let code = (top >> (32 - length)) as i32;
                let place = (code + self.offsets[length as usize]) as usize;
                return self
                    .symbols
                    .get(place)
                    .map_or((0, 0), |&symbol| (symbol, length));
            }
        }
        (0, 0)
    }
}

/// Per place below 16: moves that byte to the front and those before it one back.
static TO_FRONT: [[u8; 16]; 16] = {
    let mut table = [[0; 16]; 16];
    let mut place = 0;
    while place < 16 {
        let mut at = 0;
        while at < 16 {
            table[place][at] = if at == 0 {
                place as u8
            } else if at <= place {
                at as u8 - 1
            } else {
                at as u8
            };
            at += 1;
        }
        place += 1;
    }
    table
};

/// What is known of a block after decoding it.
#[derive(Clone, Copy)]
pub struct Whole {
    /// The bit after it.
    pub end: usize,
    pub crc: u32,
    pub length: usize,
}

/// Decodes one block at a time.
pub struct BlockDecoder {
    codes: Vec<Code>,
    selectors: Vec<u8>,
    /// The block's bytes as they were stored: runs of one byte (the low 8 bits).
    runs: Vec<u32>,
    count: usize,
    /// By a byte's place in sorted order: that byte (the low 8 bits) and where the next one is.
    links: Vec<u32>,
    pieces: Vec<u8>,
    plain: Vec<u8>,
    /// How far `plain` was expanded, and the run that is being written.
    at: usize,
    run: (u8, usize),
    crc: u32,
    wanted_crc: u32,
}

impl Default for BlockDecoder {
    fn default() -> Self {
        Self::new()
    }
}

impl BlockDecoder {
    pub fn new() -> Self {
        Self {
            codes: vec![Code::EMPTY; 6],
            selectors: Vec::new(),
            runs: Vec::new(),
            count: 0,
            links: Vec::new(),
            pieces: Vec::new(),
            plain: Vec::new(),
            at: 0,
            run: (0, 0),
            crc: 0,
            wanted_crc: 0,
        }
    }

    /// Decodes the block whose magic number starts at bit `start` of `input`, for
    /// [`expand`](Self::expand) to write out. Returns the bit after it.
    pub fn decode(&mut self, input: &[u8], start: usize) -> Result<usize, Trouble> {
        let mut bits = Bits {
            bytes: input,
            at: start,
        };
        let result = self.read(&mut bits);
        if bits.overrun() {
            return Err(Cut);
        }
        self.walk(result?);
        (self.at, self.run, self.crc) = (0, (0, 0), 0);
        Ok(bits.at)
    }

    /// Reads the stored bytes. Returns where the chain through them starts.
    fn read(&mut self, bits: &mut Bits) -> Result<usize, Trouble> {
        if bits.take_48() != BLOCK_MAGIC {
            return Err(Damaged);
        }
        self.wanted_crc = bits.take(16) << 16 | bits.take(16);
        // Blocks were randomized before 1997 only.
        if bits.take(1) != 0 {
            return Err(Damaged);
        }
        let origin = bits.take(24) as usize;

        let mut order = [0u8; 256 + 16];
        let mut used = 0;
        let ranges = bits.take(16);
        for range in (0..16u8).filter(|range| ranges >> (15 - range) & 1 != 0) {
            let bytes = bits.take(16);
            for byte in (0..16).filter(|byte| bytes >> (15 - byte) & 1 != 0) {
                order[used] = range << 4 | byte;
                used += 1;
            }
        }
        let code_count = bits.take(3) as usize;
        let selector_count = bits.take(15) as usize;
        if used == 0 || !(2..=6).contains(&code_count) || selector_count == 0 {
            return Err(Damaged);
        }
        let mut recent = [0, 1, 2, 3, 4, 5];
        self.selectors.clear();
        for _ in 0..selector_count {
            let place = bits.peek().leading_ones() as usize;
            if place >= code_count {
                return Err(Damaged);
            }
            bits.at += place + 1;
            recent[..=place].rotate_right(1);
            self.selectors.push(recent[0]);
        }
        // The runs' two digits, every byte but the first in order, and the end.
        let symbol_count = used + 2;
        for code in &mut self.codes[..code_count] {
            let mut lengths = [0; 258];
            let mut length = bits.take(5);
            for own in &mut lengths[..symbol_count] {
                loop {
                    if !(1..=MAX_CODE).contains(&length) {
                        return Err(Damaged);
                    }
                    match bits.take(1) {
                        0 => break,
                        _ => length = (length + 1).wrapping_sub(2 * bits.take(1)),
                    }
                }
                *own = length as u8;
            }
            code.build(&lengths[..symbol_count]);
        }
        if bits.overrun() {
            return Err(Cut);
        }
        self.symbols(bits, &mut order, (used + 1) as u16)?;
        if origin < self.count {
            Ok(origin)
        } else {
            Err(Damaged)
        }
    }

    fn symbols(
        &mut self,
        bits: &mut Bits,
        order: &mut [u8; 256 + 16],
        end: u16,
    ) -> Result<(), Trouble> {
        self.runs.clear();
        // The bytes before the current run, and that run's length with its next digit.
        let (mut length, mut run, mut digit) = (0, 0usize, 1usize);
        for &selector in &self.selectors {
            let code = &self.codes[usize::from(selector)];
            self.runs.reserve(GROUP);
            let mut word = bits.peek();
            let mut left = 57;
            for _ in 0..GROUP {
                if left < MAX_CODE {
                    word = bits.peek();
                    left = 57;
                }
                let (symbol, size) = code.symbol(word);
                word <<= size;
                left -= size;
                bits.at += size as usize;
                if symbol < 2 {
                    if size == 0 || digit > BLOCK {
                        return Err(if bits.overrun() { Cut } else { Damaged });
                    }
                    run += digit << symbol;
                    digit *= 2;
                    continue;
                }
                // Any other symbol starts a run, of which it is the first byte itself.
                if run > BLOCK - length {
                    return Err(Damaged);
                }
                self.runs.push((run as u32) << 8 | u32::from(order[0]));
                length += run;
                (run, digit) = (1, 1);
                if symbol == end {
                    self.count = length;
                    return Ok(());
                }
                let place = usize::from(symbol - 1);
                if place < 16 {
                    let front: &mut [u8; 16] = order.first_chunk_mut().unwrap();
                    *front = simd_core::shuffle(*front, &TO_FRONT[place]);
                } else {
                    let byte = order[place];
                    order.copy_within(..place, 1);
                    order[0] = byte;
                }
            }
            if bits.overrun() {
                return Err(Cut);
            }
        }
        Err(Damaged)
    }

    /// Undoes the sorting: from `origin` on, every link leads to the next byte.
    fn walk(&mut self, origin: usize) {
        let count = self.count;
        let mut places = [0usize; 257];
        for run in &self.runs {
            places[(run & 0xFF) as usize + 1] += (run >> 8) as usize;
        }
        for byte in 0..256 {
            places[byte + 1] += places[byte];
        }
        let ends: [usize; 256] = std::array::from_fn(|byte| places[byte + 1]);
        self.links.resize(count, 0);
        let mut at = 0;
        for run in &self.runs {
            let (byte, length) = ((run & 0xFF) as usize, (run >> 8) as usize);
            let links = &mut self.links[places[byte]..ends[byte]];
            places[byte] += length;
            let first = at << 8 | byte as u32;
            at += length as u32;
            // Most runs are short, so eight links are written where there is room.
            let mut done = 0;
            for part in links.as_chunks_mut::<8>().0 {
                *part = std::array::from_fn(|index| first + ((done + index) << 8) as u32);
                done += 8;
                if done >= length {
                    break;
                }
            }
            if done < length {
                for (index, link) in links[done..length].iter_mut().enumerate() {
                    *link = first + ((done + index) << 8) as u32;
                }
            }
        }

        let starts = (count / 1024).clamp(1, 512);
        let stride = count / starts;
        let start_at = |index: usize| (origin + index * stride) % count;
        for index in 0..starts {
            self.links[start_at(index)] |= START;
        }
        // Every start gets the piece of its own number, and more pieces as it needs them.
        // They note how many bytes they hold and which piece comes next.
        let piece_count = starts + count / PIECE + 1;
        self.pieces.resize(piece_count * PIECE, 0);
        let mut pieces = vec![(PIECE, 0); piece_count];
        let mut unused = starts;

        let mut waiting = 0..starts;
        let mut walks = [Walk::default(); WALKS];
        let mut active = 0;
        loop {
            while active < WALKS
                && let Some(piece) = waiting.next()
            {
                // The first link is marked as a start, but does not end this walk.
                let link = self.links[start_at(piece)];
                self.pieces[piece * PIECE] = link as u8;
                let place = (link & !START) >> 8;
                walks[active] = Walk {
                    place,
                    piece,
                    filled: 1,
                };
                active += 1;
            }
            let count_at_once = match active {
                0 => break,
                WALKS => WALKS,
                4.. => 4,
                _ => 1,
            };
            match count_at_once {
                WALKS => advance::<WALKS>(&self.links, &mut self.pieces, &mut walks),
                4 => advance::<4>(&self.links, &mut self.pieces, &mut walks),
                _ => advance::<1>(&self.links, &mut self.pieces, &mut walks),
            }
            for index in (0..count_at_once).rev() {
                let walk = &mut walks[index];
                if self.links[walk.place as usize] & START != 0 {
                    let next = (walk.place as usize + count - origin) % count / stride;
                    pieces[walk.piece] = (walk.filled, next);
                    active -= 1;
                    walks[index] = walks[active];
                } else if walk.filled == PIECE {
                    pieces[walk.piece].1 = unused;
                    (walk.piece, walk.filled) = (unused, 0);
                    unused += 1;
                }
            }
        }

        self.plain.clear();
        let mut piece = 0;
        // Repeating data makes more than one circle. The one from the origin on is then
        // gone round several times.
        while self.plain.len() < count {
            let (length, next) = pieces[piece];
            let length = length.min(count - self.plain.len());
            self.plain.extend(&self.pieces[piece * PIECE..][..length]);
            piece = next;
        }
    }

    /// The block's length before its last run-length step.
    pub fn length(&self) -> usize {
        self.plain.len()
    }

    /// Writes the block's next bytes into `out` and returns how many there were. Fewer than
    /// fit mean that the block has ended.
    pub fn expand(&mut self, out: &mut [u8]) -> usize {
        let mut written = 0;
        loop {
            let rest = &mut out[written..];
            let (byte, left) = &mut self.run;
            let count = (*left).min(rest.len());
            rest[..count].fill(*byte);
            *left -= count;
            written += count;

            // Four equal bytes are followed by how many more of them there are.
            let rest = &mut out[written..];
            let start = self.at;
            let end = simd_core::find_four_equal(&self.plain, start);
            let count = (end.unwrap_or(self.plain.len()) - start).min(rest.len());
            rest[..count].copy_from_slice(&self.plain[start..start + count]);
            self.at += count;
            written += count;
            if written == out.len() || end.is_none() {
                break;
            }
            let more = self.plain.get(self.at + 4).copied().unwrap_or(0);
            self.run = (self.plain[self.at], 4 + usize::from(more));
            self.at = (self.at + 5).min(self.plain.len());
        }
        // bzip2 takes the bits of each byte in the other order.
        static REVERSE_BITS: [u8; 256] = {
            let mut table = [0u8; 256];
            let mut i = 0;
            while i < 256 {
                table[i] = (i as u8).reverse_bits();
                i += 1;
            }
            table
        };
        let mut reversed = [0u8; 4096];
        for part in out[..written].chunks(reversed.len()) {
            for (to, &from) in reversed.iter_mut().zip(part) {
                *to = REVERSE_BITS[usize::from(from)];
            }
            self.crc = crc32(&reversed[..part.len()], self.crc);
        }
        written
    }

    /// Decodes a block like [`decode`](Self::decode) and writes all of it to `out`.
    pub fn decode_whole(
        &mut self,
        input: &[u8],
        start: usize,
        out: &mut Vec<u8>,
    ) -> Result<Whole, Trouble> {
        let end = self.decode(input, start)?;
        let mut written = 0;
        loop {
            // Runs may make the output longer than the block.
            out.resize(out.len().max(written + self.length() + 1), 0);
            written += self.expand(&mut out[written..]);
            if written < out.len() {
                break;
            }
        }
        out.truncate(written);
        let crc = self.checksum().ok_or(Damaged)?;
        let length = self.length();
        Ok(Whole { end, crc, length })
    }

    /// The checksum of the whole block, once all of it was written, if it is the right one.
    pub fn checksum(&self) -> Option<u32> {
        let crc = self.crc.reverse_bits();
        (self.at == self.plain.len() && self.run.1 == 0 && crc == self.wanted_crc).then_some(crc)
    }
}

/// How many walks go on at the same time: about as many loads as a core keeps in flight.
const WALKS: usize = 16;
/// Marks a link where a walk starts.
const START: u32 = 1 << 31;
/// How many bytes a walk writes in one place.
const PIECE: usize = 1024;

#[derive(Clone, Copy, Default)]
struct Walk {
    place: u32,
    /// Where the bytes go, and how many are there.
    piece: usize,
    filled: usize,
}

/// Moves the first `N` walks on until one of them ends or has filled its piece.
#[inline(always)]
fn advance<const N: usize>(links: &[u32], pieces: &mut [u8], walks: &mut [Walk; WALKS]) {
    let steps = walks[..N]
        .iter()
        .map(|walk| PIECE - walk.filled)
        .min()
        .unwrap_or(0);
    let mut places: [usize; N] = std::array::from_fn(|index| walks[index].place as usize);
    assert!(places.iter().all(|place| *place < links.len()));
    let outs: [*mut u8; N] = std::array::from_fn(|index| {
        let Walk { piece, filled, .. } = walks[index];
        pieces[piece * PIECE + filled..][..steps].as_mut_ptr()
    });
    let mut step = 0;
    while step < steps {
        // SAFETY: every link leads to a place in `links`, and each walk has room for `steps`
        // bytes in a piece of its own.
        unsafe {
            let next: [u32; N] = std::array::from_fn(|index| *links.get_unchecked(places[index]));
            if next.iter().fold(0, |all, link| all | link) & START != 0 {
                break;
            }
            for index in 0..N {
                *outs[index].add(step) = next[index] as u8;
                places[index] = (next[index] >> 8) as usize;
            }
        }
        step += 1;
    }
    for (walk, place) in walks.iter_mut().zip(places) {
        walk.place = place as u32;
        walk.filled += step;
    }
}

/// For finding both magic numbers at any bit: which of the ways that one can lie across bytes
/// allow a byte value, for two neighbouring bytes. A way is a bit offset (3 bits), which of
/// the number's bytes comes first (2 bits) and which number it is.
static WAYS: [[u64; 256]; 2] = {
    let mut tables = [[0; 256]; 2];
    let mut way = 0;
    while way < 64 {
        let magic = if way < 32 { BLOCK_MAGIC } else { END_MAGIC };
        let (offset, byte) = (way % 8, way / 8 % 4 + 1);
        tables[0][(magic >> (40 - 8 * byte + offset)) as usize & 0xFF] |= 1 << way;
        tables[1][(magic >> (32 - 8 * byte + offset)) as usize & 0xFF] |= 1 << way;
        way += 1;
    }
    tables
};

/// Calls `found` for every magic number in `bytes` with the bit it starts at, and whether it
/// ends a stream.
pub fn scan(bytes: &[u8], mut found: impl FnMut(usize, bool)) {
    // Wherever a number starts, five bytes in a row are its own, so looking at the first two
    // bytes of every four is enough.
    for (index, four) in bytes.chunks(4).enumerate() {
        let [first, second, ..] = *four else { break };
        let mut ways = WAYS[0][usize::from(first)] & WAYS[1][usize::from(second)];
        while ways != 0 {
            let way = ways.trailing_zeros() as usize;
            ways &= ways - 1;
            let Some(byte) = (index * 4).checked_sub(way / 8 % 4 + 1) else {
                continue;
            };
            let mut bits = Bits {
                bytes,
                at: byte * 8 + way % 8,
            };
            let (start, end) = (bits.at, way >= 32);
            if bits.take_48() == if end { END_MAGIC } else { BLOCK_MAGIC } && !bits.overrun() {
                found(start, end);
            }
        }
    }
}

/// Puts the blocks of a file in a row that [`scan`] found and that were decoded on their own.
pub struct Sequence<'a> {
    file: &'a [u8],
    /// The bit where the next block starts. `None` at the end of the last stream.
    next: Option<usize>,
    limit: usize,
    crc: u32,
}

impl<'a> Sequence<'a> {
    pub fn new(file: &'a [u8]) -> Result<Self, Fault> {
        let limit = stream_limit(file).ok_or(Fault::Damaged)?;
        let (next, crc) = (None, 0);
        let mut sequence = Self {
            file,
            next,
            limit,
            crc,
        };
        sequence.go_to(32)?;
        Ok(sequence)
    }

    /// Goes past the ends of streams to the next block.
    fn go_to(&mut self, bit: usize) -> Result<(), Fault> {
        let mut bits = Bits {
            bytes: self.file,
            at: bit,
        };
        loop {
            let start = bits.at;
            match bits.take_48() {
                BLOCK_MAGIC => self.next = Some(start),
                END_MAGIC => {
                    if (bits.take(16) << 16 | bits.take(16)) != self.crc || bits.overrun() {
                        return Err(Fault::Damaged);
                    }
                    let end = bits.at.div_ceil(8);
                    if let Some(limit) = stream_limit(&self.file[end..]) {
                        (self.limit, self.crc) = (limit, 0);
                        bits.at = (end + 4) * 8;
                        continue;
                    }
                    self.next = None;
                }
                _ => return Err(Fault::Damaged),
            }
            return Ok(());
        }
    }

    /// Adds the block at bit `start`. `false` if there is none: compressed data holds a
    /// block's magic number now and then.
    pub fn accept(&mut self, start: usize, block: Result<Whole, Trouble>) -> Result<bool, Fault> {
        if self.next != Some(start) {
            return Ok(false);
        }
        let block = block.map_err(|_| Fault::Damaged)?;
        if block.length > self.limit {
            return Err(Fault::Damaged);
        }
        self.crc = add_checksum(self.crc, block.crc);
        self.go_to(block.end)?;
        Ok(true)
    }

    pub fn is_complete(&self) -> bool {
        self.next.is_none()
    }
}

enum Part {
    /// Before a stream, of which a file may hold several.
    Stream {
        first: bool,
    },
    /// Before a block or the end of the stream.
    Block,
    Expand,
}

/// Decodes a bzip2 file.
pub struct Bzip2Decoder {
    block: BlockDecoder,
    part: Part,
    /// The most bytes a block of this stream may hold.
    limit: usize,
    /// The checksum of all blocks.
    crc: u32,
    /// Bits of the next input byte that were used already.
    bit: usize,
    wanted: usize,
}

impl Default for Bzip2Decoder {
    fn default() -> Self {
        Self::new()
    }
}

impl Bzip2Decoder {
    pub fn new() -> Self {
        Self {
            block: BlockDecoder::new(),
            part: Part::Stream { first: true },
            limit: 0,
            crc: 0,
            bit: 0,
            wanted: BLOCK_INPUT,
        }
    }
}

/// The largest block a stream may hold, from its four-byte header.
pub fn stream_limit(header: &[u8]) -> Option<usize> {
    match header {
        [b'B', b'Z', b'h', level @ b'1'..=b'9', ..] => Some(usize::from(level - b'0') * 100_000),
        _ => None,
    }
}

/// The checksum of a stream's blocks up to and including one with the checksum `block`.
pub fn add_checksum(stream: u32, block: u32) -> u32 {
    stream.rotate_left(1) ^ block
}

impl Decode for Bzip2Decoder {
    fn run(
        &mut self,
        input: &[u8],
        more: bool,
        output: &mut Output,
    ) -> Result<(usize, Status), Fault> {
        let mut used = 0;
        loop {
            let rest = &input[used..];
            match self.part {
                Part::Stream { first } => {
                    if rest.len() < 4 && more {
                        return Ok((used, Status::NeedInput(4)));
                    }
                    match stream_limit(rest) {
                        Some(limit) => self.limit = limit,
                        None if first => return Err(Fault::Damaged),
                        // Like bzip2 itself, ignore what follows the last stream.
                        None => return Ok((used, Status::Done)),
                    }
                    used += 4;
                    (self.crc, self.bit) = (0, 0);
                    self.part = Part::Block;
                }
                Part::Block => {
                    if rest.len() < self.wanted && more {
                        return Ok((used, Status::NeedInput(self.wanted)));
                    }
                    let mut bits = Bits {
                        bytes: rest,
                        at: self.bit,
                    };
                    if bits.take_48() == END_MAGIC {
                        let crc = bits.take(16) << 16 | bits.take(16);
                        if crc != self.crc || bits.overrun() {
                            return Err(Fault::Damaged);
                        }
                        used += bits.at.div_ceil(8);
                        self.part = Part::Stream { first: false };
                        continue;
                    }
                    match self.block.decode(rest, self.bit) {
                        Ok(end) => {
                            used += end / 8;
                            self.bit = end % 8;
                            self.wanted = BLOCK_INPUT;
                            self.part = Part::Expand;
                        }
                        Err(Cut) if more => self.wanted *= 2,
                        Err(_) => return Err(Fault::Damaged),
                    }
                }
                Part::Expand => {
                    let room = &mut output.bytes[output.at..output.limit];
                    let size = room.len();
                    let written = self.block.expand(room);
                    output.at += written;
                    if written == size {
                        return Ok((used, Status::NeedRoom));
                    }
                    let crc = self.block.checksum().ok_or(Fault::Damaged)?;
                    if self.block.length() > self.limit {
                        return Err(Fault::Damaged);
                    }
                    self.crc = add_checksum(self.crc, crc);
                    self.part = Part::Block;
                }
            }
        }
    }
}
