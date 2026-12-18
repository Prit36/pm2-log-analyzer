//! Retained compact Nginx access-log columns shared by Wasm and native ingestion.

mod aggregate;
#[cfg(target_arch = "wasm32")]
mod bindings;
mod parse;
mod time;
mod wire;

pub use aggregate::{Filters, Partial, Report, merge_partials};
pub use parse::is_access_line;

use hashbrown::HashMap;
use simd_core::{index_bytes, same_bytes};
use std::borrow::Cow;

/// Raw-byte values in one arena. Values are canonicalized to UTF-8 text only when
/// they leave the engine, so two raw spellings with the same text merge in `Partial`.
#[derive(Default)]
struct Intern {
    bytes: Vec<u8>,
    ends: Vec<usize>,
    /// Hash table with a fingerprint and an id in each slot: `fingerprint << 32 | id + 1`,
    /// or 0 while free. Neighbours share a cache line, so a probe costs one miss, and only
    /// a likely match reads the arena.
    slots: Vec<u64>,
    last: Option<u32>,
}

impl Intern {
    fn len(&self) -> usize {
        self.ends.len()
    }

    fn get(&self, id: u32) -> &[u8] {
        value(&self.bytes, &self.ends, id)
    }

    fn text(&self, id: u32) -> Cow<'_, str> {
        canonical_text(self.get(id))
    }

    /// Returns the value id and whether it was newly inserted.
    fn intern(&mut self, key: &[u8]) -> (u32, bool) {
        // Neighbouring lines often repeat a client, referrer or user agent.
        if let Some(last) = self.last
            && same_bytes(self.get(last), key)
        {
            return (last, false);
        }
        // At most three quarters full.
        if self.slots.len() * 3 <= self.ends.len() * 4 {
            self.grow();
        }
        let print = fingerprint(key);
        let mask = self.slots.len() - 1;
        let mut at = print as usize & mask;
        while self.slots[at] != 0 {
            let id = self.slots[at] as u32 - 1;
            if (self.slots[at] >> 32) as u32 == print && same_bytes(self.get(id), key) {
                self.last = Some(id);
                return (id, false);
            }
            at = (at + 1) & mask;
        }
        let id = self.ends.len() as u32;
        self.bytes.extend_from_slice(key);
        self.ends.push(self.bytes.len());
        self.slots[at] = u64::from(print) << 32 | u64::from(id + 1);
        self.last = Some(id);
        (id, true)
    }

    #[cold]
    fn grow(&mut self) {
        let mut slots = vec![0; (self.slots.len() * 2).max(64)];
        let mask = slots.len() - 1;
        for &slot in self.slots.iter().filter(|&&slot| slot != 0) {
            let mut at = (slot >> 32) as usize & mask;
            while slots[at] != 0 {
                at = (at + 1) & mask;
            }
            slots[at] = slot;
        }
        self.slots = slots;
    }
}

/// Four lanes of xor and multiply take 32 bytes at a time, and the last read overlaps the one
/// before instead of handling a remainder. Wasm has no 64x64->128-bit multiply, which the
/// folded-multiply hashes (rapidhash, foldhash) need.
fn hash_bytes(bytes: &[u8]) -> u64 {
    const K: u64 = 0x9E37_79B9_7F4A_7C15;
    fn words<const N: usize>(bytes: &[u8; N]) -> impl Iterator<Item = u64> {
        bytes
            .as_chunks()
            .0
            .iter()
            .map(|&word| u64::from_le_bytes(word))
    }
    let mut lanes = [bytes.len() as u64, K, !K, K.rotate_left(32)];
    let mut mix = |lane: usize, word: u64| {
        lanes[lane] = (lanes[lane] ^ word).wrapping_mul(K).rotate_left(31);
    };
    if let Some(end) = bytes.last_chunk::<32>() {
        for part in bytes.as_chunks::<32>().0 {
            words(part)
                .enumerate()
                .for_each(|(lane, word)| mix(lane, word));
        }
        words(end)
            .enumerate()
            .for_each(|(lane, word)| mix(lane, word));
    } else if let (Some(start), Some(end)) = (bytes.first_chunk::<16>(), bytes.last_chunk::<16>()) {
        let all = words(start).chain(words(end));
        all.enumerate().for_each(|(lane, word)| mix(lane, word));
    } else if let (Some(&start), Some(&end)) = (bytes.first_chunk::<8>(), bytes.last_chunk::<8>()) {
        mix(0, u64::from_le_bytes(start));
        mix(1, u64::from_le_bytes(end));
    } else {
        let word = bytes
            .iter()
            .fold(0, |word, &byte| word << 8 | u64::from(byte));
        mix(0, word);
    }
    let [a, b, c, d] = lanes;
    let hash = (a ^ b.rotate_left(17)).wrapping_mul(K) ^ (c ^ d.rotate_left(17)).rotate_left(29);
    let hash = (hash ^ hash >> 32).wrapping_mul(0xFF51_AFD7_ED55_8CCD);
    hash ^ hash >> 32
}

/// The 32 hash bits an intern slot keeps.
fn fingerprint(bytes: &[u8]) -> u32 {
    (hash_bytes(bytes) >> 32) as u32
}

fn value<'a>(bytes: &'a [u8], ends: &[usize], id: u32) -> &'a [u8] {
    let id = id as usize;
    let start = if id == 0 { 0 } else { ends[id - 1] };
    &bytes[start..ends[id]]
}

fn canonical_text(mut bytes: &[u8]) -> Cow<'_, str> {
    if let Ok(value) = std::str::from_utf8(bytes) {
        return Cow::Borrowed(value);
    }
    let mut value = String::with_capacity(bytes.len());
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    while !bytes.is_empty() {
        match std::str::from_utf8(bytes) {
            Ok(tail) => {
                value.push_str(tail);
                break;
            }
            Err(error) => {
                let valid = error.valid_up_to();
                // valid_up_to always marks a complete valid UTF-8 prefix.
                value.push_str(
                    std::str::from_utf8(&bytes[..valid]).expect("validated UTF-8 prefix"),
                );
                bytes = &bytes[valid..];
                let invalid = error.error_len().unwrap_or(bytes.len());
                for &byte in &bytes[..invalid] {
                    value.push_str("\\x");
                    value.push(char::from(HEX[(byte >> 4) as usize]));
                    value.push(char::from(HEX[(byte & 15) as usize]));
                }
                bytes = &bytes[invalid..];
            }
        }
    }
    Cow::Owned(value)
}

/// One request. `endpoint` is the interned `METHOD path` request target, `visitor`
/// the interned (client, referrer, user agent) triple. Body sizes that do not fit `u32`
/// are kept in `Engine::large_bytes`.
#[derive(Clone, Copy)]
struct Row {
    endpoint: u32,
    visitor: u32,
    bytes: u32,
    status: u16,
    /// Seconds into the slot, plus `TIMED` when the row has an entry in `timings`.
    moment: u16,
}

const TIMED: u16 = 1 << 15;

impl Row {
    fn timed(&self) -> bool {
        self.moment & TIMED != 0
    }

    fn second(&self) -> u16 {
        self.moment & !TIMED
    }
}

const LARGE_BYTES: u32 = u32::MAX;

/// An id that points at nothing.
const NONE: u32 = u32::MAX;

/// Most access logs carry no `rt`/`urt`, so timings are a sparse side column read
/// in row order alongside `rows`.
#[derive(Clone, Copy)]
struct Timing {
    request_ms: f32,
    upstream_ms: f32,
    request_key: i16,
    upstream_key: i16,
}

/// Fixed-capacity row chunks never reallocate, so retained memory tracks the row
/// count instead of a doubling `Vec` (Wasm linear memory never shrinks).
const CHUNK_ROWS: usize = 1 << 16;

struct Chunk {
    rows: Vec<Row>,
    timings: Vec<Timing>,
    /// Where each run of rows in one five-minute slot starts, with the slot's time id.
    runs: Vec<(u32, u32)>,
}

/// Endpoint groups for one normalization mode, filled incrementally as endpoints arrive.
#[derive(Default)]
struct Normalized {
    groups: Intern,
    ids: Vec<u32>,
    key: Vec<u8>,
    scratch: Vec<u8>,
}

/// The latest timestamp read; neighbouring lines share theirs.
#[derive(Clone, Copy)]
struct Stamp {
    text: [u8; 26],
    time: u32,
    second: u16,
}

/// Bytes indexed before their lines are read, few enough for the index to stay in cache.
const INDEX_BYTES: usize = 16 * 1024;

#[derive(Default)]
pub struct Engine {
    chunks: Vec<Chunk>,
    row_count: usize,
    large_bytes: HashMap<usize, u64>,
    endpoints: Intern,
    clients: Intern,
    referrers: Intern,
    agents: Intern,
    /// The referrer and agent of a line as one value: they repeat together, so one probe
    /// finds both.
    tails: Intern,
    /// (referrer, agent) ids per tail.
    tail_fields: Vec<[u32; 2]>,
    visitors: HashMap<[u32; 2], u32>,
    /// (client, referrer, agent) ids per visitor.
    visitor_fields: Vec<[u32; 3]>,
    /// Tail id per visitor.
    visitor_tails: Vec<u32>,
    /// The two latest visitors per client: nine lines in ten repeat one of them.
    latest: Vec<[u32; 2]>,
    methods: Intern,
    /// Slot key per time id.
    times: Vec<u32>,
    time_ids: HashMap<u32, u32>,
    last_stamp: Option<Stamp>,
    normalized: [Option<Normalized>; 2],
    ingest: Vec<u8>,
    carry: Vec<u8>,
    marks: Vec<usize>,
    diagnostics: aggregate::Diagnostics,
}

impl Engine {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn clear(&mut self) {
        *self = Self::new();
    }

    pub fn hit_count(&self) -> usize {
        self.row_count
    }

    pub fn ingest_ptr(&mut self, len: u32) -> u32 {
        self.ingest.resize(len as usize, 0);
        self.ingest.as_mut_ptr() as u32
    }

    pub fn feed(&mut self, len: u32) {
        // Moving the window temporarily allows parsing to mutate the retained columns
        // without aliasing a slice of self. The allocation stays owned and reusable.
        let window = std::mem::take(&mut self.ingest);
        self.feed_slice(&window[..len as usize]);
        self.ingest = window;
    }

    pub fn feed_slice(&mut self, bytes: &[u8]) {
        let mut start = 0;
        if !self.carry.is_empty() {
            if let Some(end) = memchr::memchr(b'\n', bytes) {
                let mut line = std::mem::take(&mut self.carry);
                line.extend_from_slice(&bytes[..end]);
                self.accept_line(&line);
                line.clear();
                self.carry = line;
                start = end + 1;
            } else {
                self.carry.extend_from_slice(bytes);
                return;
            }
        }
        start = self.accept_lines(bytes, start);
        self.carry.extend_from_slice(&bytes[start..]);
        // Group this window's new endpoints for the dashboard's default mode in one
        // batch, so the first aggregate after a parse only walks rows.
        self.normalize_pending(pm2_core::NormalizeMode::CollapseIds);
    }

    /// Reads the complete lines from `start` on; returns where the last partial one starts.
    ///
    /// One pass finds every quote, backslash and newline. The usual line has six quotes
    /// before its newline, whose positions lead straight to its fields.
    fn accept_lines(&mut self, bytes: &[u8], mut start: usize) -> usize {
        let mut marks = std::mem::take(&mut self.marks);
        for from in (start..bytes.len()).step_by(INDEX_BYTES) {
            let until = bytes.len().min(from + INDEX_BYTES);
            index_bytes(bytes, from..until, [b'\n', b'"', b'\\'], &mut marks);
            let mut read = 0;
            loop {
                let rest = &marks[read..];
                let newline = match self.accept_usual(bytes, start, rest) {
                    Some(newline) => newline,
                    None => {
                        let Some(newline) = rest.iter().position(|&mark| bytes[mark] == b'\n')
                        else {
                            break;
                        };
                        self.accept_line(&bytes[start..rest[newline]]);
                        newline
                    }
                };
                start = rest[newline] + 1;
                read += newline + 1;
            }
            marks.drain(..read);
        }
        marks.clear();
        self.marks = marks;
        start
    }

    /// The samples of unread lines, which the caller may keep in log order.
    pub fn unread_samples(&mut self) -> &mut Vec<String> {
        &mut self.diagnostics.unmatched_sample
    }

    pub fn end_source(&mut self) {
        if !self.carry.is_empty() {
            let line = std::mem::take(&mut self.carry);
            self.accept_line(&line);
        }
    }

    /// `tail` stands for `referrer` and `agent`, which are only read when it is new.
    fn visitor_id(&mut self, client: &[u8], tail: &[u8], referrer: &[u8], agent: &[u8]) -> u32 {
        let (client, new) = self.clients.intern(client);
        if new {
            self.latest.push([NONE; 2]);
        }
        let latest = self.latest[client as usize];
        for visitor in latest {
            if visitor != NONE
                && same_bytes(self.tails.get(self.visitor_tails[visitor as usize]), tail)
            {
                self.latest[client as usize] = [visitor, latest[usize::from(visitor == latest[0])]];
                return visitor;
            }
        }
        let (tail, new) = self.tails.intern(tail);
        if new {
            self.tail_fields.push([
                self.referrers.intern(referrer).0,
                self.agents.intern(agent).0,
            ]);
        }
        let next = self.visitor_fields.len() as u32;
        let id = *self.visitors.entry([client, tail]).or_insert(next);
        if id == next {
            let [referrer, agent] = self.tail_fields[tail as usize];
            self.visitor_fields.push([client, referrer, agent]);
            self.visitor_tails.push(tail);
        }
        self.latest[client as usize] = [id, latest[0]];
        id
    }

    fn time_id(&mut self, key: u32) -> u32 {
        let next = self.times.len() as u32;
        let id = *self.time_ids.entry(key).or_insert(next);
        if id == next {
            self.times.push(key);
        }
        id
    }

    fn push_row(&mut self, mut row: Row, time: u32, bytes: u64, timing: Option<Timing>) {
        if self
            .chunks
            .last()
            .is_none_or(|chunk| chunk.rows.len() == CHUNK_ROWS)
        {
            self.chunks.push(Chunk {
                rows: Vec::with_capacity(CHUNK_ROWS),
                timings: Vec::new(),
                runs: Vec::new(),
            });
        }
        if bytes >= u64::from(LARGE_BYTES) {
            self.large_bytes.insert(self.row_count, bytes);
            row.bytes = LARGE_BYTES;
        } else {
            row.bytes = bytes as u32;
        }
        // SAFETY of unwrap: a chunk was pushed above when none had room.
        let chunk = self.chunks.last_mut().expect("row chunk");
        if let Some(timing) = timing {
            row.moment |= TIMED;
            chunk.timings.push(timing);
        }
        if chunk.runs.last().is_none_or(|&(_, last)| last != time) {
            chunk.runs.push((chunk.rows.len() as u32, time));
        }
        chunk.rows.push(row);
        self.row_count += 1;
    }
}
