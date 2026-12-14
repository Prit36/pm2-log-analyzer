//! Parallel decoding of one raw deflate stream (the rapidgzip technique).
//!
//! The compressed bytes are cut into chunks. Each worker finds the first dynamic
//! Huffman block that starts in its chunk and decodes from there to the next
//! chunk's start. The 32 KiB window before a chunk is unknown while it decodes, so
//! back-references into it are written as 16-bit markers (`256 + window index`)
//! until the last 32 KiB of output holds no markers; from then on the chunk decodes
//! into plain bytes. Once every chunk is done the windows are known in order, the
//! markers are replaced, and the chunks are copied into one buffer in parallel.
//!
//! The result is only trusted when the chunk boundaries line up, the stream ends,
//! the size matches and the CRC-32 matches the caller's; otherwise callers fall
//! back to a sequential decoder.

use std::sync::atomic::AtomicBool;
use std::sync::atomic::Ordering::Relaxed;

use inflate_core::{Decoder, Start, WINDOW, decode, speculate};

/// Compressed bytes per chunk. Small chunks keep each worker's output in cache;
/// 64-256 KiB measured alike, larger chunks were slower.
const CHUNK_BYTES: usize = 128 * 1024;
/// Below this much compressed input libdeflate alone finishes in a few ms.
const MIN_INPUT: usize = 4 * 1024 * 1024;

/// What the chunk before the next one left behind.
struct Baton {
    /// Chunks published so far, in order.
    done: usize,
    /// Bit where the last published chunk ended.
    end: usize,
    last: bool,
    window: Box<[u8; WINDOW]>,
    offset: usize,
    failed: bool,
}

struct OutPtr(*mut u8);
// SAFETY: workers write disjoint ranges, each checked against the buffer's length.
unsafe impl Sync for OutPtr {}
impl OutPtr {
    fn at(&self, offset: usize) -> *mut u8 {
        // SAFETY: callers keep offset within the buffer.
        unsafe { self.0.add(offset) }
    }
}

/// Inflate the raw deflate stream `data` whose output is `expected` bytes long,
/// splitting it into `chunk_bytes` pieces of compressed input. Returns the
/// output and its CRC-32, or `None` when the stream does not decode to exactly
/// `expected` bytes ending at the end of `data` (callers then decode it sequentially). Callers must still
/// compare the CRC with the container's before trusting the output.
fn inflate(data: &[u8], expected: usize, chunk_bytes: usize) -> Option<(Vec<u8>, u32)> {
    let count = data.len().div_ceil(chunk_bytes);
    // Barely compressed data is mostly stored blocks, which there is nothing to
    // search for; very high ratios mean long runs that land in one chunk.
    if count < 2 || expected < data.len() * 2 || expected > data.len() * 32 {
        return None;
    }
    let ratio = expected as f64 / data.len() as f64;
    // Expected output per chunk with headroom; buffers are reused across chunks.
    let hint = (chunk_bytes as f64 * ratio * 1.15) as usize;
    let limit = expected + WINDOW;
    let spec_limit = hint.saturating_mul(8).max(1 << 20).min(limit);
    let mut out = vec![0u8; expected];
    let out_ptr = OutPtr(out.as_mut_ptr());
    let next = std::sync::atomic::AtomicUsize::new(0);
    let baton = std::sync::Mutex::new(Baton {
        done: 0,
        end: 0,
        last: false,
        window: Box::new([0; WINDOW]),
        offset: 0,
        failed: false,
    });
    let turn = std::sync::Condvar::new();
    let crcs = std::sync::Mutex::new(vec![None::<crc32fast::Hasher>; count]);
    let bits = data.len() * 8;
    let workers = rayon::current_num_threads().min(count);

    let abort = AtomicBool::new(false);
    let fail = || {
        abort.store(true, Relaxed);
        baton.lock().unwrap().failed = true;
        turn.notify_all();
    };
    let worker = || {
        let mut dec = Decoder::new();
        let mut wide: Vec<u16> = Vec::new();
        let mut narrow: Vec<u8> = Vec::new();
        let mut lut = vec![0u8; 256 + WINDOW];
        for (i, slot) in lut[..256].iter_mut().enumerate() {
            *slot = i as u8;
        }
        loop {
            let j = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            if j >= count {
                return;
            }
            let from = j * chunk_bytes * 8;
            let stop = if j + 1 == count {
                usize::MAX
            } else {
                ((j + 1) * chunk_bytes * 8).min(bits)
            };
            let ready = {
                let b = baton.lock().unwrap();
                if b.failed {
                    return;
                }
                b.done == j
            };
            let spec = if ready {
                None
            } else {
                speculate(
                    &mut dec,
                    data,
                    from,
                    stop.min(bits),
                    stop,
                    &mut wide,
                    &mut narrow,
                    hint,
                    spec_limit,
                    &abort,
                )
            };

            if !ready && spec.is_none() && j + 1 < count {
                // No dynamic block starts in this chunk (fixed or stored blocks, or
                // very large blocks): the sequential decoder is the better choice.
                return fail();
            }
            let (prev_end, prev_last, window, offset) = {
                let mut b = baton.lock().unwrap();
                while b.done < j && !b.failed {
                    b = turn.wait(b).unwrap();
                }
                if b.failed {
                    return;
                }
                (b.end, b.last, b.window.clone(), b.offset)
            };
            if prev_last {
                // The stream already ended; nothing in this chunk belongs to it.
                let mut b = baton.lock().unwrap();
                b.done = j + 1;
                drop(b);
                turn.notify_all();
                continue;
            }
            let decoded = match spec {
                Some((start, decoded)) if start == prev_end => decoded,
                _ => {
                    let mode = if j == 0 {
                        Start::First
                    } else {
                        Start::Known(&window)
                    };
                    match decode(
                        &mut dec,
                        data,
                        prev_end,
                        stop,
                        mode,
                        &mut wide,
                        &mut narrow,
                        hint,
                        limit,
                        &abort,
                    ) {
                        Ok(decoded) => decoded,
                        Err(_) => return fail(),
                    }
                }
            };
            let wide_body = wide.get(WINDOW..).unwrap_or(&[]);
            let narrow_body = &narrow[decoded.narrow_from..];
            let len = wide_body.len() + narrow_body.len();
            if offset + len > expected {
                return fail();
            }

            // The window after this chunk: the last 32 KiB of (window ++ output).
            lut[256..].copy_from_slice(&window[..]);
            let mut after = Box::new([0u8; WINDOW]);
            if narrow.len() >= WINDOW {
                after.copy_from_slice(&narrow[narrow.len() - WINDOW..]);
            } else if !wide.is_empty() {
                for (slot, &v) in after.iter_mut().zip(&wide[wide.len() - WINDOW..]) {
                    *slot = lut[usize::from(v)];
                }
            } else {
                // First chunk shorter than a window: it follows the zero window.
                after.copy_within(narrow.len().., 0);
                after[WINDOW - narrow.len()..].copy_from_slice(&narrow);
            }
            {
                let mut b = baton.lock().unwrap();
                b.done = j + 1;
                b.end = decoded.end;
                b.last = decoded.last;
                b.window = after;
                b.offset = offset + len;
            }
            turn.notify_all();

            // SAFETY: offset + len <= expected, and each chunk owns its own range.
            let piece = unsafe { std::slice::from_raw_parts_mut(out_ptr.at(offset), len) };
            let (head, tail) = piece.split_at_mut(wide_body.len());
            let (outs, out_rest) = head.as_chunks_mut::<16>();
            let (ins, in_rest) = wide_body.as_chunks::<16>();
            for (o, i) in outs.iter_mut().zip(ins) {
                if i.iter().fold(0u16, |a, &v| a | v) < 256 {
                    for (slot, &v) in o.iter_mut().zip(i) {
                        *slot = v as u8;
                    }
                } else {
                    for (slot, &v) in o.iter_mut().zip(i) {
                        *slot = lut[usize::from(v)];
                    }
                }
            }
            for (slot, &v) in out_rest.iter_mut().zip(in_rest) {
                *slot = lut[usize::from(v)];
            }
            tail.copy_from_slice(narrow_body);
            let mut hasher = crc32fast::Hasher::new();
            hasher.update(piece);
            crcs.lock().unwrap()[j] = Some(hasher);
        }
    };
    rayon::scope(|s| {
        for _ in 0..workers {
            s.spawn(|_| worker());
        }
    });

    let b = baton.into_inner().unwrap();
    if b.failed || !b.last || b.offset != expected || b.end.div_ceil(8) != data.len() {
        return None;
    }
    let mut crc = crc32fast::Hasher::new();
    for part in crcs.into_inner().unwrap().iter().flatten() {
        crc.combine(part);
    }
    Some((out, crc.finalize()))
}

/// Inflate a large raw deflate stream on all rayon threads. Returns the output
/// only if it is exactly `expected` bytes and matches `crc`; callers decode
/// sequentially otherwise.
pub fn inflate_verified(data: &[u8], expected: usize, crc: u32) -> Option<Vec<u8>> {
    if data.len() < MIN_INPUT || rayon::current_num_threads() < 4 {
        return None;
    }
    let (out, actual) = inflate(data, expected, CHUNK_BYTES)?;
    (actual == crc).then_some(out)
}
