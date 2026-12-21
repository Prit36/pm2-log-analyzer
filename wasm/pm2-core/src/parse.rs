//! Byte-level PM2 log line parser.

mod cron;
mod http;
mod noise;
mod scan;

use cron::try_cron;
use http::{try_http_a, try_http_b};
use noise::{is_frame_noise, is_word_noise};
use scan::{has_non_space, skip_space_ansi, skip_timestamp};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Method {
    Get = 0,
    Post = 1,
    Put = 2,
    Patch = 3,
    Delete = 4,
    Head = 5,
}

#[derive(Clone, Debug)]
pub enum LineKind {
    Empty,
    Http {
        method: Method,
        path_start: usize,
        path_end: usize,
        status: u16,
        duration_ms: f32,
        /// Where the line's `YYYY-MM-DD[T ]HH:MM:SS:` starts.
        stamp: Option<usize>,
    },
    Cron {
        event: u8, // 0=start 1=done 2=fail
        name: Vec<u8>,
        ts: Option<Vec<u8>>,
        duration_ms: Option<f32>,
    },
    Unmatched,
}

/// What a line can be, going by the first byte after its timestamp.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Start {
    /// Nothing the parser knows.
    Other,
    Method,
    /// A duration-first request.
    Number,
    /// `[cron]` or socket noise.
    Open,
    /// Socket noise that starts with a bracket or a word.
    Frame,
    Word,
    /// A control byte, which may be all the line holds.
    Control,
}

static STARTS: [Start; 256] = {
    let mut table = [Start::Other; 256];
    let mut byte = 0;
    while byte < 256 {
        table[byte] = match byte as u8 {
            b'G' | b'P' | b'H' | b'D' => Start::Method,
            b'0'..=b'9' | b'.' => Start::Number,
            b'[' => Start::Open,
            b'{' | b'}' | b']' => Start::Frame,
            b'N' | b'd' | b'j' | b'l' | b'T' | b'm' | b'a' | b'i' => Start::Word,
            0..=32 => Start::Control,
            _ => Start::Other,
        };
        byte += 1;
    }
    table
};

/// Parse one line from raw bytes [start, end).
///
/// Most lines of a PM2 log are not requests but dumped objects, preflights and socket
/// noise, so the first byte of the body decides the one shape worth trying.
#[inline(always)]
pub fn parse_line_bytes(buf: &[u8], start: usize, mut end: usize) -> LineKind {
    if end > start && buf[end - 1] == b'\r' {
        end -= 1;
    }
    let gate = skip_space_ansi(buf, start, end);
    if gate >= end {
        return LineKind::Empty;
    }
    let after_stamp = skip_timestamp(buf, gate, end);
    let stamp = after_stamp.map(|_| gate);
    let body = after_stamp.unwrap_or(gate);
    if body >= end {
        return LineKind::Unmatched;
    }
    let noise = match STARTS[buf[body] as usize] {
        Start::Method => {
            return try_http_a(buf, body, end, stamp).unwrap_or(LineKind::Unmatched);
        }
        Start::Number if stamp.is_none() => {
            return try_http_b(buf, body, end).unwrap_or(LineKind::Unmatched);
        }
        Start::Open => match try_cron(buf, body, end, stamp) {
            Some(cron) => return cron,
            None => is_frame_noise(&buf[body..end]),
        },
        Start::Frame => is_frame_noise(&buf[body..end]),
        Start::Word => is_word_noise(&buf[body..end]),
        // Without any visible byte the line is as good as empty.
        Start::Control => stamp.is_none() && !has_non_space(buf, start, end),
        Start::Number | Start::Other => false,
    };
    // Socket.IO / socket tracking lines are pure noise — skip like empty lines.
    if noise {
        LineKind::Empty
    } else {
        LineKind::Unmatched
    }
}
