// JavaScript is the only caller of most of this crate.
#![cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]

use inflate_core::{Gunzip, Inflater, Status, WINDOW};

mod browser_archive;
mod bzip_parallel;
mod chunk_inflate;
mod sevenzip;
mod tar_stream;
mod xz_parallel;

/// Decodes parts of a 7z archive into memory that it keeps between them.
#[derive(Default)]
pub struct Lzma2PartDecoder {
    output: Vec<u8>,
}

js_core::export! {
    impl Lzma2PartDecoder {
        pub fn new() -> Lzma2PartDecoder {
            Lzma2PartDecoder::default()
        }

        /// Decodes LZMA2 data that starts with a dictionary reset, and returns where the output is.
        pub fn decode(
            &mut self,
            compressed: &[u8],
            output_size: usize,
        ) -> Result<usize, &'static str> {
            self.output.resize(output_size, 0);
            archive_core::decode_lzma2(compressed, &mut self.output)
                .map_err(|_| "The 7z archive is damaged")?;
            Ok(self.output.as_ptr() as usize)
        }

        pub fn output_crc(&self, offset: usize, length: usize) -> Result<u32, &'static str> {
            let bytes = offset
                .checked_add(length)
                .and_then(|end| self.output.get(offset..end))
                .ok_or("Invalid checksum range")?;
            Ok(simd_core::crc32(bytes, 0))
        }
    }
}

js_core::export! {
    /// CRC-32 of `bytes`, continuing from the CRC-32 of the bytes before them (0 at the start).
    pub fn crc32(bytes: &[u8], previous: u32) -> u32 {
        simd_core::crc32(bytes, previous)
    }
}

enum Decoder {
    Deflate(Inflater),
    Gzip(Gunzip),
}

/// Resumable raw-deflate or gzip inflater with bounded Wasm memory: JS writes compressed
/// input into a small window and copies each filled output window out, so neither the
/// whole compressed entry nor its decoded output lives in linear memory.
pub struct InflateStream {
    decoder: Decoder,
    input: Vec<u8>,
    in_pos: usize,
    more: bool,
    /// Up to `WINDOW` bytes of history, which back-references reach into, then the
    /// current output window.
    buffer: Vec<u8>,
    capacity: usize,
    window_start: usize,
    end: usize,
    /// Of raw deflate output, which has no checksum of its own.
    crc32: u32,
}

js_core::export! {
    impl InflateStream {
        /// `gzip` selects a gzip file of one or more members; otherwise the input is raw deflate (ZIP method 8).
        pub fn new(gzip: bool, output_capacity: usize) -> InflateStream {
            InflateStream {
                decoder: if gzip {
                    Decoder::Gzip(Gunzip::new())
                } else {
                    Decoder::Deflate(Inflater::new())
                },
                input: Vec::new(),
                in_pos: 0,
                more: true,
                buffer: vec![0; output_capacity + WINDOW],
                capacity: output_capacity,
                window_start: 0,
                end: 0,
                crc32: 0,
            }
        }

        /// Pointer where JS writes the next `len` compressed bytes. Call only after `pump`
        /// returned 0, which means the input before them was used but for a few bytes.
        pub fn input_ptr(&mut self, len: usize) -> usize {
            self.input.drain(..self.in_pos);
            self.in_pos = 0;
            let kept = self.input.len();
            self.input.resize(kept + len, 0);
            self.input[kept..].as_mut_ptr() as usize
        }

        /// Inflate pending input into the output window. Returns 0 when more input is
        /// needed, 1 when the output window is full, and 2 at the end of the stream.
        pub fn pump(&mut self) -> Result<u8, &'static str> {
            let input = &self.input[self.in_pos..];
            let out = &mut self.buffer[..self.window_start + self.capacity];
            let start = self.end;
            let (used, status) = match &mut self.decoder {
                Decoder::Deflate(decoder) => decoder.run(input, self.more, out, &mut self.end),
                Decoder::Gzip(decoder) => decoder.run(input, self.more, out, &mut self.end),
            }
            .map_err(|()| "Compressed data is damaged or cut off")?;
            if let Decoder::Deflate(_) = self.decoder {
                self.crc32 = simd_core::crc32(&out[start..self.end], self.crc32);
            }
            self.in_pos += used;
            Ok(match status {
                Status::NeedInput => 0,
                Status::NeedRoom => 1,
                Status::Done => 2,
            })
        }

        /// The CRC-32 of all output so far. Those in a gzip file are checked already.
        pub fn crc32(&self) -> u32 {
            self.crc32
        }

        /// Tell the stream that no input follows.
        pub fn end_input(&mut self) {
            self.more = false;
        }

        pub fn output_ptr(&self) -> usize {
            self.buffer[self.window_start..].as_ptr() as usize
        }

        pub fn output_len(&self) -> usize {
            self.end - self.window_start
        }

        /// Mark the output window as copied out. The history moves to the front of the
        /// buffer, so the next window starts right after it.
        pub fn reset_output(&mut self) {
            let kept = self.end.min(WINDOW);
            self.buffer.copy_within(self.end - kept..self.end, 0);
            self.window_start = kept;
            self.end = kept;
        }
    }
}
