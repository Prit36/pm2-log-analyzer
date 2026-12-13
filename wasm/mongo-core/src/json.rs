//! Shared JSON byte helpers. Commands in the log can be cut short by the server, so every
//! walk ends quietly at the end of the bytes.

/// Which of 64 bytes equal `wanted`, as a bitmask with the first byte lowest.
#[inline(always)]
fn equal_mask(block: &[u8; 64], wanted: u8) -> u64 {
    #[cfg(target_arch = "wasm32")]
    use std::arch::wasm32::{i8x16_bitmask as bitmask, u8x16_eq as equal, u8x16_splat, v128_load};
    #[cfg(target_arch = "x86_64")]
    use std::arch::x86_64::{
        __m128i, _mm_cmpeq_epi8 as equal, _mm_loadu_si128, _mm_movemask_epi8 as bitmask,
        _mm_set1_epi8,
    };

    let mut mask = 0;
    for part in 0..4 {
        // SAFETY: each of the four 16-byte loads lies inside the 64-byte block and needs no
        // alignment; SSE2 is part of x86-64, and the Wasm build enables SIMD.
        #[allow(unused_unsafe)]
        let bits = unsafe {
            let start = block.as_ptr().add(part * 16);
            #[cfg(target_arch = "x86_64")]
            let (bytes, wanted) = (
                _mm_loadu_si128(start.cast::<__m128i>()),
                _mm_set1_epi8(wanted as i8),
            );
            #[cfg(target_arch = "wasm32")]
            let (bytes, wanted) = (v128_load(start.cast()), u8x16_splat(wanted));
            bitmask(equal(bytes, wanted)) as u16
        };
        mask |= u64::from(bits) << (part * 16);
    }
    mask
}

/// The bytes of a block that follow an escaping backslash; `escaping` carries one that
/// ends the block over to the next.
fn escaped_mask(backslashes: u64, escaping: &mut bool) -> u64 {
    let mut escaped = 0;
    for bit in 0..64 {
        if *escaping {
            escaped |= 1 << bit;
            *escaping = false;
        } else {
            *escaping = backslashes >> bit & 1 == 1;
        }
    }
    escaped
}

/// The balanced `open`..`close` span starting at `start`, quoted strings respected.
///
/// An unterminated span runs to the end of `bytes`. Commands reach 10 KB and are walked
/// once per nesting level, so this looks at 64 bytes at a time.
pub(crate) fn scan_balanced(bytes: &[u8], start: usize, open: u8, close: u8) -> &[u8] {
    let mut depth = 1;
    let mut index = start + 1;
    let mut escaping = false;
    // All ones while a string runs on from the block before.
    let mut in_string = 0u64;
    while index < bytes.len() {
        let mut padded = [0; 64];
        let block = bytes[index..].first_chunk().unwrap_or_else(|| {
            let rest = &bytes[index..];
            padded[..rest.len()].copy_from_slice(rest);
            &padded
        });
        let mut quotes = equal_mask(block, b'"');
        let backslashes = equal_mask(block, b'\\');
        if backslashes != 0 || escaping {
            quotes &= !escaped_mask(backslashes, &mut escaping);
        }
        // Every bit from an opening quote up to its closing one.
        let mut strings = quotes;
        for shift in [1, 2, 4, 8, 16, 32] {
            strings ^= strings << shift;
        }
        strings ^= in_string;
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
fn string_end(bytes: &[u8], mut index: usize) -> usize {
    while let Some(offset) = memchr::memchr2(b'"', b'\\', bytes.get(index..).unwrap_or(&[])) {
        index += offset;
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
            let length = bytes[start..]
                .iter()
                .position(|byte| matches!(byte, b',' | b'}' | b']') || byte.is_ascii_whitespace())
                .unwrap_or(bytes.len() - start);
            &bytes[start..start + length]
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

/// The text of a string value, with its escapes resolved.
pub(crate) fn text(value: &[u8]) -> String {
    let inner = value.strip_prefix(b"\"").unwrap_or(value);
    let inner = inner.strip_suffix(b"\"").unwrap_or(inner);
    if !inner.contains(&b'\\') {
        return String::from_utf8_lossy(inner).into_owned();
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
    String::from_utf8_lossy(&out).into_owned()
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
