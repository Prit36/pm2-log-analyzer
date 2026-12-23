//! PPMd variant H, which 7z archives and RAR ones up to version 4 use for text.
//!
//! It predicts each byte from the few before it: every such context counts what followed it so
//! far. A byte that is new to a context is an escape to the next shorter one. The model is
//! Dmitry Shkarin's, after Igor Pavlov's `Ppmd7.c`, which is in the public domain. The model
//! starts over when its memory is full, so that has to happen where it does in the programs
//! that write archives, and the allocator is a part of the format as well.

use crate::{Decode, Fault, Output, Status};

/// The unit of the model's memory: a context, or two states.
const UNIT: u32 = 12;
const STATE: u32 = size_of::<State>() as u32;
/// Free blocks come in this many sizes, up to 128 units.
const SIZES: usize = 38;

const fn block_sizes() -> ([u8; SIZES], [u8; 129]) {
    let mut units = [0; SIZES];
    let mut size_of = [0; 129];
    let (mut size, mut total) = (0, 0);
    while size < SIZES {
        let step = if size < 12 { size / 4 + 1 } else { 4 };
        let mut unit = 0;
        while unit < step {
            total += 1;
            size_of[total] = size as u8;
            unit += 1;
        }
        units[size] = total as u8;
        size += 1;
    }
    (units, size_of)
}

/// How many units each size has, and the smallest size for a number of units.
const BLOCKS: ([u8; SIZES], [u8; 129]) = block_sizes();
static UNITS: [u8; SIZES] = BLOCKS.0;
static SIZE_OF: [u8; 129] = BLOCKS.1;

fn units(size: usize) -> u32 {
    u32::from(UNITS[size])
}

fn size_of_units(units: u32) -> usize {
    usize::from(SIZE_OF[units as usize])
}

/// A symbol of a context, how often it came, and where the text goes on: a context, or a place
/// in the text as long as there is no context for it.
#[derive(Clone, Copy)]
#[repr(C, packed)]
struct State {
    symbol: u8,
    count: u8,
    next: u32,
}

/// The model's memory. From its start on it holds the text that has no contexts yet. Contexts
/// and lists of states take the rest, and the text's room as well when that is full.
struct Memory {
    bytes: Vec<u8>,
    size: u32,
    text: u32,
    /// Where the blocks start, and the part of them that was never used.
    blocks: u32,
    low: u32,
    high: u32,
    free: [u32; SIZES],
    until_merge: u32,
}

// The fields of a context. One with a single state has that in place of the total and the
// states' address.
const COUNT: u32 = 0;
const TOTAL: u32 = 2;
const STATES: u32 = 4;
const SHORTER: u32 = 8;
const ONLY: u32 = 2;

// The fields of a free block while merging. The first is never zero in a block that is in use.
const IN_USE: u32 = 0;
const LENGTH: u32 = 2;
const FOLLOWING: u32 = 4;

/// The memory's address and length.
#[derive(Clone, Copy)]
struct View {
    bytes: *mut u8,
    length: usize,
}

impl View {
    #[inline(always)]
    fn get<T: Copy>(self, at: u32) -> T {
        debug_assert!(at as usize + size_of::<T>() <= self.length);
        // SAFETY: addresses come from the allocator below and from the model's own records. The
        // input only picks from the symbols that these offer, so it cannot forge an address.
        // `T` is a number or `State`s, for which any bytes will do.
        unsafe { self.bytes.add(at as usize).cast::<T>().read_unaligned() }
    }

    #[inline(always)]
    fn set<T: Copy>(self, at: u32, value: T) {
        debug_assert!(at as usize + size_of::<T>() <= self.length);
        // SAFETY: as above.
        unsafe {
            self.bytes
                .add(at as usize)
                .cast::<T>()
                .write_unaligned(value)
        }
    }
}

impl Memory {
    fn new(size: u32) -> Option<Self> {
        let mut bytes = Vec::new();
        // The blocks are aligned with the end.
        let length = size as usize + (size.wrapping_neg() % 4) as usize;
        bytes.try_reserve_exact(length).ok()?;
        bytes.resize(length, 0);
        let free = [0; SIZES];
        Some(Self {
            bytes,
            size,
            text: 0,
            blocks: 0,
            low: 0,
            high: 0,
            free,
            until_merge: 0,
        })
    }

    fn clear(&mut self) {
        self.free = [0; SIZES];
        self.text = self.size.wrapping_neg() % 4;
        self.high = self.bytes.len() as u32;
        self.blocks = self.high - self.size / 8 / UNIT * 7 * UNIT;
        self.low = self.blocks;
        self.until_merge = 0;
    }

    #[inline(always)]
    fn get<T: Copy>(&self, at: u32) -> T {
        self.view().get(at)
    }

    #[inline(always)]
    fn set<T: Copy>(&mut self, at: u32, value: T) {
        self.view().set(at, value);
    }

    #[inline(always)]
    fn view(&self) -> View {
        View {
            bytes: self.bytes.as_ptr().cast_mut(),
            length: self.bytes.len(),
        }
    }

    /// Has the processor load what is at an address that is needed soon.
    #[inline(always)]
    fn prefetch(&self, _at: u32) {
        #[cfg(target_arch = "x86_64")]
        // SAFETY: this reads nothing that the program could see, wherever it points.
        unsafe {
            use std::arch::x86_64::{_MM_HINT_T0, _mm_prefetch};
            _mm_prefetch::<_MM_HINT_T0>(self.bytes.as_ptr().wrapping_add(_at as usize).cast());
        }
    }

    #[inline(always)]
    fn swap(&mut self, first: u32, second: u32) {
        let state: State = self.get(first);
        self.set(first, self.get::<State>(second));
        self.set(second, state);
    }

    /// Moves the state at `at` to `to`, and those from there on up by one.
    fn rotate(&mut self, to: u32, at: u32) {
        let state: State = self.get(at);
        self.bytes
            .copy_within(to as usize..at as usize, (to + STATE) as usize);
        self.set(to, state);
    }

    #[inline(always)]
    fn release(&mut self, block: u32, size: usize) {
        self.set(block, self.free[size]);
        self.free[size] = block;
    }

    #[inline(always)]
    fn reuse(&mut self, size: usize) -> Option<u32> {
        let block = self.free[size];
        if block == 0 {
            return None;
        }
        self.free[size] = self.get(block);
        Some(block)
    }

    /// Releases any number of units up to the largest block's.
    fn release_units(&mut self, block: u32, count: u32) {
        let mut size = size_of_units(count);
        if units(size) != count {
            size -= 1;
            let kept = units(size);
            self.release(block + kept * UNIT, size_of_units(count - kept));
        }
        self.release(block, size);
    }

    /// Joins free blocks that are next to each other.
    #[cold]
    fn merge(&mut self) {
        self.until_merge = 255;
        if self.low != self.high {
            // What was never used is not to be joined.
            self.set(self.low + IN_USE, 1u16);
        }
        let mut first = 0;
        for size in 0..SIZES {
            let mut next = std::mem::take(&mut self.free[size]);
            while next != 0 {
                let block = next;
                next = self.get(block);
                self.set(block + IN_USE, 0u16);
                self.set(block + LENGTH, units(size) as u16);
                self.set(block + FOLLOWING, first);
                first = block;
            }
        }
        let (mut previous, mut next) = (0, first);
        while next != 0 {
            let block = next;
            next = self.get(block + FOLLOWING);
            let mut length = u32::from(self.get::<u16>(block + LENGTH));
            if length == 0 {
                // An earlier block took this one in, and will write over it when it is split.
                match previous {
                    0 => first = next,
                    _ => self.set(previous + FOLLOWING, next),
                }
                continue;
            }
            previous = block;
            // The memory ends with the shortest context, which is never free.
            loop {
                let after = block + length * UNIT;
                let longer = length + u32::from(self.get::<u16>(after + LENGTH));
                if self.get::<u16>(after + IN_USE) != 0 || longer > 0xFFFF {
                    break;
                }
                self.set(after + LENGTH, 0u16);
                length = longer;
                self.set(block + LENGTH, length as u16);
            }
        }
        // One that a later block took in comes before that, so it still has its length of zero.
        let mut next = first;
        while next != 0 {
            let mut block = next;
            next = self.get(block + FOLLOWING);
            let mut length = u32::from(self.get::<u16>(block + LENGTH));
            while length > 128 {
                self.release(block, SIZES - 1);
                block += 128 * UNIT;
                length -= 128;
            }
            if length != 0 {
                self.release_units(block, length);
            }
        }
    }

    /// Takes a block from a larger one or from the text's room. `None` when that is full too.
    #[cold]
    fn scrape(&mut self, size: usize) -> Option<u32> {
        if self.until_merge == 0 {
            self.merge();
            if let Some(block) = self.reuse(size) {
                return Some(block);
            }
        }
        for larger in size + 1..SIZES {
            if let Some(block) = self.reuse(larger) {
                self.release_units(block + units(size) * UNIT, units(larger) - units(size));
                return Some(block);
            }
        }
        self.until_merge -= 1;
        let length = units(size) * UNIT;
        if self.blocks - self.text <= length {
            return None;
        }
        self.blocks -= length;
        Some(self.blocks)
    }

    #[inline(always)]
    fn take(&mut self, size: usize) -> Option<u32> {
        if let Some(block) = self.reuse(size) {
            return Some(block);
        }
        let block = self.low;
        let length = units(size) * UNIT;
        if self.high - block >= length {
            self.low += length;
            return Some(block);
        }
        self.scrape(size)
    }

    #[inline(always)]
    fn take_context(&mut self) -> Option<u32> {
        if self.high != self.low {
            self.high -= UNIT;
            return Some(self.high);
        }
        self.reuse(0).or_else(|| self.scrape(0))
    }
}

/// Adapts how likely an escape is in contexts of the same shape.
#[derive(Clone, Copy, Default)]
struct Escape {
    sum: u16,
    shift: u8,
    left: u8,
}

const LARGEST_COUNT: u32 = 124;
/// Probabilities of contexts with a single state are out of 2 to the power of this.
const BITS: u32 = 14;
/// How fast those adapt: by one 2 to the power of this at a time.
const RATE: u32 = 7;

/// Puts how many states a context has that longer ones did not, less one, into classes: three
/// of a single number, and from then on each has one number more than the one before.
static SHAPE: [u8; 256] = {
    let mut table = [0; 256];
    let (mut at, mut class, mut left) = (0, 0, 1);
    while at < 256 {
        table[at] = class;
        left -= 1;
        if left == 0 {
            class += 1;
            left = if class < 3 { 1 } else { class - 2 };
        }
        at += 1;
    }
    table
};

struct Model {
    memory: Memory,
    /// How many bytes the longest contexts have, and how many fewer the current one has.
    order: u32,
    missing: u32,
    /// The context of the current byte, and the longest one it was looked for in.
    context: u32,
    longest: u32,
    /// The state of the last byte.
    found: u32,
    first_escape: u32,
    /// Whether the last byte was the likely one, and for how long that has been going on.
    likely: u32,
    run: i32,
    first_run: i32,
    /// 8 where the last byte was no control character, space, digit or punctuation mark.
    letter: u32,
    escapes: [Escape; 25 * 16],
    single: [[u16; 64]; 128],
}

/// Whether a symbol is 64 or higher.
#[inline(always)]
fn is_letter(symbol: u8) -> u32 {
    u32::from(symbol >= 0x40)
}

impl Model {
    fn new(order: u32, size: u32) -> Option<Box<Self>> {
        let mut model = Box::new(Self {
            memory: Memory::new(size)?,
            order,
            missing: 0,
            context: 0,
            longest: 0,
            found: 0,
            first_escape: 0,
            likely: 0,
            run: 0,
            first_run: 0,
            letter: 0,
            escapes: [Escape::default(); 25 * 16],
            single: [[0; 64]; 128],
        });
        model.restart();
        Some(model)
    }

    #[cold]
    fn restart(&mut self) {
        let memory = &mut self.memory;
        memory.clear();
        // The shortest context, with every symbol, is last in the memory.
        memory.high -= UNIT;
        let (context, states) = (memory.high, memory.low);
        memory.low += 128 * UNIT;
        memory.set(context + COUNT, 256u16);
        memory.set(context + TOTAL, 257u16);
        memory.set(context + STATES, states);
        memory.set(context + SHORTER, 0u32);
        for symbol in 0..=255 {
            let at = states + u32::from(symbol) * STATE;
            memory.set(
                at,
                State {
                    symbol,
                    count: 1,
                    next: 0,
                },
            );
        }
        (self.context, self.longest, self.found) = (context, context, states);
        self.missing = self.order;
        self.first_run = -(self.order.min(12) as i32) - 1;
        self.run = self.first_run;
        self.likely = 0;

        const FIRST: [u16; 8] = [
            0x3CDD, 0x1F3F, 0x59BF, 0x48F3, 0x64A1, 0x5ABC, 0x6632, 0x6051,
        ];
        for (count, row) in self.single.iter_mut().enumerate() {
            for (column, probability) in row.iter_mut().enumerate() {
                *probability = (1 << BITS) - FIRST[column % 8] / (count as u16 + 2);
            }
        }
        for (shape, escape) in self.escapes.iter_mut().enumerate() {
            *escape = Escape {
                sum: (5 * (shape as u16 / 16) + 10) << 3,
                shift: 3,
                left: 4,
            };
        }
    }

    #[inline(always)]
    fn count(&self, context: u32) -> u32 {
        u32::from(self.memory.get::<u16>(context + COUNT))
    }

    #[inline(always)]
    fn total(&self, context: u32) -> u32 {
        u32::from(self.memory.get::<u16>(context + TOTAL))
    }

    #[inline(always)]
    fn state_count(&self, state: u32) -> u32 {
        u32::from(self.memory.get::<State>(state).count)
    }

    /// The state for `symbol` in a context that has one.
    #[inline(always)]
    fn find(&self, context: u32, symbol: u8) -> u32 {
        if self.count(context) == 1 {
            return context + ONLY;
        }
        let memory = self.memory.view();
        let mut state = memory.get(context + STATES);
        while memory.get::<u8>(state) != symbol {
            state += STATE;
        }
        state
    }

    /// Makes the contexts that end with the last byte and are longer than the ones there are.
    /// Returns the longest, or `None` when the memory is full.
    #[inline(never)]
    fn extend(&mut self) -> Option<u32> {
        let State {
            symbol, next: text, ..
        } = self.memory.get(self.found);
        let mut context = self.context;
        // The states that need such a context, from the longest on.
        let mut states = [0; MAX_ORDER as usize];
        let mut count = 0;
        if self.missing != 0 {
            states[0] = self.found;
            count = 1;
        }
        loop {
            let shorter = self.memory.get(context + SHORTER);
            if shorter == 0 {
                break;
            }
            context = shorter;
            let state = self.find(context, symbol);
            let next = self.memory.get::<State>(state).next;
            if next != text {
                context = next;
                break;
            }
            states[count] = state;
            count += 1;
        }
        if count == 0 {
            return Some(context);
        }

        // Each gets the text's next byte as its only state.
        let next_symbol = self.memory.get(text);
        let state = self.find(context, next_symbol);
        let state_count = self.state_count(state);
        let new_count = match self.count(context) {
            1 => state_count,
            symbols => {
                let count = state_count - 1;
                let others = self.total(context) - symbols - count;
                match 2 * count <= others {
                    true => 1 + u32::from(5 * count > others),
                    false => 2 + (2 * count + others - 1) / (2 * others),
                }
            }
        };
        let only = State {
            symbol: next_symbol,
            count: new_count as u8,
            next: text + 1,
        };
        for state in states[..count].iter().rev() {
            let longer = self.memory.take_context()?;
            self.memory.set(longer + COUNT, 1u16);
            self.memory.set(longer + ONLY, only);
            self.memory.set(longer + SHORTER, context);
            self.memory.set(state + 2, longer);
            context = longer;
        }
        Some(context)
    }

    /// Adds the last byte to the contexts it was new to, and goes on to the next context.
    #[inline(never)]
    fn learn(&mut self) {
        if self.try_learn().is_none() {
            self.restart();
        }
    }

    #[inline(always)]
    fn try_learn(&mut self) -> Option<()> {
        let State {
            symbol,
            count,
            next,
        } = self.memory.get(self.found);
        let count = u32::from(count);
        self.memory.prefetch(next);
        let context = self.context;
        let shorter = self.memory.get(context + SHORTER);
        if count < LARGEST_COUNT / 4 && shorter != 0 {
            let mut state = self.find(shorter, symbol);
            let mut found: State = self.memory.get(state);
            if self.count(shorter) == 1 {
                found.count += u8::from(found.count < 32);
                self.memory.set(state, found);
            } else {
                if state != self.memory.get(shorter + STATES)
                    && found.count >= self.memory.get::<State>(state - STATE).count
                {
                    self.memory.swap(state, state - STATE);
                    state -= STATE;
                }
                if u32::from(found.count) < LARGEST_COUNT - 9 {
                    self.memory.set(state + 1, found.count + 2);
                    self.memory
                        .set(shorter + TOTAL, self.total(shorter) as u16 + 2);
                }
            }
        }

        if self.missing == 0 {
            let context = self.extend()?;
            (self.context, self.longest) = (context, context);
            self.memory.set(self.found + 2, context);
            return Some(());
        }

        self.memory.set(self.memory.text, symbol);
        self.memory.text += 1;
        let text = self.memory.text;
        if text >= self.memory.blocks {
            return None;
        }
        // Where the new states lead: to the text, or straight to a longest context.
        let mut new_next = text;
        let next = if next == 0 {
            // Only the shortest context's states lead nowhere yet.
            self.memory.set(self.found + 2, text);
            context
        } else {
            let next = if next <= text { self.extend()? } else { next };
            self.missing -= 1;
            if self.missing == 0 {
                new_next = next;
                self.memory.text -= u32::from(self.longest != context);
            }
            next
        };
        let mut longer = std::mem::replace(&mut self.longest, next);
        self.context = next;
        if longer == context {
            return Some(());
        }

        let symbols = self.count(context);
        let others = self.total(context) - symbols - (count - 1);
        while longer != context {
            let states = self.count(longer);
            let mut total;
            if states == 1 {
                let block = self.memory.take(0)?;
                let mut only: State = self.memory.get(longer + ONLY);
                only.count = match u32::from(only.count) < LARGEST_COUNT / 4 - 1 {
                    true => only.count * 2,
                    false => LARGEST_COUNT as u8 - 4,
                };
                self.memory.set(block, only);
                self.memory.set(longer + STATES, block);
                total = u32::from(only.count) + self.first_escape + u32::from(symbols > 3);
            } else {
                if states.is_multiple_of(2) {
                    let size = size_of_units(states / 2);
                    if size != size_of_units(states / 2 + 1) {
                        let block = self.memory.take(size + 1)?;
                        let old: u32 = self.memory.get(longer + STATES);
                        let length = (states * STATE) as usize;
                        self.memory
                            .bytes
                            .copy_within(old as usize..old as usize + length, block as usize);
                        self.memory.release(old, size);
                        self.memory.set(longer + STATES, block);
                    }
                }
                total = self.total(longer);
                total += u32::from(2 * states < symbols)
                    + 2 * u32::from(4 * states <= symbols && total <= 8 * states);
            }
            let share = 2 * (total + 6) * count;
            let sum = others + total;
            let new_count;
            if share < 6 * sum {
                new_count = 1 + u32::from(share > sum) + u32::from(share >= 4 * sum);
                total += 3;
            } else {
                new_count = 4
                    + u32::from(share >= 9 * sum)
                    + u32::from(share >= 12 * sum)
                    + u32::from(share >= 15 * sum);
                total += new_count;
            }
            let state = self.memory.get::<u32>(longer + STATES) + states * STATE;
            self.memory.set(
                state,
                State {
                    symbol,
                    count: new_count as u8,
                    next: new_next,
                },
            );
            self.memory.set(longer + COUNT, states as u16 + 1);
            self.memory.set(longer + TOTAL, total as u16);
            longer = self.memory.get(longer + SHORTER);
        }
        Some(())
    }

    /// Halves the counts of the current context, and drops states that reach zero.
    #[cold]
    #[inline(never)]
    fn halve(&mut self) {
        let context = self.context;
        let states: u32 = self.memory.get(context + STATES);
        let symbols = self.count(context);
        let round_up = u32::from(self.missing != 0);
        // The last byte's state goes first.
        self.memory.rotate(states, self.found);
        let first = self.state_count(states);
        let mut others = self.total(context) - first;
        let mut total = (first + 4 + round_up) / 2;
        self.memory.set(states + 1, total as u8);
        let mut kept = symbols;
        for index in 1..symbols {
            let state = states + index * STATE;
            let count = self.state_count(state);
            others -= count;
            let count = (count + round_up) / 2;
            total += count;
            self.memory.set(state + 1, count as u8);
            let mut place = state;
            while place != states && count > self.state_count(place - STATE) {
                place -= STATE;
            }
            if place != state {
                self.memory.rotate(place, state);
            }
        }
        while self.state_count(states + (kept - 1) * STATE) == 0 {
            kept -= 1;
        }
        if kept != symbols {
            others += symbols - kept;
            self.memory.set(context + COUNT, kept as u16);
            let (old, new) = (symbols.div_ceil(2), kept.div_ceil(2));
            if kept == 1 {
                let mut only: State = self.memory.get(states);
                loop {
                    others /= 2;
                    only.count = only.count.div_ceil(2);
                    if others <= 1 {
                        break;
                    }
                }
                self.memory.release(states, size_of_units(old));
                self.found = context + ONLY;
                self.memory.set(self.found, only);
                return;
            }
            let (old_size, new_size) = (size_of_units(old), size_of_units(new));
            if old_size != new_size {
                if let Some(block) = self.memory.reuse(new_size) {
                    let from = states as usize;
                    let length = (new * UNIT) as usize;
                    self.memory
                        .bytes
                        .copy_within(from..from + length, block as usize);
                    self.memory.release(states, old_size);
                    self.memory.set(context + STATES, block);
                } else {
                    let rest = units(old_size) - units(new_size);
                    self.memory
                        .release_units(states + units(new_size) * UNIT, rest);
                }
            }
        }
        self.memory
            .set(context + TOTAL, (total + others.div_ceil(2)) as u16);
        self.found = self.memory.get(context + STATES);
    }

    /// Goes on to the context that the last byte leads to.
    #[inline(always)]
    fn advance(&mut self, next: u32) {
        if self.missing == 0 && next >= self.memory.blocks {
            (self.context, self.longest) = (next, next);
        } else {
            self.learn();
        }
    }

    /// Counts the state `found` once more in the current context.
    #[inline(always)]
    fn count_up(&mut self, total: u32, count: u8) {
        self.memory.set(self.context + TOTAL, total as u16 + 4);
        self.memory.set(self.found + 1, count + 4);
        if u32::from(count) + 4 > LARGEST_COUNT {
            self.halve();
        }
    }

    /// Which probability a context with a single state goes by.
    #[inline(always)]
    fn column(likely: u32, run: i32, siblings: u32, last: u8, symbol: u8) -> usize {
        let column = likely
            + (run as u32 >> 26 & 0x20)
            + 2 * u32::from(siblings > 1)
            + 2 * u32::from(siblings > 2)
            + 2 * u32::from(siblings > 11)
            + is_letter(symbol) * 16
            + is_letter(last) * 8;
        column as usize & 63
    }

    /// Decodes bytes as long as each context has a single state, that is the right one, and it
    /// leads to another context. This is what [`Model::decode`] would do, but without going
    /// through memory for the model's fields. Most of a log's bytes are like this.
    #[inline(always)]
    fn follow<const RAR: bool>(
        &mut self,
        coder: &mut Coder<RAR>,
        out: &mut [u8],
        escape: u32,
    ) -> usize {
        if self.missing != 0 {
            return 0;
        }
        let memory = self.memory.view();
        let blocks = self.memory.blocks;
        let (mut context, mut found) = (self.context, self.found);
        let (mut likely, mut run) = (self.likely, self.run);
        let mut last = memory.get(found);
        let mut written = 0;
        for byte in out {
            let state: State = memory.get(context + ONLY);
            if memory.get::<u16>(context + COUNT) != 1
                || state.next < blocks
                || RAR && u32::from(state.symbol) == escape
            {
                break;
            }
            let shorter: u32 = memory.get(context + SHORTER);
            let siblings = u32::from(memory.get::<u16>(shorter + COUNT));
            let column = Self::column(likely, run, siblings, last, state.symbol);
            let probability = &mut self.single[usize::from(state.count - 1) & 127][column];
            let old = u32::from(*probability);
            if !coder.likely_bit(old) {
                break;
            }
            *probability = (old - ((old + (1 << (RATE - 2))) >> RATE) + (1 << RATE)) as u16;
            memory.set(
                context + ONLY + 1,
                state.count + u8::from(state.count < 128),
            );
            found = context + ONLY;
            context = state.next;
            likely = 1;
            run = run.wrapping_add(1);
            last = state.symbol;
            *byte = last;
            written += 1;
        }
        (self.context, self.longest, self.found) = (context, context, found);
        (self.likely, self.run) = (likely, run);
        written
    }

    /// Decodes a byte. `None` at an end marker or where the data is damaged: then the model is
    /// of no more use.
    #[inline(always)]
    fn decode<const RAR: bool>(&mut self, coder: &mut Coder<RAR>) -> Option<u8> {
        let memory = self.memory.view();
        let mut mask;
        let context = self.context;
        let mut symbols = self.count(context);
        if symbols == 1 {
            let at = context + ONLY;
            let state: State = memory.get(at);
            self.letter = is_letter(memory.get(self.found)) * 8;
            let siblings = self.count(memory.get(context + SHORTER));
            let last = memory.get(self.found);
            let column = Self::column(self.likely, self.run, siblings, last, state.symbol);
            let probability = &mut self.single[usize::from(state.count - 1) & 127][column];
            let old = u32::from(*probability);
            let less = old - ((old + (1 << (RATE - 2))) >> RATE);
            if coder.bit(old) {
                *probability = less as u16 + (1 << RATE);
                self.found = at;
                self.memory
                    .set(at + 1, state.count + u8::from(state.count < 128));
                self.likely = 1;
                self.run = self.run.wrapping_add(1);
                self.advance(state.next);
                return Some(state.symbol);
            }
            *probability = less as u16;
            const FIRST: [u8; 16] = [25, 14, 9, 7, 5, 5, 4, 4, 4, 3, 3, 3, 2, 2, 2, 2];
            self.first_escape = u32::from(FIRST[less as usize >> 10 & 15]);
            mask = [0xFF; 256];
            mask[usize::from(state.symbol)] = 0;
            self.likely = 0;
        } else {
            let total = self.total(context);
            let states: u32 = memory.get(context + STATES);
            coder.divide(total);
            let state: State = memory.get(states);
            if coder.is_within(u32::from(state.count)) {
                self.found = states;
                self.likely = u32::from(2 * u32::from(state.count) > total);
                self.run = self.run.wrapping_add(self.likely as i32);
                self.count_up(total, state.count);
                self.advance(memory.get::<State>(self.found).next);
                return Some(state.symbol);
            }
            self.likely = 0;
            let mut before = u32::from(state.count);
            let mut at = states;
            let end = states + symbols * STATE;
            loop {
                at += STATE;
                if at == end {
                    break;
                }
                let state: State = memory.get(at);
                if coder.is_within(u32::from(state.count)) {
                    memory.set(context + TOTAL, total as u16 + 4);
                    let count = state.count + 4;
                    memory.set(at + 1, count);
                    self.found = at;
                    if count > memory.get::<State>(at - STATE).count {
                        self.memory.swap(at, at - STATE);
                        self.found -= STATE;
                        if u32::from(count) > LARGEST_COUNT {
                            self.halve();
                        }
                    }
                    self.advance(memory.get::<State>(self.found).next);
                    return Some(state.symbol);
                }
                before += u32::from(state.count);
            }
            if !coder.is_within(total - before) {
                return None;
            }
            self.letter = is_letter(memory.get(self.found)) * 8;
            mask = [0xFF; 256];
            for index in 0..symbols {
                mask[usize::from(memory.get::<u8>(states + index * STATE))] = 0;
            }
        }

        // The byte is new to the context: look in shorter ones, without what those had.
        loop {
            let masked = symbols;
            let mut context = self.context;
            while symbols == masked {
                self.missing += 1;
                context = memory.get(context + SHORTER);
                if context == 0 {
                    return None;
                }
                symbols = self.count(context);
            }
            self.context = context;
            let states: u32 = memory.get(context + STATES);
            let mut sum = 0;
            let end = states + symbols * STATE;
            let mut at = states;
            if !symbols.is_multiple_of(2) {
                let state: State = memory.get(at);
                sum = u32::from(state.count & mask[usize::from(state.symbol)]);
                at += STATE;
            }
            while at != end {
                let pair: [State; 2] = memory.get(at);
                sum += u32::from(pair[0].count & mask[usize::from(pair[0].symbol)]);
                sum += u32::from(pair[1].count & mask[usize::from(pair[1].symbol)]);
                at += 2 * STATE;
            }
            let total = self.total(context);
            let new = symbols - masked;
            let mut unused = Escape {
                sum: 0,
                shift: 7,
                left: 0,
            };
            let escape = if symbols == 256 {
                &mut unused
            } else {
                let more = self.count(memory.get(context + SHORTER)) - symbols;
                let column = u32::from(new < more)
                    + 2 * u32::from(total < 11 * symbols)
                    + 4 * u32::from(masked > new)
                    + self.letter;
                &mut self.escapes
                    [usize::from(SHAPE[(new as usize - 1) & 255]) * 16 + column as usize]
            };
            let mean = escape.sum >> escape.shift;
            escape.sum -= mean;
            let mean = u32::from(mean.max(1));
            coder.divide(sum + mean);
            if coder.is_below(sum) {
                if escape.shift < 7 {
                    escape.left -= 1;
                    if escape.left == 0 {
                        escape.sum <<= 1;
                        escape.left = 3 << escape.shift;
                        escape.shift += 1;
                    }
                }
                let mut at = states;
                let state = loop {
                    let state: State = memory.get(at);
                    if coder.is_within(u32::from(state.count & mask[usize::from(state.symbol)])) {
                        break state;
                    }
                    at += STATE;
                };
                self.found = at;
                self.run = self.first_run;
                self.count_up(total, state.count);
                self.learn();
                return Some(state.symbol);
            }
            escape.sum = escape.sum.wrapping_add((sum + mean) as u16);
            coder.skip(sum);
            if !coder.is_within(mean) {
                return None;
            }
            for index in 0..symbols {
                mask[usize::from(memory.get::<u8>(states + index * STATE))] = 0;
            }
        }
    }
}

/// Reads what the model asks for from the input: 7z's way, or RAR's, which has no carry.
struct Coder<'a, const RAR: bool> {
    registers: Registers,
    input: &'a [u8],
    /// Goes on past the input's end, where zeros follow.
    at: usize,
}

#[derive(Clone, Copy)]
struct Registers {
    range: u32,
    /// The input's place in the range.
    code: u32,
    /// Where RAR's range starts.
    low: u32,
}

impl<const RAR: bool> Coder<'_, RAR> {
    #[inline(always)]
    fn shift(&mut self) {
        let byte = self.input.get(self.at).copied().unwrap_or(0);
        self.at += 1;
        let Registers { range, code, low } = &mut self.registers;
        *code = *code << 8 | u32::from(byte);
        *range <<= 8;
        *low <<= 8;
    }

    #[inline(always)]
    fn refill(&mut self) {
        const TOP: u32 = 1 << 24;
        const BOTTOM: u32 = 1 << 15;
        if !RAR {
            while self.registers.range < TOP {
                self.shift();
            }
            return;
        }
        loop {
            let Registers { range, low, .. } = self.registers;
            if low ^ low.wrapping_add(range) >= TOP {
                if range >= BOTTOM {
                    return;
                }
                self.registers.range = low.wrapping_neg() % BOTTOM;
            }
            self.shift();
        }
    }

    /// Splits the range into `total` parts.
    #[inline(always)]
    fn divide(&mut self, total: u32) {
        self.registers.range /= total;
        if RAR {
            // Only damaged data gets the range that low.
            self.registers.range = self.registers.range.max(1);
        }
    }

    /// Whether the input is in the next `size` parts.
    #[inline(always)]
    fn is_below(&self, size: u32) -> bool {
        self.registers.code < size.wrapping_mul(self.registers.range)
    }

    #[inline(always)]
    fn skip(&mut self, size: u32) {
        let Registers { range, code, low } = &mut self.registers;
        let length = size.wrapping_mul(*range);
        *code = code.wrapping_sub(length);
        *low = low.wrapping_add(length);
    }

    /// Takes the next `size` parts if the input is in them, and otherwise skips them.
    #[inline(always)]
    fn is_within(&mut self, size: u32) -> bool {
        if self.is_below(size) {
            self.registers.range *= size;
            self.refill();
            true
        } else {
            self.skip(size);
            false
        }
    }

    /// Takes the likely side of a bit, or nothing if the other one came.
    #[inline(always)]
    fn likely_bit(&mut self, probability: u32) -> bool {
        let part = self.registers.range >> BITS;
        let range = part * probability;
        let is_likely = self.registers.code < range;
        if is_likely {
            self.registers.range = range;
            self.refill();
        }
        is_likely
    }

    #[inline(always)]
    fn bit(&mut self, probability: u32) -> bool {
        let whole = self.registers.range;
        self.registers.range >>= BITS;
        let is_likely = self.is_below(probability);
        if is_likely {
            self.registers.range *= probability;
        } else {
            self.skip(probability);
            self.registers.range = match RAR {
                true => self.registers.range * ((1 << BITS) - probability),
                false => whole - self.registers.range * probability,
            };
        }
        self.refill();
        is_likely
    }
}

const MAX_ORDER: u32 = 64;
/// So many zeros after the input's end mean that it was cut off. A few are normal in RAR.
const MAX_PADDING: usize = 64;

/// The most input that one byte takes.
fn margin(order: u32) -> usize {
    (order as usize + 2) * 4
}

/// Why [`run`] stopped.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Stop {
    NeedInput,
    NeedRoom,
    /// The escape byte came, which is not written.
    Escape,
    /// The model's end marker came, or the data is damaged.
    End,
}

/// Decodes until the output is full, `input` may not suffice for one more byte, or `escape`
/// comes, which is 256 or more if there is none. Returns how much was read and written.
#[inline(always)]
fn run<const RAR: bool>(
    model: &mut Model,
    registers: &mut Registers,
    input: &[u8],
    more: bool,
    out: &mut [u8],
    escape: u32,
) -> (usize, usize, Stop) {
    let mut coder = Coder::<RAR> {
        registers: *registers,
        input,
        at: 0,
    };
    let margin = margin(model.order);
    let mut written = 0;
    let stop = 'stop: loop {
        let left = input.len().saturating_sub(coder.at);
        // So many bytes surely have all of their input.
        let count = if more {
            left / margin
        } else {
            (left / margin).max(1)
        };
        if written == out.len() {
            break Stop::NeedRoom;
        }
        if count == 0 {
            break Stop::NeedInput;
        }
        let end = out.len().min(written + count);
        while written < end {
            written += model.follow(&mut coder, &mut out[written..end], escape);
            let Some(byte) = out[..end].get_mut(written) else {
                break;
            };
            match model.decode(&mut coder) {
                None => break 'stop Stop::End,
                Some(symbol) if RAR && u32::from(symbol) == escape => break 'stop Stop::Escape,
                Some(symbol) => *byte = symbol,
            }
            written += 1;
        }
        if coder.at > input.len() + MAX_PADDING {
            break Stop::End;
        }
    };
    *registers = coder.registers;
    (coder.at, written, stop)
}

/// Decodes PPMd data in 7z archives.
pub struct PpmdDecoder {
    model: Box<Model>,
    registers: Option<Registers>,
}

impl PpmdDecoder {
    pub fn new(order: u32, memory: u32) -> Result<Self, Fault> {
        if !(2..=MAX_ORDER).contains(&order) || !(1 << 11..=u32::MAX - 36).contains(&memory) {
            return Err(Fault::Damaged);
        }
        let model = Model::new(order, memory);
        let model = model.ok_or(Fault::Unsupported("more memory than there is"))?;
        Ok(Self {
            model,
            registers: None,
        })
    }
}

impl Decode for PpmdDecoder {
    fn run(
        &mut self,
        input: &[u8],
        more: bool,
        output: &mut Output,
    ) -> Result<(usize, Status), Fault> {
        const START: usize = 5;
        let mut used = 0;
        let registers = match &mut self.registers {
            Some(registers) => registers,
            None => {
                let start: Option<&[u8; START]> = input.first_chunk();
                match start {
                    None if more => return Ok((0, Status::NeedInput(START))),
                    Some([0, code @ ..]) => {
                        used = START;
                        let code = u32::from_be_bytes(*code);
                        self.registers.insert(Registers {
                            range: u32::MAX,
                            code,
                            low: 0,
                        })
                    }
                    _ => return Err(Fault::Damaged),
                }
            }
        };
        let input = &input[used..];
        let out = &mut output.bytes[output.at..output.limit];
        let (read, written, stop) = run::<false>(&mut self.model, registers, input, more, out, 256);
        output.at += written;
        match stop {
            Stop::NeedRoom if read <= input.len() => Ok((used + read, Status::NeedRoom)),
            Stop::NeedInput => Ok((used + read, Status::NeedInput(margin(self.model.order)))),
            _ => Err(Fault::Damaged),
        }
    }
}

/// Decodes PPMd data in RAR archives, where the model outlives a block and even a file.
#[derive(Default)]
pub struct RarPpmd {
    model: Option<Box<Model>>,
    /// `None` at the start of a block.
    registers: Option<Registers>,
    /// How many zeros the block took after the input's end.
    padding: usize,
}

impl RarPpmd {
    /// A block's start, ahead of its first byte's input.
    const START: usize = 4;

    pub fn has_model(&self) -> bool {
        self.model.is_some()
    }

    pub fn drop_model(&mut self) {
        self.model = None;
    }

    /// Starts a block, with a new model of an order and a size in bytes or with the last one.
    pub fn start(&mut self, new: Option<(u32, u32)>) -> Result<(), Fault> {
        self.registers = None;
        self.padding = 0;
        if let Some((order, memory)) = new {
            debug_assert!((2..=MAX_ORDER).contains(&order) && memory >= 1 << 20);
            match &mut self.model {
                Some(model) if model.memory.size == memory => {
                    model.order = order;
                    model.restart();
                }
                model => {
                    *model = None;
                    *model = Model::new(order, memory);
                }
            }
        }
        match self.model {
            Some(_) => Ok(()),
            None => Err(Fault::Unsupported("more memory than there is")),
        }
    }

    /// How much input a call should get if there is more to come.
    pub fn wanted_input(&self) -> usize {
        Self::START + self.model.as_ref().map_or(0, |model| margin(model.order))
    }

    /// Decodes into `out` up to the byte `escape`. Returns how much was read and written.
    pub fn run(
        &mut self,
        input: &[u8],
        more: bool,
        out: &mut [u8],
        escape: Option<u8>,
    ) -> (usize, usize, Stop) {
        let Some(model) = &mut self.model else {
            return (0, 0, Stop::End);
        };
        let mut used = 0;
        let registers = match &mut self.registers {
            Some(registers) => registers,
            None => match input.first_chunk() {
                Some(code) => {
                    used = Self::START;
                    let code = u32::from_be_bytes(*code);
                    self.registers.insert(Registers {
                        range: u32::MAX,
                        code,
                        low: 0,
                    })
                }
                None if more => return (0, 0, Stop::NeedInput),
                None => return (0, 0, Stop::End),
            },
        };
        let escape = escape.map_or(256, u32::from);
        let (read, written, mut stop) =
            run::<true>(model, registers, &input[used..], more, out, escape);
        used += read;
        self.padding += used.saturating_sub(input.len());
        if self.padding > MAX_PADDING {
            stop = Stop::End;
        }
        if stop == Stop::End {
            self.model = None;
        }
        (used.min(input.len()), written, stop)
    }
}
