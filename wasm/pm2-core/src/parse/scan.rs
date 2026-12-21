//! Byte-scanning primitives shared by the line-shape parsers.

use simd_core::{Template, find_at_most};

/// Length of `YYYY-MM-DDTHH:MM:SS`, without the colon after it.
pub(super) const TIMESTAMP_LEN: usize = 19;
/// How most lines reset the colour around a request.
const ANSI_RESET: &[u8] = b"\x1b[0m";

#[inline(always)]
pub(super) fn is_digit(byte: u8) -> bool {
    byte.is_ascii_digit()
}

/// Skip ANSI CSI escapes (`ESC [` ... final byte).
#[inline(always)]
fn skip_ansi(buf: &[u8], mut index: usize, end: usize) -> usize {
    if buf[index..end].starts_with(ANSI_RESET) {
        return index + ANSI_RESET.len();
    }
    while index + 1 < end && buf[index] == 0x1b && buf[index + 1] == b'[' {
        index += 2;
        while index < end {
            let byte = buf[index];
            index += 1;
            if (0x40..=0x7e).contains(&byte) {
                break;
            }
        }
    }
    index
}

/// Skip spaces, tabs, and ANSI escapes.
#[inline(always)]
pub(super) fn skip_space_ansi(buf: &[u8], mut index: usize, end: usize) -> usize {
    while index < end {
        let byte = buf[index];
        if byte == b' ' || byte == b'\t' {
            index += 1;
            continue;
        }
        if byte == 0x1b && index + 1 < end && buf[index + 1] == b'[' {
            index = skip_ansi(buf, index, end);
            continue;
        }
        break;
    }
    index
}

#[inline(always)]
pub(super) fn only_space_ansi_left(buf: &[u8], index: usize, end: usize) -> bool {
    skip_space_ansi(buf, index, end) >= end
}

/// The body start after `YYYY-MM-DD[T ]HH:MM:SS:` at `start`.
#[inline(always)]
pub(super) fn skip_timestamp(buf: &[u8], start: usize, end: usize) -> Option<usize> {
    // Two overlapping loads cover the timestamp and its colon.
    const DATE_T: Template = Template::new(b"0000-00-00T00:00");
    const DATE_SPACE: Template = Template::new(b"0000-00-00 00:00");
    const TIME: Template = Template::new(b"-00-00T00:00:00:");
    const TIME_SPACE: Template = Template::new(b"-00-00 00:00:00:");
    let stamp = &buf[start..end];
    // Every other line fails here, before any load.
    if stamp.len() <= TIMESTAMP_LEN || stamp[TIMESTAMP_LEN] != b':' {
        return None;
    }
    let head = stamp.first_chunk::<16>()?;
    let tail = stamp[4..].first_chunk::<16>()?;
    let (date, time) = if stamp[10] == b' ' {
        (DATE_SPACE, TIME_SPACE)
    } else {
        (DATE_T, TIME)
    };
    (date.matches(head) && time.matches(tail))
        .then(|| skip_space_ansi(buf, start + TIMESTAMP_LEN + 1, end))
}

/// Path token: stops at space, tab, or an ANSI escape.
#[inline(always)]
pub(super) fn read_token(buf: &[u8], mut index: usize, end: usize) -> Option<(usize, usize)> {
    index = skip_space_ansi(buf, index, end);
    let mut token_end = index;
    // All three delimiters are at most a space; other control bytes belong to the token.
    loop {
        token_end = find_at_most(&buf[..end], token_end, b' ');
        if token_end >= end || matches!(buf[token_end], b' ' | b'\t' | 0x1b) {
            break;
        }
        token_end += 1;
    }
    (token_end > index).then_some((index, token_end))
}

const INV_POW10: [f32; 10] = [
    1.0,
    0.1,
    0.01,
    0.001,
    0.0001,
    0.00001,
    0.000001,
    0.0000001,
    0.00000001,
    0.000000001,
];

/// `whole.fraction`, whose fraction has `digits` digits (at most 9).
#[inline(always)]
pub(super) fn decimal(whole: u32, fraction: u32, digits: usize) -> f32 {
    whole as f32 + fraction as f32 * INV_POW10[digits]
}

#[inline(always)]
pub(super) fn parse_float(buf: &[u8], mut index: usize, end: usize) -> Option<(f32, usize)> {
    index = skip_space_ansi(buf, index, end);
    if index >= end || (!is_digit(buf[index]) && buf[index] != b'.') {
        return None;
    }
    let start = index;
    let (integer, after_integer) = consume_digits(buf, index, end);
    index = after_integer;
    if index < end && buf[index] == b'.' {
        index += 1;
        let fraction_start = index;
        // More digits than this overflow `u32` and are far below what `f32` keeps.
        let kept_end = end.min(index + INV_POW10.len() - 1);
        let (fraction, after_kept) = consume_digits(buf, index, kept_end);
        let fraction_digits = after_kept - fraction_start;
        index = after_kept;
        while index < end && is_digit(buf[index]) {
            index += 1;
        }
        if index == start || (index == fraction_start && fraction_start == start + 1) {
            return None;
        }
        return Some((decimal(integer, fraction, fraction_digits), index));
    }
    if index == start {
        return None;
    }
    Some((integer as f32, index))
}

/// Decimal digits as `u32`, wrapping like the original multiply loop did.
#[inline(always)]
fn consume_digits(buf: &[u8], mut index: usize, end: usize) -> (u32, usize) {
    let mut value = 0u32;
    while index < end && is_digit(buf[index]) {
        value = value * 10 + (buf[index] - b'0') as u32;
        index += 1;
    }
    (value, index)
}

pub(super) fn has_non_space(buf: &[u8], start: usize, end: usize) -> bool {
    let mut index = start;
    while index < end {
        let byte = buf[index];
        if byte > 32 && byte != 0x1b {
            return true;
        }
        if byte == 0x1b && index + 1 < end && buf[index + 1] == b'[' {
            index = skip_ansi(buf, index, end);
            continue;
        }
        index += 1;
    }
    false
}

pub(super) fn strip_ansi_bytes(buf: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(buf.len());
    let mut index = 0;
    while index < buf.len() {
        if index + 1 < buf.len() && buf[index] == 0x1b && buf[index + 1] == b'[' {
            index = skip_ansi(buf, index, buf.len());
            continue;
        }
        out.push(buf[index]);
        index += 1;
    }
    out
}

/// Trim spaces and tabs from both ends; other bytes stay verbatim.
pub(super) fn trim_spaces_and_tabs(bytes: &[u8]) -> &[u8] {
    let mut start = 0;
    while start < bytes.len() && (bytes[start] == b' ' || bytes[start] == b'\t') {
        start += 1;
    }
    let mut end = bytes.len();
    while end > start && (bytes[end - 1] == b' ' || bytes[end - 1] == b'\t') {
        end -= 1;
    }
    &bytes[start..end]
}

/// Trim spaces and tabs from the end; other bytes stay verbatim.
pub(super) fn trim_spaces_and_tabs_end(bytes: &[u8]) -> &[u8] {
    let mut end = bytes.len();
    while end > 0 && (bytes[end - 1] == b' ' || bytes[end - 1] == b'\t') {
        end -= 1;
    }
    &bytes[..end]
}
