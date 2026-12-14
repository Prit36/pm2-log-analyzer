//! Shared JSON byte helpers. Commands in the log can be cut short by the server, so every
//! walk ends quietly at the end of the bytes.

use std::borrow::Cow;

use simd_core::{block_at, equal_mask, find_any, prefix_xor};

/// The bytes of a block that follow an escaping backslash. `escaped` is 1 when the block
/// before ended in one, and is updated for the next block.
#[inline(always)]
fn escaped_mask(backslashes: u64, escaped: &mut u64) -> u64 {
    const EVEN: u64 = 0x5555_5555_5555_5555;
    let backslashes = backslashes & !*escaped;
    let after = backslashes << 1 | *escaped;
    // Adding a run of backslashes to its start carries out past its end, which leaves the
    // runs that start on odd bits told apart from the others by the parity of that end.
    let odd_starts = backslashes & !EVEN & !after;
    let (carried, overflow) = odd_starts.overflowing_add(backslashes);
    *escaped = u64::from(overflow);
    (EVEN ^ carried << 1) & after
}

/// The balanced `open`..`close` span starting at `start`, quoted strings respected.
///
/// An unterminated span runs to the end of `bytes`. Commands reach 10 KB and are walked
/// once per nesting level, so this looks at 64 bytes at a time.
pub(crate) fn scan_balanced(bytes: &[u8], start: usize, open: u8, close: u8) -> &[u8] {
    let mut depth = 1;
    let mut index = start + 1;
    let mut escaped = 0;
    // All ones while a string runs on from the block before.
    let mut in_string = 0u64;
    let mut padded = [0; 64];
    while index < bytes.len() {
        let block = block_at(bytes, index, &mut padded);
        let mut quotes = equal_mask(block, b'"');
        let backslashes = equal_mask(block, b'\\');
        if backslashes | escaped != 0 {
            quotes &= !escaped_mask(backslashes, &mut escaped);
        }
        // Every bit from an opening quote up to its closing one.
        let strings = prefix_xor(quotes) ^ in_string;
        in_string = ((strings as i64) >> 63) as u64;
        let opens = equal_mask(block, open) & !strings;
        let closes = equal_mask(block, close) & !strings;
        if closes.count_ones() >= depth {
            let mut left = closes;
            let mut closed = 0;
            while left != 0 {
                let bit = left.trailing_zeros();
                closed += 1;
                if depth + (opens & ((1 << bit) - 1)).count_ones() == closed {
                    return &bytes[start..index + bit as usize + 1];
                }
                left &= left - 1;
            }
        }
        depth = depth + opens.count_ones() - closes.count_ones();
        index += 64;
    }
    &bytes[start.min(bytes.len())..]
}

/// Index just past the closing quote of the string whose first character is at `index`.
#[inline]
fn string_end(bytes: &[u8], mut index: usize) -> usize {
    while let Some(found) = find_any(bytes, index, [b'"', b'\\']) {
        index = found;
        if bytes[index] == b'"' {
            return index + 1;
        }
        index += 2;
    }
    bytes.len()
}

fn skip_space(bytes: &[u8], mut index: usize) -> usize {
    while index < bytes.len() && bytes[index].is_ascii_whitespace() {
        index += 1;
    }
    index
}

/// The value that starts at `start`: an object, array, string, number or literal.
fn value_at(bytes: &[u8], start: usize) -> &[u8] {
    match bytes.get(start) {
        Some(b'{') => scan_balanced(bytes, start, b'{', b'}'),
        Some(b'[') => scan_balanced(bytes, start, b'[', b']'),
        Some(b'"') => &bytes[start..string_end(bytes, start + 1)],
        Some(_) => {
            const ENDS: [u8; 6] = [b',', b'}', b']', b' ', b'\t', b'\r'];
            &bytes[start..find_any(bytes, start, ENDS).unwrap_or(bytes.len())]
        }
        None => &[],
    }
}

/// The `(key, value)` pairs of an object, in order. `bytes` may also start inside an
/// object, right before a member.
pub(crate) struct Members<'a> {
    bytes: &'a [u8],
    index: usize,
}

pub(crate) fn members(object: &[u8]) -> Members<'_> {
    Members {
        bytes: object,
        index: usize::from(object.first() == Some(&b'{')),
    }
}

impl<'a> Members<'a> {
    /// The bytes after the last member read.
    pub fn rest(&self) -> &'a [u8] {
        self.bytes.get(self.index..).unwrap_or(&[])
    }
}

impl<'a> Iterator for Members<'a> {
    type Item = (&'a [u8], &'a [u8]);

    #[inline]
    fn next(&mut self) -> Option<Self::Item> {
        let mut index = self.index;
        while index < self.bytes.len()
            && (self.bytes[index] == b',' || self.bytes[index].is_ascii_whitespace())
        {
            index += 1;
        }
        if self.bytes.get(index) != Some(&b'"') {
            return None;
        }
        let key_end = string_end(self.bytes, index + 1);
        let key = self.bytes.get(index + 1..key_end - 1)?;
        let colon = skip_space(self.bytes, key_end);
        if self.bytes.get(colon) != Some(&b':') {
            return None;
        }
        let value = value_at(self.bytes, skip_space(self.bytes, colon + 1));
        if value.is_empty() {
            return None;
        }
        // SAFETY: `value` is a subslice of `bytes`.
        let start = value.as_ptr() as usize - self.bytes.as_ptr() as usize;
        self.index = start + value.len();
        Some((key, value))
    }
}

/// The value of `key` in an object.
pub(crate) fn member<'a>(object: &'a [u8], key: &[u8]) -> Option<&'a [u8]> {
    members(object).find_map(|(name, value)| (name == key).then_some(value))
}

/// The elements of an array, in order.
pub(crate) fn elements(array: &[u8]) -> impl Iterator<Item = &[u8]> {
    let mut index = 1;
    std::iter::from_fn(move || {
        if array.first() != Some(&b'[') {
            return None;
        }
        while index < array.len() && (array[index] == b',' || array[index].is_ascii_whitespace()) {
            index += 1;
        }
        if index >= array.len() || array[index] == b']' {
            return None;
        }
        let value = value_at(array, index);
        index += value.len().max(1);
        Some(value)
    })
}

/// Reads nested values front to back, so none is searched for its end before it is read.
/// The methods that read a value leave the reader right after it.
#[derive(Clone)]
pub(crate) struct Walk<'a> {
    bytes: &'a [u8],
    index: usize,
}

impl<'a> Walk<'a> {
    pub fn new(bytes: &'a [u8]) -> Self {
        Self { bytes, index: 0 }
    }

    pub fn rest(&self) -> &'a [u8] {
        self.bytes.get(self.index..).unwrap_or(&[])
    }

    /// The next byte that is no separator.
    fn peek(&mut self) -> Option<u8> {
        loop {
            let byte = *self.bytes.get(self.index)?;
            if byte != b',' && !byte.is_ascii_whitespace() {
                return Some(byte);
            }
            self.index += 1;
        }
    }

    /// Steps into the object or array here, if it starts with `open`.
    pub fn enter(&mut self, open: u8) -> bool {
        let found = self.peek() == Some(open);
        self.index += usize::from(found);
        found
    }

    /// The next key of the object entered, whose value is to be read next. Steps out of the
    /// object after its last one.
    pub fn key(&mut self) -> Option<&'a [u8]> {
        let first = self.peek()?;
        if first != b'"' {
            self.index += usize::from(first == b'}');
            return None;
        }
        let start = self.index + 1;
        self.index = string_end(self.bytes, start);
        let key = self.bytes.get(start..self.index - 1)?;
        self.index = skip_space(self.bytes, self.index);
        if self.bytes.get(self.index) != Some(&b':') {
            return None;
        }
        self.index += 1;
        Some(key)
    }

    /// The whole value here.
    pub fn value(&mut self) -> &'a [u8] {
        self.index = skip_space(self.bytes, self.index);
        let value = value_at(self.bytes, self.index);
        // Broken JSON has to make progress too.
        self.index += value.len().max(1);
        value
    }

    /// Calls `read` for every member of the object here; it has to read the value.
    pub fn members(&mut self, mut read: impl FnMut(&mut Self, &'a [u8])) {
        if !self.enter(b'{') {
            self.value();
            return;
        }
        while let Some(key) = self.key() {
            read(self, key);
        }
    }

    /// Calls `read` for every element of the array here; it has to read the element.
    pub fn elements(&mut self, mut read: impl FnMut(&mut Self)) {
        if !self.enter(b'[') {
            self.value();
            return;
        }
        loop {
            match self.peek() {
                None => return,
                Some(b']') => {
                    self.index += 1;
                    return;
                }
                Some(_) => read(self),
            }
        }
    }
}

/// The text of a string value, with its escapes resolved.
pub(crate) fn text(value: &[u8]) -> Cow<'_, str> {
    let inner = value.strip_prefix(b"\"").unwrap_or(value);
    let inner = inner.strip_suffix(b"\"").unwrap_or(inner);
    if !inner.contains(&b'\\') {
        return String::from_utf8_lossy(inner);
    }
    let mut out = Vec::with_capacity(inner.len());
    let mut bytes = inner.iter();
    while let Some(&byte) = bytes.next() {
        if byte != b'\\' {
            out.push(byte);
            continue;
        }
        match bytes.next() {
            Some(b'n' | b't' | b'r') => out.push(b' '),
            Some(&escaped) => out.push(escaped),
            None => {}
        }
    }
    String::from_utf8_lossy(&out).into_owned().into()
}

/// The leading digits of a number value.
#[inline]
pub(crate) fn number(value: &[u8]) -> u64 {
    value
        .iter()
        .take_while(|byte| byte.is_ascii_digit())
        .fold(0u64, |total, byte| {
            total.wrapping_mul(10).wrapping_add(u64::from(byte - b'0'))
        })
}
