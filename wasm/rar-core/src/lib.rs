// JavaScript is the only caller of most of this crate.
#![cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]

use js_core::Function;
use json_core::to_json;
use std::io::{self, BufReader, Read, Seek, SeekFrom, Write};
use unrar_rs::{
    CompressionMethod, DecodeMode, MemberInfo, RarArchive, SEGMENT_PADDING, SegmentDecoder,
    SplitMember,
};

struct BlobReader {
    read: Function,
    position: u64,
    length: u64,
}

impl Read for BlobReader {
    fn read(&mut self, output: &mut [u8]) -> io::Result<usize> {
        let count = self
            .length
            .saturating_sub(self.position)
            .min(output.len() as u64) as usize;
        if count == 0 {
            return Ok(0);
        }
        self.read.read(self.position, &mut output[..count])?;
        self.position += count as u64;
        Ok(count)
    }
}

impl Seek for BlobReader {
    fn seek(&mut self, from: SeekFrom) -> io::Result<u64> {
        let position = match from {
            SeekFrom::Start(value) => Some(value),
            SeekFrom::Current(value) => self.position.checked_add_signed(value),
            SeekFrom::End(value) => self.length.checked_add_signed(value),
        }
        .filter(|position| *position <= self.length)
        .ok_or(io::ErrorKind::InvalidInput)?;
        self.position = position;
        Ok(position)
    }
}

fn open(
    source: impl Read + Seek + Send + 'static,
) -> Result<(RarArchive, Vec<MemberInfo>), String> {
    let mut archive = RarArchive::open(source).map_err(|error| error.to_string())?;
    archive.set_decode_mode(DecodeMode::Serial);
    let entries: Vec<_> = archive.entries().collect();
    if archive.more_volumes()
        || entries
            .iter()
            .any(|entry| !archive.is_extractable(&entry.raw_name))
    {
        return Err("Split-volume RAR archives are not supported".into());
    }
    if entries.iter().any(|entry| entry.is_encrypted) {
        return Err("Password-protected archives are not supported".into());
    }
    if entries.iter().any(|entry| entry.unpacked_size.is_none()) {
        return Err("Incomplete RAR archive entry size".into());
    }
    Ok((archive, entries))
}

struct Entry {
    name: String,
    size: u64,
    packed: u64,
    /// Method 0, whose data is only copied.
    stored: bool,
    directory: bool,
    /// Of the unpacked bytes. Archives made with BLAKE2 checksums have none.
    crc32: Option<u32>,
}

to_json!(snake_case Entry { name, size, packed, stored, directory, crc32 });

struct Output {
    callback: Function,
    written: u64,
    size: u64,
}

impl Write for Output {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if bytes.len() as u64 > self.size - self.written {
            return Err(io::Error::other("RAR entry exceeds its declared size"));
        }
        self.callback.bytes(bytes)?;
        self.written += bytes.len() as u64;
        Ok(bytes.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

pub struct RarExtractor {
    archive: RarArchive,
    entries: Vec<MemberInfo>,
    /// The member decoding in segments, with its bytes written so far and size.
    split: Option<(SplitMember, u64, u64)>,
}

js_core::export! {
    impl RarExtractor {
        pub fn new(length: f64, read: Function) -> Result<RarExtractor, String> {
            // Members decode from their own 4 MiB stage, which larger reads fill directly, so
            // this buffer only serves the headers.
            let source = BufReader::with_capacity(
                256 * 1024,
                BlobReader {
                    read,
                    position: 0,
                    length: length as u64,
                },
            );
            let (archive, entries) = open(source)?;
            Ok(Self {
                archive,
                entries,
                split: None,
            })
        }

        /// The members as JSON: `RarEntry[]` in `src/workers/decoders/rarExtractor.ts`.
        pub fn manifest(&self) -> String {
            let entry = |entry: &MemberInfo| Entry {
                name: entry.name.clone(),
                size: entry.unpacked_size.unwrap(),
                packed: entry.compressed_size,
                stored: entry.compression.method == CompressionMethod::Store,
                directory: entry.is_directory
                    || entry.is_symlink
                    || entry.is_hardlink
                    || entry.is_file_copy,
                crc32: entry.crc32,
            };
            json_core::to_string(&self.entries.iter().map(entry).collect::<Vec<_>>())
        }

        /// Whether members continue an earlier member's dictionary and must decode in order.
        pub fn solid(&self) -> bool {
            self.archive.is_solid() || self.entries.iter().any(|entry| entry.compression.solid)
        }

        pub fn skip(&mut self, index: usize) -> Result<(), String> {
            self.archive
                .by_index(index)
                .and_then(|entry| entry.skip())
                .map(|_| ())
                .map_err(|error| error.to_string())
        }

        pub fn extract(&mut self, index: usize, callback: Function) -> Result<f64, String> {
            let info = self
                .entries
                .get(index)
                .ok_or("Invalid RAR entry index")?;
            let size = info.unpacked_size.unwrap();
            if size > 0x7fffffff {
                return Err("RAR entry exceeds the browser size limit".into());
            }
            let mut output = Output {
                callback,
                written: 0,
                size,
            };
            self.archive
                .by_index(index)
                .and_then(|entry| entry.copy_to(&mut output))
                .map_err(|error| error.to_string())?;
            if output.written != size {
                return Err("Incomplete RAR entry".into());
            }
            Ok(size as f64)
        }

        /// `[offset, length]` of a plain stored member's raw bytes, or nothing.
        pub fn stored_range(&self, index: usize) -> Vec<f64> {
            self.archive
                .stored_range(index)
                .map_or_else(Vec::new, |range| vec![range.offset as f64, range.len as f64])
        }

        /// `[offset, length, version]` of a member's packed data when other workers can
        /// decode its blocks (`RarSegmentDecoder`), else nothing.
        pub fn split_range(&self, index: usize) -> Vec<f64> {
            self.archive
                .split_range(index)
                .map_or_else(Vec::new, |range| {
                    vec![range.offset as f64, range.len as f64, range.version.into()]
                })
        }

        /// Starts a member from `split_range`: its segments follow in order through
        /// `split_apply` or `split_decode`, then `split_end`.
        pub fn split_begin(&mut self, index: usize) -> Result<(), String> {
            let size = self
                .entries
                .get(index)
                .and_then(|info| info.unpacked_size)
                .ok_or("Invalid RAR entry index")?;
            if size > 0x7fffffff {
                return Err("RAR entry exceeds the browser size limit".into());
            }
            let member = self.archive.split_member(index).map_err(|error| error.to_string())?;
            self.split = Some((member, 0, size));
            Ok(())
        }

        /// Applies the next segment's tape from `RarSegmentDecoder`.
        pub fn split_apply(
            &mut self,
            words: &[u32],
            literals: &[u8],
            callback: Function,
        ) -> Result<(), String> {
            self.split_step(callback, |member, output| member.apply(words, literals, output))
        }

        /// Decodes the next segment here: whole blocks `input[..length]`, then padding.
        pub fn split_decode(
            &mut self,
            input: &[u8],
            length: usize,
            callback: Function,
        ) -> Result<(), String> {
            self.split_step(callback, |member, output| member.decode(input, length, output))
        }

        /// Writes the rest of the member and checks its size and checksum.
        pub fn split_end(&mut self, callback: Function) -> Result<f64, String> {
            let (member, written, size) = self.split.take().ok_or("No RAR member in segments")?;
            let mut output = Output {
                callback,
                written,
                size,
            };
            self.archive
                .finish_split(member, &mut output)
                .map_err(|error| error.to_string())?;
            if output.written != size {
                return Err("Incomplete RAR entry".into());
            }
            Ok(size as f64)
        }
    }
}

impl RarExtractor {
    /// Goes on with the member that is decoded in segments.
    fn split_step<E: ToString>(
        &mut self,
        callback: Function,
        step: impl FnOnce(&mut SplitMember, &mut Output) -> Result<(), E>,
    ) -> Result<(), String> {
        let (member, written, size) = self.split.as_mut().ok_or("No RAR member in segments")?;
        let mut output = Output {
            callback,
            written: *written,
            size: *size,
        };
        let result = step(member, &mut output);
        *written = output.written;
        result.map_err(|error| error.to_string())
    }
}

js_core::export! {
    /// Bytes of any value that follow a segment's blocks in its buffer.
    pub fn rar_segment_padding() -> usize {
        SEGMENT_PADDING
    }
}

/// Turns segments of a member into tapes for `RarExtractor.split_apply`.
#[derive(Default)]
pub struct RarSegmentDecoder {
    decoder: SegmentDecoder,
}

js_core::export! {
    impl RarSegmentDecoder {
        pub fn new() -> RarSegmentDecoder {
            Self::default()
        }

        /// Decodes whole blocks `input[..length]`, then padding; `version` is from `split_range`.
        /// The tape stays readable at `words_ptr` and `literals_ptr` until the next call.
        pub fn decode(&mut self, input: &[u8], length: usize, version: u8) -> Result<(), String> {
            self.decoder
                .decode(input, length, version)
                .map_err(|error| error.to_string())
        }

        pub fn words_ptr(&self) -> usize {
            self.decoder.words().as_ptr() as usize
        }

        pub fn words_len(&self) -> usize {
            self.decoder.words().len()
        }

        pub fn literals_ptr(&self) -> usize {
            self.decoder.literals().as_ptr() as usize
        }

        pub fn literals_len(&self) -> usize {
            self.decoder.literals().len()
        }
    }
}
