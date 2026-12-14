//! One worker's share of a deflate stream that several browser workers decode together.

use inflate_core::{Decoded, Decoder, Start, WINDOW, decode, speculate};
use std::sync::atomic::AtomicBool;
use wasm_bindgen::prelude::*;

/// Decodes chunks from the middle of a raw deflate stream. Per chunk, JS writes the
/// compressed bytes to `input_ptr`, calls `speculate`, writes the 32 KiB before the chunk
/// to `window_ptr`, calls `decode` if the chunk did not start where the one before it
/// ended, hands `next_window` to the next chunk's worker, and copies the output that
/// `resolve` leaves at `head_ptr` and `tail_ptr`.
#[wasm_bindgen]
pub struct ChunkInflater {
    decoder: Decoder,
    input: Vec<u8>,
    wide: Vec<u16>,
    narrow: Vec<u8>,
    /// Bytes 0-255 as they are, then the window: what each 16-bit symbol stands for.
    symbols: Vec<u8>,
    window: Box<[u8; WINDOW]>,
    start: usize,
    decoded: Decoded,
}

impl Default for ChunkInflater {
    fn default() -> Self {
        Self::new()
    }
}

impl ChunkInflater {
    fn marked(&self) -> usize {
        self.wide.len().saturating_sub(WINDOW)
    }

    fn set(&mut self, result: Option<(usize, Decoded)>) -> bool {
        match result {
            Some((start, decoded)) => {
                self.start = start;
                self.decoded = decoded;
                true
            }
            None => false,
        }
    }
}

#[wasm_bindgen]
impl ChunkInflater {
    #[wasm_bindgen(constructor)]
    pub fn new() -> ChunkInflater {
        let mut symbols = vec![0; 256 + WINDOW];
        for (byte, slot) in symbols[..256].iter_mut().enumerate() {
            *slot = byte as u8;
        }
        ChunkInflater {
            decoder: Decoder::new(),
            input: Vec::new(),
            wide: Vec::new(),
            narrow: Vec::new(),
            symbols,
            window: Box::new([0; WINDOW]),
            start: 0,
            decoded: Decoded {
                end: 0,
                last: false,
                narrow_from: 0,
            },
        }
    }

    pub fn input_ptr(&mut self, len: usize) -> usize {
        self.input.resize(len, 0);
        self.input.as_mut_ptr() as usize
    }

    pub fn window_ptr(&mut self) -> usize {
        self.window.as_mut_ptr() as usize
    }

    /// Decode from the first plausible block start before bit `stop`, up to the first
    /// block at or after it, without knowing the window. `hint` is the expected output.
    pub fn speculate(&mut self, stop: usize, hint: usize) -> bool {
        let result = speculate(
            &mut self.decoder,
            &self.input,
            0,
            stop.min(self.input.len() * 8),
            stop,
            &mut self.wide,
            &mut self.narrow,
            hint,
            hint * 8,
            &AtomicBool::new(false),
        );
        self.set(result)
    }

    /// Decode from bit `from` with the window known, or with none at the stream's start.
    /// Fails on invalid data, also when a block continues past the input or the output
    /// passes `limit`.
    pub fn decode(
        &mut self,
        first: bool,
        from: usize,
        stop: usize,
        hint: usize,
        limit: usize,
    ) -> bool {
        let result = decode(
            &mut self.decoder,
            &self.input,
            from,
            stop,
            if first {
                Start::First
            } else {
                Start::Known(&self.window)
            },
            &mut self.wide,
            &mut self.narrow,
            hint,
            limit,
            &AtomicBool::new(false),
        );
        self.set(result.ok().map(|decoded| (from, decoded)))
    }

    /// Bit where the decoded blocks start.
    pub fn start(&self) -> usize {
        self.start
    }

    /// Bit after the decoded blocks.
    pub fn end(&self) -> usize {
        self.decoded.end
    }

    /// Whether the stream's final block was decoded.
    pub fn last(&self) -> bool {
        self.decoded.last
    }

    pub fn output_len(&self) -> usize {
        self.marked() + self.narrow.len() - self.decoded.narrow_from
    }

    /// Replace the window by the one after this chunk and return its pointer.
    pub fn next_window(&mut self) -> usize {
        self.symbols[256..].copy_from_slice(&self.window[..]);
        let narrow = self.narrow.len();
        if narrow >= WINDOW {
            self.window.copy_from_slice(&self.narrow[narrow - WINDOW..]);
        } else if !self.wide.is_empty() {
            let last = &self.wide[self.wide.len() - WINDOW..];
            for (slot, &symbol) in self.window.iter_mut().zip(last) {
                *slot = self.symbols[usize::from(symbol)];
            }
        } else {
            self.window.copy_within(narrow.., 0);
            self.window[WINDOW - narrow..].copy_from_slice(&self.narrow);
        }
        self.window.as_ptr() as usize
    }

    /// Replace the markers by the window's bytes. Call after `next_window`.
    pub fn resolve(&mut self) {
        let count = self.marked();
        let base = self.wide.as_mut_ptr();
        // SAFETY: the symbols after the window are read 16 at a time and written as bytes
        // from the start of the same buffer, which never catches up with the reads.
        unsafe {
            let from = base.add(WINDOW);
            let to = base.cast::<u8>();
            let mut at = 0;
            while at + 16 <= count {
                let symbols = from.add(at).cast::<[u16; 16]>().read();
                let bytes = if symbols.iter().fold(0, |all, symbol| all | symbol) < 256 {
                    symbols.map(|symbol| symbol as u8)
                } else {
                    symbols.map(|symbol| self.symbols[usize::from(symbol)])
                };
                to.add(at).cast::<[u8; 16]>().write(bytes);
                at += 16;
            }
            while at < count {
                let symbol = from.add(at).read();
                to.add(at).write(self.symbols[usize::from(symbol)]);
                at += 1;
            }
        }
    }

    pub fn head_ptr(&self) -> usize {
        self.wide.as_ptr() as usize
    }

    pub fn head_len(&self) -> usize {
        self.marked()
    }

    pub fn tail_ptr(&self) -> usize {
        self.narrow[self.decoded.narrow_from..].as_ptr() as usize
    }

    /// CRC-32 of the resolved output.
    pub fn crc32(&self) -> u32 {
        // SAFETY: `resolve` wrote this many bytes to the start of the buffer.
        let head =
            unsafe { std::slice::from_raw_parts(self.wide.as_ptr().cast::<u8>(), self.marked()) };
        let head = simd_core::crc32(head, 0);
        simd_core::crc32(&self.narrow[self.decoded.narrow_from..], head)
    }
}
