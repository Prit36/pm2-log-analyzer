//! Parallel decoding of one raw deflate stream (the rapidgzip technique).
//!
//! The compressed bytes are cut into chunks. Each worker finds the first dynamic
//! Huffman block that starts in its chunk and decodes from there to the next
//! chunk's start. The 32 KiB window before a chunk is unknown while it decodes, so
//! back-references into it are written as 16-bit markers (`256 + window index`)
//! until the last 32 KiB of output holds no markers; from then on the chunk decodes
//! into plain bytes. The windows follow from each other in order, and once a chunk's
//! window is known its markers are replaced and its bytes go to the [`Output`], in
//! parallel again and in any order.
//!
//! The result is only trusted when the chunk boundaries line up, the stream ends,
//! the size matches and the CRC-32 matches the caller's; otherwise callers fall
//! back to a sequential decoder.

use std::borrow::Cow;
use std::collections::BTreeMap;
use std::sync::atomic::AtomicBool;
use std::sync::atomic::Ordering::Relaxed;
use std::sync::{Arc, Condvar, Mutex};

use inflate_core::{decode, speculate, Decoded, Decoder, Start, Symbols, WINDOW};
use simd_core::{crc32, crc32_combine, rfind_byte};

/// Compressed bytes per chunk: small enough for a chunk's output to stay in its core's cache.
const CHUNK_BYTES: usize = 40 * 1024;
/// Less compressed input than this takes one thread a few ms.
const MIN_INPUT: usize = 4 * 1024 * 1024;
/// A longer unfinished line is left to the sequential decoder.
const MAX_LINE: usize = 64 * 1024 * 1024;

/// One decoded chunk of the stream.
pub struct Chunk<'a> {
    pub index: usize,
    /// Where its bytes start in the whole output.
    pub offset: usize,
    pub len: usize,
    /// Whether the stream ends with it.
    pub last: bool,
    /// The start of the line the chunk before it left unfinished (with [`Output::LINES`]);
    /// empty when that line goes on in the next chunk too.
    pub unfinished: &'a [u8],
}

/// Where the decoded chunks of one stream go.
pub trait Output: Sync {
    /// What each thread keeps between its chunks.
    type Worker: Send;
    /// Whether chunks need [`Chunk::unfinished`].
    const LINES: bool;
    fn worker(&self) -> Self::Worker;
    /// Take one chunk, whose `len` bytes `fill` writes. Every chunk comes once, in any
    /// order; those without a block of their own are empty.
    fn take(&self, worker: &mut Self::Worker, chunk: Chunk, fill: &mut dyn FnMut(&mut [u8]));
}

/// What decoding a chunk writes to: 16-bit symbols with markers, then plain bytes.
#[derive(Default)]
struct Buffers {
    wide: Vec<u16>,
    narrow: Vec<u8>,
}

/// A chunk that is not linked yet.
struct Speculated {
    /// Whether it was decoded before the one in front of it was linked.
    guessed: bool,
    /// The bit it starts at and its end; `None` when no block start was found.
    decoded: Option<(usize, Decoded)>,
    buffers: Buffers,
}

/// A chunk whose window is known.
struct Ready {
    index: usize,
    offset: usize,
    len: usize,
    last: bool,
    narrow_from: usize,
    buffers: Buffers,
    window: Arc<[u8; WINDOW]>,
    long_line: LongLine,
    /// Whether it is the middle of a long line.
    inside_line: bool,
}

/// The pieces of an unfinished line that began before the window; empty for other lines.
type LongLine = Vec<Arc<Vec<u8>>>;

/// What the chunks linked so far leave to the next one.
#[derive(Clone)]
struct Link {
    /// Bit where the next block starts.
    end: usize,
    last: bool,
    offset: usize,
    window: Arc<[u8; WINDOW]>,
    long_line: LongLine,
}

struct State {
    /// Chunks handed out for decoding.
    claimed: usize,
    /// Chunks linked to the one before, in order.
    linked: usize,
    /// Chunks their output has taken.
    taken: usize,
    /// How many chunks only one thread could decode, for want of a block start.
    serial: usize,
    speculated: BTreeMap<usize, Speculated>,
    ready: BTreeMap<usize, Ready>,
    /// `None` while a worker extends it.
    link: Option<Link>,
    free: Vec<Buffers>,
    /// Workers that are busy, and ones that wait for the others.
    working: usize,
    sleeping: usize,
    /// The checksum and length of every chunk that was taken.
    crcs: BTreeMap<usize, (u32, u64)>,
    failed: bool,
}

struct Job<'a, O: Output> {
    data: &'a [u8],
    expected: usize,
    chunk_bytes: usize,
    count: usize,
    /// Output to expect from a chunk, with headroom.
    hint: usize,
    output: &'a O,
    state: Mutex<State>,
    changed: Condvar,
    abort: AtomicBool,
}

/// What follows the last newline of `bytes`; `None` when they hold none.
fn after_newline(bytes: &[u8]) -> Option<&[u8]> {
    rfind_byte(bytes, b'\n').map(|at| &bytes[at + 1..])
}

impl Ready {
    fn wide(&self) -> &[u16] {
        self.buffers.wide.get(WINDOW..).unwrap_or(&[])
    }

    /// Write the chunk's bytes; `symbols` must read from the chunk's window.
    fn resolve(&self, symbols: &Symbols, out: &mut [u8]) {
        let wide = self.wide();
        let (head, tail) = out.split_at_mut(wide.len());
        // SAFETY: `head` is as long as `wide`.
        unsafe { symbols.resolve(wide.as_ptr(), head.as_mut_ptr(), wide.len()) };
        tail.copy_from_slice(&self.buffers.narrow[self.narrow_from..]);
    }

    /// The start of the line the chunk before left unfinished.
    fn unfinished(&self) -> Cow<'_, [u8]> {
        if self.long_line.is_empty() {
            let known = &self.window[WINDOW - self.offset.min(WINDOW)..];
            return after_newline(known).unwrap_or(known).into();
        }
        let mut line = Vec::with_capacity(self.long_line.iter().map(|piece| piece.len()).sum());
        self.long_line
            .iter()
            .for_each(|piece| line.extend_from_slice(piece));
        line.into()
    }
}

impl<O: Output> Job<'_, O> {
    fn fail(&self) {
        self.abort.store(true, Relaxed);
        self.state.lock().unwrap().failed = true;
        self.changed.notify_all();
    }

    /// Bit at which the next chunk begins.
    fn stop(&self, index: usize) -> usize {
        if index + 1 == self.count {
            usize::MAX
        } else {
            (index + 1) * self.chunk_bytes * 8
        }
    }

    fn work(&self) -> Option<O::Worker> {
        if self.state.lock().unwrap().claimed == self.count {
            return None;
        }
        let mut own = self.output.worker();
        let mut decoder = Decoder::new();
        let mut symbols = Symbols::default();
        // Decoding ahead of a slow chunk takes memory, so only so far.
        let ahead = pool_core::threads() + 1;
        let mut latest = usize::MAX;
        let mut state = self.state.lock().unwrap();
        state.working += 1;
        loop {
            if state.failed {
                return None;
            }
            if state.working > 1 && pool_core::is_crowded() {
                state.working -= 1;
                drop(state);
                pool_core::make_room();
                state = self.state.lock().unwrap();
                state.working += 1;
            }
            // The chunk this worker decoded last is still in its cache.
            let ready = state
                .ready
                .remove(&latest)
                .or_else(|| state.ready.pop_first().map(|(_, ready)| ready));
            if let Some(ready) = ready {
                drop(state);
                let crc = self.finish(&mut own, &mut symbols, &ready);
                state = self.state.lock().unwrap();
                state.crcs.insert(ready.index, crc);
                state.free.push(ready.buffers);
                state.taken += 1;
                if state.taken == self.count {
                    self.changed.notify_all();
                } else if state.sleeping > 0 {
                    self.changed.notify_one();
                }
            } else if state.claimed < self.count && state.claimed - state.taken < ahead {
                let index = state.claimed;
                state.claimed += 1;
                let mut buffers = state.free.pop().unwrap_or_default();
                // With the chunk before it linked, the window is known and `extend` decodes it.
                let guessed = state.linked < index;
                let mut decoded = None;
                if guessed {
                    drop(state);
                    decoded = self.decode_ahead(index, &mut decoder, &mut buffers);
                    state = self.state.lock().unwrap();
                }
                state.speculated.insert(
                    index,
                    Speculated {
                        guessed,
                        decoded,
                        buffers,
                    },
                );
                latest = index;
                if let Some(mut link) = state.link.take() {
                    while let Some(next) = {
                        let linked = state.linked;
                        state.speculated.remove(&linked)
                    } {
                        let linked = state.linked;
                        if next.guessed
                            && next.decoded.is_none()
                            && link.end < self.stop(linked).min(self.data.len() * 8)
                            && !link.last
                        {
                            // Too many of these are faster in the sequential decoder.
                            state.serial += 1;
                            state.failed |= state.serial > 4 + linked / 8;
                        }
                        if state.failed {
                            break;
                        }
                        drop(state);
                        let Some((ready, after)) =
                            self.extend(linked, link, next, &mut decoder, &mut symbols)
                        else {
                            self.fail();
                            return None;
                        };
                        link = after;
                        state = self.state.lock().unwrap();
                        state.linked += 1;
                        state.ready.insert(linked, ready);
                        if state.sleeping > 0 {
                            self.changed.notify_one();
                        }
                    }
                    state.link = Some(link);
                }
                if state.failed {
                    drop(state);
                    self.fail();
                    return None;
                }
            } else if state.claimed == self.count && state.working > self.count - state.taken {
                // The other workers are enough for what is left.
                state.working -= 1;
                return Some(own);
            } else {
                state.sleeping += 1;
                state.working -= 1;
                state = self.changed.wait(state).unwrap();
                state.sleeping -= 1;
                state.working += 1;
            }
        }
    }

    /// Decode a chunk without knowing what comes before it.
    fn decode_ahead(
        &self,
        index: usize,
        decoder: &mut Decoder,
        buffers: &mut Buffers,
    ) -> Option<(usize, Decoded)> {
        let Buffers { wide, narrow } = buffers;
        let stop = self.stop(index);
        let from = index * self.chunk_bytes * 8;
        let limit = (self.hint * 8).max(1 << 20).min(self.expected + WINDOW);
        let to = stop.min(self.data.len() * 8);
        speculate(
            decoder,
            self.data,
            from,
            to,
            stop,
            wide,
            narrow,
            self.hint,
            limit,
            &self.abort,
        )
    }

    /// Link the chunk at `index` to the one before it.
    fn extend(
        &self,
        index: usize,
        link: Link,
        chunk: Speculated,
        decoder: &mut Decoder,
        symbols: &mut Symbols,
    ) -> Option<(Ready, Link)> {
        let Speculated {
            decoded,
            mut buffers,
            ..
        } = chunk;
        let stop = self.stop(index);
        let Link {
            end,
            last,
            offset,
            window,
            long_line,
        } = link;
        let decoded = match decoded {
            // The stream or a block from an earlier chunk reaches past this one.
            _ if last || end >= stop => {
                buffers.wide.clear();
                buffers.narrow.clear();
                Decoded {
                    end,
                    last,
                    narrow_from: 0,
                }
            }
            Some((start, decoded)) if start == end => decoded,
            // It began at something that only looked like a block.
            _ => {
                let start = if index == 0 {
                    Start::First
                } else {
                    Start::Known(&window)
                };
                let Buffers { wide, narrow } = &mut buffers;
                let limit = self.expected + WINDOW;
                decode(
                    decoder,
                    self.data,
                    end,
                    stop,
                    start,
                    wide,
                    narrow,
                    self.hint,
                    limit,
                    &self.abort,
                )
                .ok()?
            }
        };
        let len =
            buffers.wide.len().saturating_sub(WINDOW) + buffers.narrow.len() - decoded.narrow_from;
        let mut ready = Ready {
            index,
            offset,
            len,
            last: decoded.last && !last,
            narrow_from: decoded.narrow_from,
            buffers,
            window,
            long_line,
            inside_line: false,
        };
        if len == 0 {
            let after = Link {
                end: decoded.end,
                last: decoded.last,
                offset,
                window: ready.window.clone(),
                long_line: ready.long_line.clone(),
            };
            return Some((ready, after));
        }
        if offset + len > self.expected {
            return None;
        }

        // The window after this chunk: the last 32 KiB of (window ++ output).
        let Buffers { wide, narrow } = &ready.buffers;
        symbols.set_window(&ready.window);
        let mut after = [0u8; WINDOW];
        if narrow.len() >= WINDOW {
            after.copy_from_slice(&narrow[narrow.len() - WINDOW..]);
        } else if !wide.is_empty() {
            for (slot, &v) in after.iter_mut().zip(&wide[wide.len() - WINDOW..]) {
                *slot = symbols.byte(v);
            }
        } else {
            // A first chunk shorter than a window follows the zero window.
            after[WINDOW - narrow.len()..].copy_from_slice(narrow);
        }
        let mut long_line = LongLine::new();
        if O::LINES && offset + len > WINDOW && after_newline(&after).is_none() {
            let mut bytes = vec![0; len];
            ready.resolve(symbols, &mut bytes);
            if let Some(line) = after_newline(&bytes) {
                long_line.push(Arc::new(line.to_vec()));
            } else {
                long_line = ready.long_line.clone();
                if long_line.is_empty() {
                    long_line.push(Arc::new(ready.unfinished().into_owned()));
                }
                long_line.push(Arc::new(bytes));
                ready.inside_line = !ready.last;
            }
            if long_line.iter().map(|piece| piece.len()).sum::<usize>() > MAX_LINE {
                return None;
            }
        }
        let after = Link {
            end: decoded.end,
            last: decoded.last,
            offset: offset + len,
            window: Arc::new(after),
            long_line,
        };
        Some((ready, after))
    }

    /// Hand a chunk to the output and return its checksum.
    fn finish(&self, own: &mut O::Worker, symbols: &mut Symbols, ready: &Ready) -> (u32, u64) {
        let mut crc = 0;
        // The stream's last chunk ends the line even when it is empty.
        let ends_line = O::LINES && (ready.last || ready.len > 0 && !ready.inside_line);
        let unfinished = if ends_line {
            ready.unfinished()
        } else {
            Cow::default()
        };
        let chunk = Chunk {
            index: ready.index,
            offset: ready.offset,
            len: ready.len,
            last: ready.last,
            unfinished: &unfinished,
        };
        self.output.take(own, chunk, &mut |out| {
            symbols.set_window(&ready.window);
            ready.resolve(symbols, out);
            crc = crc32(out, 0);
        });
        (crc, ready.len as u64)
    }
}

/// Inflate the raw deflate stream `data` into `output`, in chunks of `chunk_bytes`
/// compressed bytes. Returns the output's workers and the CRC-32, or `None` when the
/// stream does not decode to exactly `expected` bytes ending at the end of `data`.
fn inflate<O: Output>(
    data: &[u8],
    expected: usize,
    chunk_bytes: usize,
    output: &O,
) -> Option<(Vec<O::Worker>, u32)> {
    let count = data.len().div_ceil(chunk_bytes);
    // Barely compressed data is mostly stored blocks, which there is nothing to
    // search for; very high ratios mean long runs that land in one chunk.
    if count < 2 || expected < data.len() * 2 || expected > data.len() * 32 {
        return None;
    }
    let ratio = expected as f64 / data.len() as f64;
    let job = Job {
        data,
        expected,
        chunk_bytes,
        count,
        hint: (chunk_bytes as f64 * ratio * 1.5) as usize,
        output,
        state: Mutex::new(State {
            claimed: 0,
            linked: 0,
            taken: 0,
            serial: 0,
            speculated: BTreeMap::new(),
            ready: BTreeMap::new(),
            link: Some(Link {
                end: 0,
                last: false,
                offset: 0,
                window: Arc::new([0; WINDOW]),
                long_line: LongLine::new(),
            }),
            free: Vec::new(),
            working: 0,
            sleeping: 0,
            crcs: BTreeMap::new(),
            failed: false,
        }),
        changed: Condvar::new(),
        abort: AtomicBool::new(false),
    };
    let workers = Mutex::new(Vec::new());
    pool_core::scope(|scope| {
        for _ in 0..pool_core::threads().min(count) {
            scope.spawn(|_| {
                let worker = job.work();
                workers.lock().unwrap().extend(worker);
            });
        }
    });

    let state = job.state.into_inner().unwrap();
    let link = state.link.filter(|_| !state.failed)?;
    if !link.last || link.offset != expected || link.end.div_ceil(8) != data.len() {
        return None;
    }
    let crc = state
        .crcs
        .into_values()
        .fold(0, |crc, (part, len)| crc32_combine(crc, part, len));
    Some((workers.into_inner().unwrap(), crc))
}

/// Whether a stream of `len` bytes is worth splitting over all threads.
pub fn is_large(len: usize) -> bool {
    len >= MIN_INPUT && pool_core::threads() >= 4
}

/// Chunks `data` is decoded in.
pub fn chunk_count(data: &[u8]) -> usize {
    data.len().div_ceil(CHUNK_BYTES)
}

/// Inflate a large raw deflate stream on all threads straight into `output`. The
/// workers are only returned if the stream is exactly `expected` bytes and matches `crc`;
/// callers drop what `output` holds and decode sequentially otherwise.
pub fn inflate_into<O: Output>(
    data: &[u8],
    expected: usize,
    crc: u32,
    output: &O,
) -> Option<Vec<O::Worker>> {
    if !is_large(data.len()) {
        return None;
    }
    let (workers, actual) = inflate(data, expected, CHUNK_BYTES, output)?;
    (actual == crc).then_some(workers)
}

/// The whole output in one buffer.
struct Whole {
    out: *mut u8,
    len: usize,
}

// SAFETY: chunks are written to disjoint ranges, each checked against the buffer's length.
unsafe impl Sync for Whole {}

impl Output for Whole {
    type Worker = ();
    const LINES: bool = false;

    fn worker(&self) {}

    fn take(&self, (): &mut (), chunk: Chunk, fill: &mut dyn FnMut(&mut [u8])) {
        assert!(chunk.offset + chunk.len <= self.len);
        // SAFETY: in bounds, and each chunk owns its own range.
        fill(unsafe { std::slice::from_raw_parts_mut(self.out.add(chunk.offset), chunk.len) });
    }
}

/// Inflate a large raw deflate stream on all threads. Returns the output
/// only if it is exactly `expected` bytes and matches `crc`; callers decode
/// sequentially otherwise.
pub fn inflate_verified(data: &[u8], expected: usize, crc: u32) -> Option<Vec<u8>> {
    if !is_large(data.len()) {
        return None;
    }
    let mut out = vec![0u8; expected];
    inflate_into(
        data,
        expected,
        crc,
        &Whole {
            out: out.as_mut_ptr(),
            len: expected,
        },
    )?;
    Some(out)
}
