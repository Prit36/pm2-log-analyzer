use wasm_bindgen::prelude::*;
#[cfg(target_arch = "wasm32")]
mod browser_archive;
mod bzip_parallel;
#[cfg(target_arch = "wasm32")]
mod bzip_reader;
pub use bzip_parallel::{BzipBlockDecoder, BzipScanner};
mod tar_stream;
pub use tar_stream::TarStream;
mod xz_parallel;
pub use xz_parallel::{XzBlockDecoder, inspect_xz_blob};
mod sevenzip;
#[cfg(target_arch = "wasm32")]
mod tar_archive;
#[cfg(target_arch = "wasm32")]
pub use browser_archive::{extract_archive_stream, inspect_tar_blob};
pub use sevenzip::{inspect_sevenz, sevenz_crc_combine};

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
        || file_name.starts_with("out.log")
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

fn decompress_gzip_internal(gz_bytes: &[u8], output: &mut Vec<u8>) -> Result<(), &'static str> {
    if gz_bytes.len() < 10 {
        return Err("Gzip buffer too small");
    }

    let n = gz_bytes.len();
    let isize = u32::from_le_bytes([
        gz_bytes[n - 4],
        gz_bytes[n - 3],
        gz_bytes[n - 2],
        gz_bytes[n - 1],
    ]) as usize;

    let mut target_size = if isize > 0 && isize < 2 * 1024 * 1024 * 1024 {
        isize
    } else {
        gz_bytes.len().saturating_mul(4).max(64 * 1024)
    };

    output.clear();
    output.resize(target_size, 0);
    let mut decoder = sirocco::inflate::Decoder::new(sirocco::Format::Gzip);
    // Read and written so far, and where the current member's output starts.
    let (mut consumed, mut written, mut base) = (0, 0, 0);
    loop {
        let progress = decoder
            .decompress(&gz_bytes[consumed..], &mut output[base..], true)
            .map_err(|_| "Gzip decompression failed")?;
        consumed += progress.consumed;
        written += progress.output.len();
        if progress.done {
            // Like gzip itself, ignore padding or other bytes after the last member.
            if !gz_bytes[consumed..].starts_with(&[0x1f, 0x8b]) {
                output.truncate(written);
                return Ok(());
            }
            base = written;
        }
        if written == output.len() {
            target_size = target_size.saturating_mul(2);
            if target_size > 2 * 1024 * 1024 * 1024 {
                return Err("Decompressed size exceeds 2GB limit");
            }
            output.resize(target_size, 0);
        }
    }
}

/// Zero-copy fast streaming decompressor for worker threads
#[wasm_bindgen]
pub struct FastDecompressor {
    output: Vec<u8>,
    nested_output: Vec<u8>,
}

impl Default for FastDecompressor {
    fn default() -> Self {
        Self::new()
    }
}

#[wasm_bindgen]
impl FastDecompressor {
    #[wasm_bindgen(constructor)]
    pub fn new() -> FastDecompressor {
        FastDecompressor {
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
    ) -> Result<usize, JsValue> {
        self.output.clear();
        self.output.resize(uncompressed_size, 0);

        let mut decoder = sirocco::inflate::Decoder::new(sirocco::Format::Deflate);
        let progress = decoder
            .decompress(compressed, &mut self.output, true)
            .map_err(|error| {
                JsValue::from_str(&format!("Deflate decompression failed: {error}"))
            })?;
        if !progress.done || progress.output.len() != uncompressed_size {
            return Err(JsValue::from_str(
                "Deflate decompression failed: size does not match the ZIP directory",
            ));
        }

        // If decompressed data has gzip magic bytes (nested gzip), decompress it
        if self.output.len() >= 2 && self.output[0] == 0x1f && self.output[1] == 0x8b {
            decompress_gzip_internal(&self.output, &mut self.nested_output)
                .map_err(JsValue::from_str)?;
            std::mem::swap(&mut self.output, &mut self.nested_output);
        }

        Ok(self.output.as_ptr() as usize)
    }

    /// Decompress Gzip bytes directly into linear memory.
    pub fn decompress_gzip(&mut self, gz_bytes: &[u8]) -> Result<usize, JsValue> {
        decompress_gzip_internal(gz_bytes, &mut self.output).map_err(JsValue::from_str)?;
        Ok(self.output.as_ptr() as usize)
    }

    pub fn output_ptr(&self) -> usize {
        self.output.as_ptr() as usize
    }

    pub fn output_len(&self) -> usize {
        self.output.len()
    }

    /// Decode a dictionary-reset LZMA2 range into a reusable worker output window.
    pub fn decompress_lzma2(
        &mut self,
        compressed: &[u8],
        dict_size: u32,
        output_size: usize,
    ) -> Result<usize, JsValue> {
        sevenzip::decode_segment(compressed, dict_size, output_size, &mut self.output)
            .map_err(|error| JsValue::from_str(&error.to_string()))?;
        Ok(self.output.as_ptr() as usize)
    }

    pub fn output_crc(&self, offset: usize, length: usize) -> Result<u32, JsValue> {
        let bytes = offset
            .checked_add(length)
            .and_then(|end| self.output.get(offset..end))
            .ok_or_else(|| JsValue::from_str("Invalid checksum range"))?;
        Ok(crc32fast::hash(bytes))
    }

    /// Release linear memory allocated for output buffer immediately.
    pub fn clear(&mut self) {
        self.output = Vec::new();
        self.nested_output = Vec::new();
    }
}

/// Back-references reach at most this far, so the decoder keeps this much output ahead
/// of each window.
const INFLATE_HISTORY: usize = 32 * 1024;

/// CRC-32 of `bytes`, continuing from the CRC-32 of the bytes before them (0 at the start).
#[wasm_bindgen]
pub fn crc32(bytes: &[u8], previous: u32) -> u32 {
    let mut hasher = crc32fast::Hasher::new_with_initial(previous);
    hasher.update(bytes);
    hasher.finalize()
}

/// Resumable raw-deflate or gzip inflater with bounded Wasm memory: JS writes compressed
/// input into a small window and copies each filled output window out, so neither the
/// whole compressed entry nor its decoded output lives in linear memory. Uses sirocco's
/// table-driven decoder, about 17% faster than zlib-rs's streaming inflate in Wasm.
#[wasm_bindgen]
pub struct InflateStream {
    decoder: sirocco::inflate::Decoder,
    input: Vec<u8>,
    in_pos: usize,
    /// The decoder's history, then the current output window.
    buffer: Vec<u8>,
    capacity: usize,
    window_start: usize,
    out_len: usize,
    gzip: bool,
    /// Where the current gzip member's output starts in `buffer`.
    member_start: usize,
    /// A gzip member ended, and the next input byte tells whether another follows.
    member_ended: bool,
    finished: bool,
}

#[wasm_bindgen]
impl InflateStream {
    /// `gzip` selects a gzip file of one or more members; otherwise the input is raw deflate (ZIP method 8).
    #[wasm_bindgen(constructor)]
    pub fn new(gzip: bool, output_capacity: usize) -> InflateStream {
        let capacity = output_capacity.max(64 * 1024);
        InflateStream {
            decoder: sirocco::inflate::Decoder::new(if gzip {
                sirocco::Format::Gzip
            } else {
                sirocco::Format::Deflate
            }),
            input: Vec::new(),
            in_pos: 0,
            buffer: vec![0; capacity + INFLATE_HISTORY],
            capacity,
            window_start: 0,
            out_len: 0,
            gzip,
            member_start: 0,
            member_ended: false,
            finished: false,
        }
    }

    /// Pointer where JS writes the next `len` compressed bytes. Call only after `pump`
    /// returned 0, which means the previous input was consumed.
    pub fn input_ptr(&mut self, len: usize) -> usize {
        self.input.resize(len, 0);
        self.in_pos = 0;
        self.input.as_mut_ptr() as usize
    }

    /// Inflate pending input into the output window. Returns 0 when more input is
    /// needed, 1 when the output window is full, and 2 at the end of the stream.
    pub fn pump(&mut self) -> Result<u8, JsValue> {
        loop {
            if self.finished {
                return Ok(2);
            }
            let limit = (self.window_start + self.capacity).min(self.buffer.len());
            if self.out_len > 0 && self.window_start + self.out_len == limit {
                return Ok(1);
            }
            if self.member_ended {
                match self.input.get(self.in_pos) {
                    None => return Ok(0),
                    Some(0x1f) => {
                        self.member_ended = false;
                        if self.out_len == 0 {
                            self.window_start = 0;
                        }
                        self.member_start = self.window_start + self.out_len;
                        continue;
                    }
                    // Like gzip itself, ignore padding or other bytes after the last member.
                    Some(_) => {
                        self.finished = true;
                        continue;
                    }
                }
            }
            // Called even with no input left: a match cut off by a full window still has
            // bytes to write.
            let progress = self
                .decoder
                .decompress(
                    &self.input[self.in_pos..],
                    &mut self.buffer[self.member_start..limit],
                    false,
                )
                .map_err(|error| JsValue::from_str(&format!("Inflate failed: {error}")))?;
            let produced = progress.output.len();
            self.in_pos += progress.consumed;
            self.out_len += produced;
            if progress.done {
                self.member_ended = self.gzip;
                self.finished = !self.gzip;
            } else if progress.consumed == 0 && produced == 0 {
                if self.in_pos == self.input.len() {
                    return Ok(0);
                }
                return Err(JsValue::from_str("Inflate made no progress"));
            }
        }
    }

    /// Tell the stream that no input follows. Returns false when it is cut off.
    pub fn end_input(&mut self) -> bool {
        self.finished |= self.member_ended;
        self.finished
    }

    pub fn output_ptr(&self) -> usize {
        self.buffer[self.window_start..].as_ptr() as usize
    }

    pub fn output_len(&self) -> usize {
        self.out_len
    }

    /// Mark the output window as copied out. The decoder's history moves to the front
    /// of the buffer, so the next window starts right after it.
    pub fn reset_output(&mut self) {
        let end = self.window_start + self.out_len;
        self.out_len = 0;
        if self.member_ended {
            self.window_start = 0;
            return;
        }
        let dropped = self
            .decoder
            .make_room(&mut self.buffer[self.member_start..end]);
        let kept = end - self.member_start - dropped;
        self.buffer
            .copy_within(self.member_start..self.member_start + kept, 0);
        self.member_start = 0;
        self.window_start = kept;
    }
}

/// Fast classifier for standalone files or buffers
#[wasm_bindgen]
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
