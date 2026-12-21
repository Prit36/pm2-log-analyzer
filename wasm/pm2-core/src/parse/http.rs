//! HTTP line shapes: `[timestamp] METHOD path status ms - length` and
//! `ms METHOD path`.

use super::scan::{
    decimal, is_digit, only_space_ansi_left, parse_float, read_token, skip_space_ansi,
};
use super::{LineKind, Method};
use simd_core::{Template, leading_digits};

#[inline(always)]
fn parse_method(buf: &[u8], mut index: usize, end: usize) -> Option<(Method, usize)> {
    index = skip_space_ansi(buf, index, end);
    if index >= end {
        return None;
    }
    // Fast path: method + space delimiter.
    if let Some(hit) = match_method_with_space(buf, index, end) {
        return Some(hit);
    }
    let (method, after) = match_bare_method(buf, index, end)?;
    if after < end {
        let next = buf[after];
        if next != b' ' && next != b'\t' && next != 0x1b {
            return None;
        }
    }
    Some((method, after))
}

/// `METHOD ` with the trailing space delimiter, the common PM2 form.
#[inline(always)]
fn match_method_with_space(buf: &[u8], index: usize, end: usize) -> Option<(Method, usize)> {
    let rest = &buf[index..end];
    if rest.starts_with(b"GET ") {
        return Some((Method::Get, index + 4));
    }
    if rest.starts_with(b"POST ") {
        return Some((Method::Post, index + 5));
    }
    if rest.starts_with(b"PUT ") {
        return Some((Method::Put, index + 4));
    }
    if rest.starts_with(b"PATCH ") {
        return Some((Method::Patch, index + 6));
    }
    if rest.starts_with(b"DELETE ") {
        return Some((Method::Delete, index + 7));
    }
    if rest.starts_with(b"HEAD ") {
        return Some((Method::Head, index + 5));
    }
    None
}

/// Bare `METHOD`, followed by whitespace, an ANSI escape, or the end of line.
#[inline(always)]
fn match_bare_method(buf: &[u8], index: usize, end: usize) -> Option<(Method, usize)> {
    let rest = &buf[index..end];
    match *rest.first()? {
        b'G' if rest.starts_with(b"GET") => Some((Method::Get, index + 3)),
        b'P' => {
            if rest.starts_with(b"POST") {
                Some((Method::Post, index + 4))
            } else if rest.starts_with(b"PATCH") {
                Some((Method::Patch, index + 5))
            } else if rest.starts_with(b"PUT") {
                Some((Method::Put, index + 3))
            } else {
                None
            }
        }
        b'D' if rest.starts_with(b"DELETE") => Some((Method::Delete, index + 6)),
        b'H' if rest.starts_with(b"HEAD") => Some((Method::Head, index + 4)),
        _ => None,
    }
}

#[inline(always)]
pub(super) fn try_http_a(
    buf: &[u8],
    body: usize,
    end: usize,
    stamp: Option<usize>,
) -> Option<LineKind> {
    let (method, after_method) = parse_method(buf, body, end)?;
    let (path_start, path_end) = read_token(buf, after_method, end)?;
    let (status, duration_ms) = match read_dev_tail(buf, path_end, end) {
        Some(tail) => tail,
        None => read_tail(buf, path_end, end)?,
    };
    Some(LineKind::Http {
        method,
        path_start,
        path_end,
        status,
        duration_ms,
        stamp,
    })
}

/// Status and duration of the one layout nearly every request has, the end of morgan's
/// `dev` format: ` ESC[32m200ESC[0m 21.629 ms - 112ESC[0m`. Anything else is left to
/// [`read_tail`].
#[inline(always)]
fn read_dev_tail(buf: &[u8], path_end: usize, end: usize) -> Option<(u16, f32)> {
    const STATUS: Template = Template::new(b" \x1b[00m000\x1b[0m 0?");
    const STATUS_LEN: usize = 14;
    const RESET: u32 = u32::from_le_bytes(*b"\x1b[0m");
    const UNIT: u64 = u64::from_le_bytes(*b" ms - \0\0");
    let head = buf.get(path_end..)?.first_chunk::<16>()?;
    if !STATUS.matches(head) {
        return None;
    }
    let digit = |at: usize| u16::from(head[at] - b'0');
    let status = digit(6) * 100 + digit(7) * 10 + digit(8);

    let start = path_end + STATUS_LEN;
    let number = buf.get(start..)?.first_chunk::<16>()?;
    let whole = leading_digits(number);
    // morgan rounds to three decimals; longer numbers do not fit one load.
    if whole > 8 || number[whole] != b'.' {
        return None;
    }
    let rest = buf.get(start + whole + 1..)?.first_chunk::<16>()?;
    if leading_digits(rest) != 3 {
        return None;
    }
    let unit = u64::from_le_bytes(*rest[3..].first_chunk()?);
    if unit << 16 != UNIT << 16 {
        return None;
    }
    let length = start + whole + 1 + 3 + 6;
    let reset = end.checked_sub(4).filter(|&at| at > length)?;
    if u32::from_le_bytes(*buf[reset..].first_chunk()?) != RESET {
        return None;
    }
    let length = &buf[length..reset];
    if length != b"-" && !length.iter().all(|&byte| is_digit(byte)) {
        return None;
    }
    Some((
        status,
        decimal(eight_digits(number, whole), three_digits(rest), 3),
    ))
}

/// The number in the first `count` (1 to 8) digits.
#[inline(always)]
fn eight_digits(bytes: &[u8; 16], count: usize) -> u32 {
    // The digits move to the top bytes, so the zeros below them lead; then pairs are
    // joined into wider lanes three times.
    let word = u64::from_le_bytes(*bytes.first_chunk().expect("eight bytes"));
    let digits = (word << (64 - count * 8)) & 0x0F0F_0F0F_0F0F_0F0F;
    let pairs = (digits.wrapping_mul(2561) >> 8) & 0x00FF_00FF_00FF_00FF;
    let fours = (pairs.wrapping_mul(6_553_601) >> 16) & 0x0000_FFFF_0000_FFFF;
    (fours.wrapping_mul(42_949_672_960_001) >> 32) as u32
}

#[inline(always)]
fn three_digits(bytes: &[u8; 16]) -> u32 {
    let digit = |at: usize| u32::from(bytes[at] - b'0');
    digit(0) * 100 + digit(1) * 10 + digit(2)
}

/// Status and duration of any other ` status ms - length` end.
#[cold]
fn read_tail(buf: &[u8], path_end: usize, end: usize) -> Option<(u16, f32)> {
    let after_path = skip_space_ansi(buf, path_end, end);
    let (status, after_status) = parse_status(buf, after_path, end)?;
    let (duration, after_duration) = parse_duration_and_separator(buf, after_status, end)?;
    let after_length = skip_response_length(buf, after_duration, end)?;
    only_space_ansi_left(buf, after_length, end).then_some((status, duration))
}

/// Three status digits followed by a delimiter or the end of line.
fn parse_status(buf: &[u8], index: usize, end: usize) -> Option<(u16, usize)> {
    if index + 3 > end {
        return None;
    }
    let hundreds = buf[index];
    let tens = buf[index + 1];
    let ones = buf[index + 2];
    if !is_digit(hundreds) || !is_digit(tens) || !is_digit(ones) {
        return None;
    }
    let after_status = index + 3;
    if after_status < end {
        let next = buf[after_status];
        if next != b' ' && next != b'\t' && next != 0x1b {
            return None;
        }
    }
    let status =
        ((hundreds - b'0') as u16) * 100 + ((tens - b'0') as u16) * 10 + (ones - b'0') as u16;
    Some((status, after_status))
}

/// Duration plus the ` ms - ` separator that follows it.
fn parse_duration_and_separator(buf: &[u8], index: usize, end: usize) -> Option<(f32, usize)> {
    let (duration, after_duration) = parse_float(buf, index, end)?;
    // Fast path: " ms - " is standard PM2 HTTP log format.
    if after_duration + 6 <= end && &buf[after_duration..after_duration + 6] == b" ms - " {
        return Some((duration, after_duration + 6));
    }
    let index = skip_space_ansi(buf, after_duration, end);
    if index + 1 >= end || buf[index] != b'm' || buf[index + 1] != b's' {
        return None;
    }
    let index = skip_space_ansi(buf, index + 2, end);
    if index >= end || buf[index] != b'-' {
        return None;
    }
    Some((duration, skip_space_ansi(buf, index + 1, end)))
}

/// Trailing `-` or byte count after the duration.
fn skip_response_length(buf: &[u8], index: usize, end: usize) -> Option<usize> {
    if index >= end {
        return None;
    }
    if buf[index] == b'-' {
        return Some(index + 1);
    }
    let digits_start = index;
    let mut index = index;
    while index < end && is_digit(buf[index]) {
        index += 1;
    }
    if index == digits_start {
        return None;
    }
    Some(index)
}

#[inline]
pub(super) fn try_http_b(buf: &[u8], body: usize, end: usize) -> Option<LineKind> {
    let (duration_ms, after_duration) = parse_float(buf, body, end)?;
    let index = skip_space_ansi(buf, after_duration, end);
    if index + 1 >= end || buf[index] != b'm' || buf[index + 1] != b's' {
        return None;
    }
    let index = skip_space_ansi(buf, index + 2, end);
    let (method, after_method) = parse_method(buf, index, end)?;
    let (path_start, path_end) = read_token(buf, after_method, end)?;
    if !only_space_ansi_left(buf, path_end, end) {
        return None;
    }
    Some(LineKind::Http {
        method,
        path_start,
        path_end,
        status: 0,
        duration_ms,
        stamp: None,
    })
}
