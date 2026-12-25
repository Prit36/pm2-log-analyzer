// JavaScript is the only caller of most of this crate.
#![cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]

use inflate_core::{Gunzip, Inflater, Status, WINDOW, gunzip, inflate};

mod browser_archive;
mod bzip_parallel;
mod chunk_inflate;
mod sevenzip;
mod tar_stream;
mod xz_parallel;

fn classify_by_name(name: &str) -> Option<&'static str> {
    let lower = name.to_ascii_lowercase().replace('\\', "/");
    let file_name = lower.rsplit('/').next().unwrap_or(&lower);

    // Skip hidden files, system files, OSX metadata
    if file_name.starts_with('.') || file_name.starts_with("__macosx") {
        return Some("skip");
    }

    // Skip error logs — they do not contain API timing metrics
    if file_name.contains("error") {
        return Some("skip");
    }

    if file_name.contains("nginx")
        || file_name == "access"
        || file_name.starts_with("access.")
        || file_name.starts_with("access-")
        || file_name.starts_with("access_")
        || file_name.ends_with("-access.log")
        || file_name.ends_with("_access.log")
    {
        return Some("nginx");
    }

    // Mongo patterns: mongod.log*, mongodb.log*, mongo*.log*
    if file_name.starts_with("mongod")
        || file_name.starts_with("mongodb")
        || file_name.starts_with("mongo.")
        || file_name.starts_with("mongo-")
        || file_name.starts_with("mongo_")
        || file_name.contains("mongod.log")
        || file_name.contains("mongodb.log")
    {
        return Some("mongo");
    }

    // API / PM2 patterns: api-out.log*, pm2*, out.log, etc.
    if file_name.contains("api-out")
        || file_name.contains("api_out")
        || file_name.starts_with("api.")
        || file_name.starts_with("api-")
        || file_name.contains("pm2")
        || file_name.contains("out.log")
    {
        return Some("pm2");
    }

    None
}

fn classify_by_content(data: &[u8]) -> &'static str {
    let sample_len = data.len().min(4096);
    let sample = &data[..sample_len];

    // Combined access logs quote the request immediately after a CLF timestamp.
    // This check precedes generic HTTP detection because both contain GET/POST.
    for line in sample.split(|byte| *byte == b'\n') {
        if let Some(open) = line.iter().position(|byte| *byte == b'[') {
            let stamp = &line[open + 1..];
            if stamp.len() >= 30
                && stamp[2] == b'/'
                && stamp[6] == b'/'
                && stamp[11] == b':'
                && stamp[14] == b':'
                && stamp[17] == b':'
                && stamp[20] == b' '
                && matches!(stamp[21], b'+' | b'-')
                && stamp[26..29] == *b"] \""
            {
                return "nginx";
            }
        }
    }

    // Check for Mongo JSON or legacy formats
    if sample.windows(8).any(|window| window == b"\"$date\"")
        || sample.windows(5).any(|window| window == b"\"msg\"")
        || sample.windows(5).any(|window| window == b"\"ctx\"")
        || sample
            .windows(15)
            .any(|window| window == b"[initandlisten]")
        || sample.windows(6).any(|window| window == b"[conn")
    {
        return "mongo";
    }

    // Check for HTTP / PM2 log lines
    if sample
        .windows(4)
        .any(|window| window == b"GET " || window == b"POST")
        || sample
            .windows(4)
            .any(|window| window == b"PUT " || window == b"HEAD")
        || sample
            .windows(7)
            .any(|window| window == b"DELETE " || window == b"OPTIONS")
        || sample.windows(6).any(|window| window == b"[cron]")
        || sample.windows(5).any(|window| window == b"[PM2]")
    {
        return "pm2";
    }

    "unknown"
}

/// Zero-copy fast streaming decompressor for worker threads
pub struct FastDecompressor {
    inflater: Inflater,
    output: Vec<u8>,
    nested_output: Vec<u8>,
}

impl Default for FastDecompressor {
    fn default() -> Self {
        Self::new()
    }
}

js_core::export! {
    impl FastDecompressor {
        pub fn new() -> FastDecompressor {
            FastDecompressor {
                inflater: Inflater::new(),
                output: Vec::new(),
                nested_output: Vec::new(),
            }
        }

        /// Decompress raw deflate bytes directly into linear memory.
        /// Returns raw pointer in Wasm memory to avoid intermediate copies.
        pub fn decompress_deflate(
            &mut self,
            compressed: &[u8],
            uncompressed_size: usize,
        ) -> Result<usize, &'static str> {
            self.output.resize(uncompressed_size, 0);

            if inflate(&mut self.inflater, compressed, &mut self.output)
                .is_none_or(|(_, written)| written != uncompressed_size)
            {
                return Err("Deflate decompression failed: the data is damaged or cut off");
            }

            // If decompressed data has gzip magic bytes (nested gzip), decompress it
            if self.output.len() >= 2 && self.output[0] == 0x1f && self.output[1] == 0x8b {
                gunzip(&self.output, &mut self.nested_output)?;
                std::mem::swap(&mut self.output, &mut self.nested_output);
            }

            Ok(self.output.as_ptr() as usize)
        }

        /// Decompress Gzip bytes directly into linear memory.
        pub fn decompress_gzip(&mut self, gz_bytes: &[u8]) -> Result<usize, &'static str> {
            gunzip(gz_bytes, &mut self.output)?;
            Ok(self.output.as_ptr() as usize)
        }

        pub fn output_len(&self) -> usize {
            self.output.len()
        }

        /// Decode a dictionary-reset LZMA2 range into a reusable worker output window.
        pub fn decompress_lzma2(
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

        /// Release linear memory allocated for output buffer immediately.
        pub fn clear(&mut self) {
            self.output = Vec::new();
            self.nested_output = Vec::new();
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
            let (used, status) = match &mut self.decoder {
                Decoder::Deflate(decoder) => decoder.run(input, self.more, out, &mut self.end),
                Decoder::Gzip(decoder) => decoder.run(input, self.more, out, &mut self.end),
            }
            .map_err(|()| "Compressed data is damaged or cut off")?;
            self.in_pos += used;
            Ok(match status {
                Status::NeedInput => 0,
                Status::NeedRoom => 1,
                Status::Done => 2,
            })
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

js_core::export! {
    /// Fast classifier for standalone files or buffers
    pub fn classify_log_name_or_content(name: &str, sample: &[u8]) -> String {
        let named = classify_by_name(name);
        if named == Some("skip") {
            return "skip".to_string();
        }
        let content = classify_by_content(sample);
        if content == "nginx" {
            return content.to_string();
        }
        if let Some(cat) = named {
            if cat != "unknown" {
                return cat.to_string();
            }
        }
        content.to_string()
    }
}
