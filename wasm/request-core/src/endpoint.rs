//! Path normalization.
//!
//! `CollapseIds` replaces each path segment that carries a value rather than a route
//! name with `:id`, wherever it sits, so `/api/download/123/file` and
//! `/api/download/456/file` are one endpoint. One scan of a segment's bytes decides;
//! it is a value when it is
//! - digits without letters: numbers, dates, versions, phone numbers (`123`,
//!   `2026-09`, `1.2.3`, `+971501234567`);
//! - a code or file name with four digits in a row (`P202697642`, `C-03-0726-29834`,
//!   `1788724896758-scan.pdf`);
//! - 8+ bytes of hex with a digit: hashes, ObjectIds, UUIDs;
//! - 8+ bytes where letters and digits alternate three times: random tokens, ULIDs;
//! - an e-mail address (`name@host`, also escaped as `%40`).
//!
//! Route names stay: `v2`, `oauth2`, `sha256`, `i18n`, `logo@2x.png`, `getLossById`.
//! A percent escape counts as one symbol, so the hex digits of `%5BclaimId%5D` (a
//! Next.js route folder) do not make it a value.
//!
//! The rules read only the segment itself, so every shard, worker and import of a log
//! maps a path to the same endpoint without knowing the other paths.

use simd_core::{any_mask, block_at, equal_mask, find_byte, within_mask};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum NormalizeMode {
    Exact = 0,
    StripQuery = 1,
    CollapseIds = 2,
}

impl NormalizeMode {
    /// The mode that the page's filters call `name` (`NormalizeMode` in `src/parser/types.ts`).
    pub fn from_name(name: &str) -> Self {
        match name {
            "stripQuery" => Self::StripQuery,
            "collapseIds" => Self::CollapseIds,
            _ => Self::Exact,
        }
    }

    pub fn from_u8(value: u8) -> Self {
        match value {
            1 => Self::StripQuery,
            2 => Self::CollapseIds,
            _ => Self::Exact,
        }
    }
}

/// Byte classes for the segment scan.
const OTHER: u8 = 0;
const DIGIT: u8 = 1;
/// `a-f` and `A-F`.
const HEX_LETTER: u8 = 2;
const LETTER: u8 = 3;
const SLASH: u8 = 4;
const AT: u8 = 5;
const PERCENT: u8 = 6;

static CLASS: [u8; 256] = {
    let mut table = [OTHER; 256];
    let mut byte = 0;
    while byte < 256 {
        table[byte] = match byte as u8 {
            b'0'..=b'9' => DIGIT,
            b'a'..=b'f' | b'A'..=b'F' => HEX_LETTER,
            b'g'..=b'z' | b'G'..=b'Z' => LETTER,
            b'/' => SLASH,
            b'@' => AT,
            b'%' => PERCENT,
            _ => OTHER,
        };
        byte += 1;
    }
    table
};

#[inline(always)]
fn class_at(path: &[u8], index: usize) -> u8 {
    path.get(index).map_or(SLASH, |&byte| CLASS[byte as usize])
}

#[inline(always)]
fn is_letter(class: u8) -> bool {
    class == HEX_LETTER || class == LETTER
}

#[inline(always)]
fn is_hex_digit(class: u8) -> bool {
    class == DIGIT || class == HEX_LETTER
}

/// Whether the segment that starts at `start` is a value, read byte by byte.
/// [`normalize_into`] calls it only for the segments its SIMD masks leave open.
fn scan_segment(path: &[u8], start: usize) -> bool {
    let mut digits = 0u32;
    let mut letters = 0u32;
    let mut hex_letters = 0u32;
    // Digits in a row, and how often letters and digits took turns.
    let mut run = 0u32;
    let mut switches = 0u32;
    let mut previous = OTHER;
    let mut index = start;
    while index < path.len() {
        let class = CLASS[path[index] as usize];
        match class {
            DIGIT => {
                run += 1;
                if run == 4 {
                    return true;
                }
                digits += 1;
                switches += u32::from(previous == LETTER);
                previous = DIGIT;
            }
            HEX_LETTER | LETTER => {
                letters += 1;
                hex_letters += u32::from(class == HEX_LETTER);
                switches += u32::from(previous == DIGIT);
                run = 0;
                previous = LETTER;
            }
            SLASH => break,
            _ => {
                let symbol = index;
                let mut at = class == AT;
                if class == PERCENT
                    && is_hex_digit(class_at(path, index + 1))
                    && is_hex_digit(class_at(path, index + 2))
                {
                    at = path[index + 1] == b'4' && path[index + 2] == b'0';
                    index += 2;
                }
                // `name@host` is an address; `@scope` and `logo@2x` are not.
                if at && symbol > start && is_letter(class_at(path, index + 1)) {
                    return true;
                }
                run = 0;
                previous = OTHER;
            }
        }
        index += 1;
    }
    let long = index - start >= 8;
    digits > 0 && (letters == 0 || long && (hex_letters == letters || digits >= 2 && switches >= 3))
}

/// What the blocks of the current segment showed so far.
#[derive(Default)]
struct Tally {
    digits: bool,
    /// Four digits in a row.
    runs: bool,
    /// An `@` or `%`.
    special: bool,
}

impl Tally {
    #[inline(always)]
    fn add(&mut self, digits: u64, runs: u64, special: u64, range: u64) {
        self.digits |= digits & range != 0;
        self.runs |= runs & range != 0;
        self.special |= special & range != 0;
    }

    /// Without a digit only an address can be a value, and four digits in a row always
    /// are; [`scan_segment`] decides the rest.
    #[inline(always)]
    fn is_value(&self, path: &[u8], start: usize) -> bool {
        if self.special || self.digits && !self.runs {
            scan_segment(path, start)
        } else {
            self.runs
        }
    }
}

/// The bits below `count`.
#[inline(always)]
fn below(count: usize) -> u64 {
    if count >= 64 {
        u64::MAX
    } else {
        (1 << count) - 1
    }
}

/// Collapse-aware normalization into a reusable scratch buffer: one pass over
/// the path, no per-path allocation. Returns `path` itself when nothing
/// collapsed (the scratch contents are then meaningless).
///
/// The path is read 64 bytes at a time, and most segments are decided from the bits of
/// their range alone.
pub fn normalize_into<'a>(
    path: &'a [u8],
    mode: NormalizeMode,
    scratch: &'a mut Vec<u8>,
) -> &'a [u8] {
    if mode == NormalizeMode::Exact {
        return path;
    }
    let path = strip_query(path);
    if mode != NormalizeMode::CollapseIds {
        return path;
    }
    scratch.clear();
    // `path[..copied]` is in the scratch; it stays untouched until the first id.
    let mut copied = 0;
    let mut start = 0;
    let mut tally = Tally::default();
    // The previous block's digits, for runs that cross into this one.
    let mut last_digits = 0u64;
    let mut padded = [0; 64];
    let mut base = 0;
    loop {
        let block = block_at(path, base, &mut padded);
        let remaining = path.len() - base;
        let valid = below(remaining);
        let digits = within_mask(block, b'0', 9) & valid;
        let runs = digits
            & (digits << 1 | last_digits >> 63)
            & (digits << 2 | last_digits >> 62)
            & (digits << 3 | last_digits >> 61);
        let special = any_mask(block, [b'@', b'%']) & valid;
        last_digits = digits;
        let mut ends = equal_mask(block, b'/') & valid;
        if remaining < 64 {
            ends |= 1 << remaining;
        }
        // First bit of the current segment in this block.
        let mut from = 0;
        while ends != 0 {
            let bit = ends.trailing_zeros() as usize;
            tally.add(digits, runs, special, below(bit) & !below(from));
            let end = base + bit;
            if tally.is_value(path, start) {
                scratch.extend_from_slice(&path[copied..start]);
                scratch.extend_from_slice(b":id");
                copied = end;
            }
            tally = Tally::default();
            start = end + 1;
            from = bit + 1;
            ends &= ends - 1;
        }
        if remaining < 64 {
            break;
        }
        tally.add(digits, runs, special, !below(from));
        base += 64;
    }
    if copied == 0 {
        return path;
    }
    scratch.extend_from_slice(&path[copied..]);
    scratch
}

/// Drop the query string (`?…`) when the mode keeps the path at all.
fn strip_query(path: &[u8]) -> &[u8] {
    match find_byte(path, b'?') {
        Some(query_start) => &path[..query_start],
        None => path,
    }
}
