//! LZMA and LZMA2 decoding.
//!
//! LZMA codes every bit against a probability that adapts to the bits before it, so nothing
//! can be looked up in a table and most of the time goes into a chain of dependent
//! instructions. Bits that are hard to predict are therefore decoded without branches, and
//! the probabilities of both possible next bits, which lie next to each other, are loaded
//! before the current bit is known.

use crate::{Decode, Fault, Output, Status};
use simd_core::{COPY_SLACK, copy_match};
use std::hint::select_unpredictable;

// Where each group of probabilities starts. A tree of n bits takes 2^n places, the first of
// which is free; the length coders keep their two choices there.
const IS_MATCH: usize = 0;
const IS_REP0_LONG: usize = IS_MATCH + 12 * 16;
const IS_REP: usize = IS_REP0_LONG + 12 * 16;
const IS_REP0: usize = IS_REP + 12;
const IS_REP1: usize = IS_REP0 + 12;
const IS_REP2: usize = IS_REP1 + 12;
const SLOT: usize = IS_REP2 + 12;
const SPECIAL: usize = SLOT + 4 * 64;
const ALIGN: usize = SPECIAL + 128;
const MATCH_LENGTH: usize = ALIGN + 16;
const REP_LENGTH: usize = MATCH_LENGTH + LENGTH;
const LITERAL: usize = REP_LENGTH + LENGTH;

// Inside a length coder.
const MIDDLE: usize = 16 * 8;
const HIGH: usize = MIDDLE + 16 * 8;
const LENGTH: usize = HIGH + 256;

const EVEN: u16 = 1 << 10;
/// The most input one symbol takes, and what a load may read past it.
const SYMBOL_INPUT: usize = 32;

/// The parameters and progress of one LZMA stream.
pub struct Lzma {
    probabilities: Vec<u16>,
    literal_context: u32,
    literal_mask: usize,
    position_mask: usize,
    state: usize,
    /// The last four distances, less one.
    reps: [usize; 4],
    range: u32,
    code: u32,
    /// What is left of a match that did not fit.
    pending: usize,
    /// Bytes decoded since the dictionary was reset.
    position: u64,
}

/// Why [`Lzma::symbols`] stopped.
#[derive(PartialEq)]
enum Stop {
    /// At the limit of the input or the output.
    Limit,
    EndMarker,
}

impl Lzma {
    /// `properties` holds the three context sizes in one byte, as every container stores it.
    pub fn new(properties: u8) -> Option<Self> {
        let mut lzma = Self {
            probabilities: Vec::new(),
            literal_context: 0,
            literal_mask: 0,
            position_mask: 0,
            state: 0,
            reps: [0; 4],
            range: 0,
            code: 0,
            pending: 0,
            position: 0,
        };
        lzma.set_properties(properties).then_some(lzma)
    }

    fn set_properties(&mut self, properties: u8) -> bool {
        if properties >= 9 * 5 * 5 {
            return false;
        }
        let [context, rest] = [properties % 9, properties / 9].map(u32::from);
        let (literal_position, position) = (rest % 5, rest / 5);
        self.literal_context = context;
        self.literal_mask = (0x100 << literal_position) - (0x100 >> context);
        self.position_mask = (1 << position) - 1;
        self.probabilities.clear();
        self.probabilities
            .resize(LITERAL + (0x300 << (context + literal_position)), EVEN);
        self.reset_state();
        true
    }

    fn reset_state(&mut self) {
        self.probabilities.fill(EVEN);
        self.state = 0;
        self.reps = [0; 4];
        self.pending = 0;
    }

    /// Starts the range decoder with the five bytes at the start of its input.
    fn start(&mut self, input: &[u8; 5]) -> Result<(), ()> {
        self.range = u32::MAX;
        self.code = u32::from_be_bytes([input[1], input[2], input[3], input[4]]);
        if input[0] == 0 { Ok(()) } else { Err(()) }
    }

    /// Decodes symbols up to the output's limit, or until all but the last `SYMBOL_INPUT`
    /// bytes of `input` are used. Returns how many were, which may be some of those too.
    fn symbols(&mut self, input: &[u8], output: &mut Output) -> Result<(usize, Stop), ()> {
        let input_end = input.len().checked_sub(SYMBOL_INPUT).ok_or(())?;
        assert!(output.at <= output.limit && output.limit <= output.bytes.len());
        // Either all of the dictionary is in front of the output, or it is a ring.
        assert!(
            self.position <= output.at as u64 || output.reach + COPY_SLACK <= output.bytes.len()
        );
        assert!(self.probabilities.len() >= LITERAL + (0x300 << self.literal_context));
        // SAFETY: the pointers stay inside their buffers: a symbol starts only within the
        // limits of both, takes at most `SYMBOL_INPUT` bytes of input, and checks a match's
        // distance and length. Indexes into the probabilities are sums of parts whose sizes
        // make up the layout above.
        unsafe {
            let probabilities = self.probabilities.as_mut_ptr();
            let input_start = input.as_ptr();
            let input_end = input_start.add(input_end);
            let mut from = input_start;

            let base = output.bytes.as_mut_ptr();
            let start = base.add(output.at);
            let limit = base.add(output.limit);
            // Where a match may end so that its copy can write past it.
            let easy = base.wrapping_add(output.bytes.len().saturating_sub(COPY_SLACK));
            let easy = if easy < limit { easy } else { limit };
            // The oldest byte in front of `start` that belongs to the dictionary.
            let oldest = start.sub(
                usize::try_from(self.position)
                    .map_or(output.at, |position| position.min(output.at)),
            );
            let mut to = start;

            let context = self.literal_context;
            let (literal_mask, position_mask) = (self.literal_mask, self.position_mask);
            // Turns an address into a position in the stream, as far as the masks reach.
            let bias = (self.position as usize).wrapping_sub(start as usize);
            let (mut range, mut code) = (self.range, self.code);
            let mut state = self.state;
            let [mut rep0, mut rep1, mut rep2, mut rep3] = self.reps;
            let mut stop = Ok(Stop::Limit);

            /// The byte `distance` back, which may be at the other end of a ring.
            macro_rules! byte_at {
                ($distance:expr) => {{
                    let distance = $distance;
                    let ahead = to.offset_from_unsigned(base);
                    if distance <= ahead {
                        *to.sub(distance)
                    } else {
                        *base.add(ahead + output.bytes.len() - distance)
                    }
                }};
            }
            macro_rules! normalize {
                () => {
                    if range < 1 << 24 {
                        range <<= 8;
                        code = code << 8 | u32::from(*from);
                        from = from.add(1);
                    }
                };
            }
            /// One bit that a branch predictor may well guess.
            macro_rules! bit {
                ($at:expr) => {{
                    normalize!();
                    let place = probabilities.add($at);
                    let probability = u32::from(*place);
                    let bound = (range >> 11) * probability;
                    if code < bound {
                        range = bound;
                        *place = (probability + ((2048 - probability) >> 5)) as u16;
                        false
                    } else {
                        range -= bound;
                        code -= bound;
                        *place = (probability - (probability >> 5)) as u16;
                        true
                    }
                }};
            }
            /// One bit without a branch, whose probability is at `$place`.
            macro_rules! hard_bit {
                ($place:expr, $probability:expr) => {{
                    normalize!();
                    let probability = $probability;
                    let bound = (range >> 11) * probability;
                    let zero = code < bound;
                    range = select_unpredictable(zero, bound, range.wrapping_sub(bound));
                    code = select_unpredictable(zero, code, code.wrapping_sub(bound));
                    let aim = select_unpredictable(
                        zero,
                        probability.wrapping_sub(2048 - 31),
                        probability,
                    );
                    *$place = probability.wrapping_sub((aim as i32 >> 5) as u32) as u16;
                    zero
                }};
            }
            /// A number of `$bits` bits, the highest first, with a leading one.
            macro_rules! tree {
                ($at:expr, $bits:expr) => {{
                    let tree = probabilities.add($at);
                    let mut symbol = 1usize;
                    let mut probability = u32::from(*tree.add(1));
                    for _ in 1..$bits {
                        let place = tree.add(symbol);
                        let next = tree.add(symbol * 2).cast::<u32>().read_unaligned();
                        let zero = hard_bit!(place, probability);
                        probability = select_unpredictable(zero, next & 0xFFFF, next >> 16);
                        symbol = symbol * 2 + usize::from(!zero);
                    }
                    let zero = hard_bit!(tree.add(symbol), probability);
                    symbol * 2 + usize::from(!zero)
                }};
            }
            /// A number of `$bits` bits, the lowest first.
            macro_rules! reverse_tree {
                ($at:expr, $bits:expr) => {{
                    let tree = probabilities.add($at);
                    let (mut symbol, mut value) = (1usize, 0usize);
                    for index in 0..$bits {
                        let place = tree.add(symbol);
                        let zero = hard_bit!(place, u32::from(*place));
                        symbol = symbol * 2 + usize::from(!zero);
                        value |= usize::from(!zero) << index;
                    }
                    value
                }};
            }
            macro_rules! length {
                ($at:expr, $position:expr) => {{
                    if !bit!($at) {
                        tree!($at + $position * 8, 3) - 8 + 2
                    } else if !bit!($at + MIDDLE) {
                        tree!($at + MIDDLE + $position * 8, 3) - 8 + 10
                    } else {
                        tree!($at + HIGH, 8) - 256 + 18
                    }
                }};
            }

            let mut previous = if self.position == 0 { 0 } else { byte_at!(1) };
            while to < limit && from <= input_end {
                let position = (to as usize).wrapping_add(bias);
                let place = position & position_mask;
                if !bit!(IS_MATCH + state * 16 + place) {
                    let set = ((position << 8 | usize::from(previous)) & literal_mask) << context;
                    let at = LITERAL + 3 * set;
                    let symbol = if state < 7 {
                        tree!(at, 8)
                    } else {
                        // The byte the last match would have gone on with is a guess, which
                        // picks the probabilities as long as it is right.
                        let tree = probabilities.add(at);
                        let mut guess = usize::from(byte_at!(rep0 + 1));
                        let (mut offset, mut symbol) = (0x100usize, 1usize);
                        for _ in 0..8 {
                            guess <<= 1;
                            let bit = guess & offset;
                            let place = tree.add(offset + bit + symbol);
                            let zero = hard_bit!(place, u32::from(*place));
                            symbol = symbol * 2 + usize::from(!zero);
                            offset = select_unpredictable(zero, offset ^ bit, bit);
                        }
                        symbol
                    };
                    previous = symbol as u8;
                    *to = previous;
                    to = to.add(1);
                    state = [0, 0, 0, 0, 1, 2, 3, 4, 5, 6, 4, 5][state];
                    continue;
                }

                let mut length;
                if !bit!(IS_REP + state) {
                    (rep3, rep2, rep1) = (rep2, rep1, rep0);
                    length = length!(MATCH_LENGTH, place);
                    state = if state < 7 { 7 } else { 10 };
                    let slot = tree!(SLOT + (length - 2).min(3) * 64, 6) - 64;
                    rep0 = slot;
                    if slot >= 4 {
                        let count = slot / 2 - 1;
                        rep0 = (2 | slot & 1) << count;
                        if slot < 14 {
                            rep0 += reverse_tree!(SPECIAL + rep0 - slot, count);
                        } else {
                            let mut value = 0;
                            for _ in 4..count {
                                normalize!();
                                range >>= 1;
                                let zero = code < range;
                                code = select_unpredictable(zero, code, code.wrapping_sub(range));
                                value = value * 2 + usize::from(!zero);
                            }
                            rep0 += (value << 4) + reverse_tree!(ALIGN, 4);
                            if rep0 == u32::MAX as usize {
                                stop = Ok(Stop::EndMarker);
                                break;
                            }
                        }
                    }
                } else {
                    if !bit!(IS_REP0 + state) {
                        if !bit!(IS_REP0_LONG + state * 16 + place) {
                            // Any other time, a match before this one had its distance checked.
                            if self.position == 0 && to == start {
                                stop = Err(());
                                break;
                            }
                            state = if state < 7 { 9 } else { 11 };
                            previous = byte_at!(rep0 + 1);
                            *to = previous;
                            to = to.add(1);
                            continue;
                        }
                    } else if !bit!(IS_REP1 + state) {
                        (rep1, rep0) = (rep0, rep1);
                    } else if !bit!(IS_REP2 + state) {
                        (rep2, rep1, rep0) = (rep1, rep0, rep2);
                    } else {
                        (rep3, rep2, rep1, rep0) = (rep2, rep1, rep0, rep3);
                    }
                    length = length!(REP_LENGTH, place);
                    state = if state < 7 { 8 } else { 11 };
                }

                if rep0 < to.offset_from_unsigned(oldest) && to.wrapping_add(length) <= easy {
                    copy_match(to, to.offset_from_unsigned(base), rep0 + 1, length);
                    to = to.add(length);
                } else {
                    // The start or the end of the output, or a match around a ring's end.
                    let decoded = self.position + to.offset_from_unsigned(start) as u64;
                    if rep0 as u64 >= decoded || rep0 >= output.reach {
                        stop = Err(());
                        break;
                    }
                    let room = limit.offset_from_unsigned(to);
                    self.pending = length.saturating_sub(room);
                    length = length.min(room);
                    for _ in 0..length {
                        *to = byte_at!(rep0 + 1);
                        to = to.add(1);
                    }
                }
                previous = *to.sub(1);
            }

            let written = to.offset_from_unsigned(start);
            output.at += written;
            self.position += written as u64;
            (self.range, self.code, self.state) = (range, code, state);
            self.reps = [rep0, rep1, rep2, rep3];
            Ok((from.offset_from_unsigned(input_start), stop?))
        }
    }

    /// Decodes up to the output's limit or until `input` is used up. With `more` to come, a
    /// few bytes are left, which have to come first in the next input.
    fn run(&mut self, input: &[u8], more: bool, output: &mut Output) -> Result<(usize, Stop), ()> {
        let count = self.pending.min(output.limit - output.at);
        for _ in 0..count {
            let distance = self.reps[0] + 1;
            let from = output.at.checked_sub(distance);
            output.bytes[output.at] =
                output.bytes[from.unwrap_or(output.at + output.bytes.len() - distance)];
            output.at += 1;
        }
        self.pending -= count;
        self.position += count as u64;

        let mut used = 0;
        if input.len() >= SYMBOL_INPUT {
            let stop;
            (used, stop) = self.symbols(input, output)?;
            if stop == Stop::EndMarker {
                return Ok((used, stop));
            }
        }
        if more || output.at == output.limit {
            return Ok((used, Stop::Limit));
        }
        // The last symbols may need all of the input, so zeros stand in for what follows.
        let rest = &input[used..];
        let mut tail = [0; 2 * SYMBOL_INPUT];
        tail[..rest.len()].copy_from_slice(rest);
        let (tail_used, stop) = self.symbols(&tail[..rest.len() + SYMBOL_INPUT], output)?;
        if tail_used > rest.len() {
            return Err(());
        }
        Ok((used + tail_used, stop))
    }

    /// Whether the range decoder ended where the encoder did, with `rest` left of its input.
    fn finished(&self, rest: &[u8]) -> bool {
        match rest {
            [] => self.code == 0,
            [last] => self.range < 1 << 24 && self.code << 8 | u32::from(*last) == 0,
            _ => false,
        }
    }
}

/// Decodes a plain LZMA stream, whose end its container knows.
pub struct LzmaDecoder {
    lzma: Lzma,
    window: usize,
    started: bool,
}

impl LzmaDecoder {
    pub fn new(properties: u8, window: usize) -> Option<Self> {
        let lzma = Lzma::new(properties)?;
        let started = false;
        Some(Self {
            lzma,
            window,
            started,
        })
    }
}

impl Decode for LzmaDecoder {
    fn run(
        &mut self,
        input: &[u8],
        more: bool,
        output: &mut Output,
    ) -> Result<(usize, Status), Fault> {
        if output.reach < self.window {
            return Ok((0, Status::NeedWindow(self.window)));
        }
        let mut used = 0;
        if !self.started {
            let Some(start) = input.first_chunk() else {
                return if more {
                    Ok((0, Status::NeedInput(5)))
                } else {
                    Err(Fault::Damaged)
                };
            };
            self.lzma.start(start)?;
            self.started = true;
            used = 5;
        }
        let (count, stop) = self.lzma.run(&input[used..], more, output)?;
        let status = if stop == Stop::EndMarker {
            Status::Done
        } else if output.at == output.limit {
            Status::NeedRoom
        } else if more {
            Status::NeedInput(SYMBOL_INPUT)
        } else {
            return Err(Fault::Damaged);
        };
        Ok((used + count, status))
    }
}

enum Chunk {
    /// Before a chunk's header.
    Next,
    /// So many bytes are stored as they are.
    Stored(usize),
    /// So many bytes of output come from so many bytes of input.
    Coded { output: usize, input: usize },
}

/// Decodes LZMA2: chunks of LZMA, or of stored bytes where that is shorter.
pub struct Lzma2Decoder {
    lzma: Lzma,
    chunk: Chunk,
    /// The first chunk has to start a dictionary, and the first coded one to set properties.
    needs_dictionary: bool,
    needs_properties: bool,
    window: usize,
}

impl Default for Lzma2Decoder {
    fn default() -> Self {
        Self::new()
    }
}

impl Lzma2Decoder {
    /// For a caller that sees to the window itself.
    pub fn new() -> Self {
        Self::with_window(0)
    }

    pub fn with_window(window: usize) -> Self {
        Self {
            // Any properties, as the first coded chunk replaces them.
            lzma: Lzma::new(0).expect("valid properties"),
            chunk: Chunk::Next,
            needs_dictionary: true,
            needs_properties: true,
            window,
        }
    }

    /// Start over with another stream.
    pub fn reset(&mut self) {
        self.chunk = Chunk::Next;
        self.needs_dictionary = true;
        self.needs_properties = true;
    }

    /// Starts the chunk at the start of `input`. Returns the length of its header, or how
    /// much input it needs.
    fn next(&mut self, input: &[u8]) -> Result<Result<usize, usize>, ()> {
        let Some(&control) = input.first() else {
            return Ok(Err(1));
        };
        let header = match control {
            0 => return Ok(Ok(1)),
            1 | 2 => 3,
            0x80..0xC0 => 5,
            0xC0.. => 6,
            _ => return Err(()),
        };
        let Some(sizes) = input.get(1..header) else {
            return Ok(Err(header));
        };
        let size = |at: usize| usize::from(sizes[at]) << 8 | usize::from(sizes[at + 1]);
        let coded = control >= 0x80;
        let coded_input = if coded { size(2) + 1 } else { 0 };
        if input.len() < header + coded_input {
            return Ok(Err(header + coded_input));
        }

        if control == 1 || control >= 0xE0 {
            self.lzma.position = 0;
            self.needs_dictionary = false;
            self.needs_properties = true;
        } else if self.needs_dictionary {
            return Err(());
        }
        if !coded {
            self.chunk = Chunk::Stored(size(0) + 1);
            return Ok(Ok(header));
        }
        if control >= 0xC0 {
            // Together, the contexts of a literal take at most four bits in LZMA2.
            let properties = sizes[4];
            if properties % 9 + properties / 9 % 5 > 4 || !self.lzma.set_properties(properties) {
                return Err(());
            }
            self.needs_properties = false;
        } else if self.needs_properties {
            return Err(());
        } else if control >= 0xA0 {
            self.lzma.reset_state();
        }
        let start = input[header..].first_chunk().ok_or(())?;
        self.lzma.start(start)?;
        self.chunk = Chunk::Coded {
            output: (usize::from(control & 0x1F) << 16 | size(0)) + 1,
            input: coded_input - start.len(),
        };
        Ok(Ok(header + start.len()))
    }
}

impl Decode for Lzma2Decoder {
    fn run(
        &mut self,
        input: &[u8],
        more: bool,
        output: &mut Output,
    ) -> Result<(usize, Status), Fault> {
        if output.reach < self.window {
            return Ok((0, Status::NeedWindow(self.window)));
        }
        let mut used = 0;
        loop {
            let rest = &input[used..];
            let needed = match self.chunk {
                Chunk::Next => match self.next(rest)? {
                    Ok(1) => return Ok((used + 1, Status::Done)),
                    Ok(count) => {
                        used += count;
                        continue;
                    }
                    Err(needed) => needed,
                },
                Chunk::Stored(left) => {
                    let count = left.min(rest.len()).min(output.limit - output.at);
                    output.bytes[output.at..][..count].copy_from_slice(&rest[..count]);
                    output.at += count;
                    self.lzma.position += count as u64;
                    used += count;
                    if count == left {
                        self.chunk = Chunk::Next;
                        continue;
                    }
                    self.chunk = Chunk::Stored(left - count);
                    1
                }
                Chunk::Coded {
                    output: size,
                    input,
                } if rest.len() >= input => {
                    let (start, limit) = (output.at, output.limit);
                    output.limit = limit.min(start + size);
                    let (count, _) = self.lzma.run(&rest[..input], false, output)?;
                    output.limit = limit;
                    used += count;
                    let left = size - (output.at - start);
                    self.chunk = Chunk::Coded {
                        output: left,
                        input: input - count,
                    };
                    if left == 0 {
                        if self.lzma.pending != 0 || !self.lzma.finished(&rest[count..input]) {
                            return Err(Fault::Damaged);
                        }
                        used += input - count;
                        self.chunk = Chunk::Next;
                        continue;
                    }
                    if output.at < limit {
                        return Err(Fault::Damaged);
                    }
                    input
                }
                Chunk::Coded { input, .. } => input,
            };
            return if output.at == output.limit {
                Ok((used, Status::NeedRoom))
            } else if more {
                Ok((used, Status::NeedInput(needed)))
            } else {
                Err(Fault::Damaged)
            };
        }
    }
}

/// Cuts an LZMA2 stream before each new dictionary, into parts for [`decode_lzma2`] with the
/// sizes of their output. `None` if it is damaged.
pub fn lzma2_parts(input: &[u8]) -> Option<Vec<(&[u8], usize)>> {
    let mut parts = Vec::new();
    let (mut start, mut at, mut size) = (0, 0, 0);
    loop {
        let control = *input.get(at)?;
        if (control <= 1 || control >= 0xE0) && at > start {
            parts.push((&input[start..at], size));
            (start, size) = (at, 0);
        }
        let number = |at: usize| Some(u16::from_be_bytes(*input.get(at..)?.first_chunk()?));
        let low = usize::from(number(at + 1).unwrap_or(0));
        at += match control {
            0 => return Some(parts),
            1 | 2 => {
                size += low + 1;
                3 + low + 1
            }
            0x80.. => {
                size += (usize::from(control & 0x1F) << 16 | low) + 1;
                let header = if control >= 0xC0 { 6 } else { 5 };
                header + usize::from(number(at + 3)?) + 1
            }
            _ => return None,
        };
    }
}

/// Decodes a part of an LZMA2 stream that starts with a new dictionary into `out`, which it
/// has to fill.
pub fn decode_lzma2(input: &[u8], out: &mut [u8]) -> Result<(), Fault> {
    let limit = out.len();
    let mut output = Output {
        bytes: out,
        at: 0,
        limit,
        reach: usize::MAX,
    };
    // A stream's end need not follow, so other input might as well.
    let (used, _) = Lzma2Decoder::new().run(input, true, &mut output)?;
    if used == input.len() && output.at == limit {
        Ok(())
    } else {
        Err(Fault::Damaged)
    }
}
