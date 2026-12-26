//! Gzip files: one or more members, each a deflate stream between a header and a checksum.

use crate::{Inflater, Status};
use simd_core::{crc32, find_byte};

pub const MAGIC: [u8; 2] = [0x1f, 0x8b];
/// Far more than any header takes, which has to be in memory as a whole.
const HEADER_LIMIT: usize = 1 << 20;

/// The length of the member header at the start of `bytes`, or `None` where it is cut off.
pub fn header_length(bytes: &[u8]) -> Result<Option<usize>, ()> {
    let bytes = &bytes[..bytes.len().min(HEADER_LIMIT)];
    if !b"\x1f\x8b\x08".starts_with(&bytes[..bytes.len().min(3)]) {
        return Err(());
    }
    let Some(&flags) = bytes.get(3) else {
        return Ok(None);
    };
    if flags & 0xE0 != 0 {
        return Err(());
    }
    let mut at = 10;
    if flags & 4 != 0 {
        let Some(size) = bytes.get(at..at + 2) else {
            return Ok(None);
        };
        at += 2 + usize::from(u16::from_le_bytes([size[0], size[1]]));
    }
    // The file's name and a comment, each up to a zero.
    for flag in [8, 16] {
        if flags & flag != 0 {
            let end = bytes.get(at..).and_then(|rest| find_byte(rest, 0));
            let Some(length) = end else { return Ok(None) };
            at += length + 1;
        }
    }
    let Some(header) = bytes.get(..at) else {
        return Ok(None);
    };
    if flags & 2 != 0 {
        let Some(checksum) = bytes.get(at..at + 2) else {
            return Ok(None);
        };
        if checksum != &crc32(header, 0).to_le_bytes()[..2] {
            return Err(());
        }
        at += 2;
    }
    Ok(Some(at))
}

enum Part {
    Header,
    Data,
    Trailer,
    /// Between a member and the next one, padding or the end.
    Next,
    Done,
}

/// Decodes a gzip file and checks its checksums and sizes. Like gzip itself, it ignores what
/// follows the last member.
pub struct Gunzip {
    inflater: Inflater,
    part: Part,
    crc: u32,
    length: u32,
}

impl Default for Gunzip {
    fn default() -> Self {
        Self::new()
    }
}

impl Gunzip {
    pub fn new() -> Self {
        Self {
            inflater: Inflater::new(),
            part: Part::Header,
            crc: 0,
            length: 0,
        }
    }

    /// Like [`Inflater::run`], for the whole file.
    pub fn run(
        &mut self,
        input: &[u8],
        more: bool,
        out: &mut [u8],
        written: &mut usize,
    ) -> Result<(usize, Status), ()> {
        let mut used = 0;
        loop {
            let left = &input[used..];
            match self.part {
                Part::Header => match header_length(left)? {
                    Some(length) => {
                        used += length;
                        self.inflater.reset();
                        self.crc = 0;
                        self.length = 0;
                        self.part = Part::Data;
                    }
                    None if more && left.len() < HEADER_LIMIT => {
                        return Ok((used, Status::NeedInput));
                    }
                    None => return Err(()),
                },
                Part::Data => {
                    // Hash in 256 KiB slices so CRC-32 runs on L1/L2-hot bytes instead of DRAM,
                    // without shrinking the JS output window.
                    const CRC_STEP: usize = 256 * 1024;
                    let start = *written;
                    let step_end = out.len().min(start + CRC_STEP);
                    let (count, status) =
                        self.inflater
                            .run(left, more, &mut out[..step_end], written)?;
                    used += count;
                    self.crc = crc32(&out[start..*written], self.crc);
                    self.length = self.length.wrapping_add((*written - start) as u32);
                    match status {
                        Status::NeedRoom if *written < out.len() && step_end < out.len() => {
                            continue;
                        }
                        Status::Done => self.part = Part::Trailer,
                        _ => return Ok((used, status)),
                    }
                }
                Part::Trailer => match left.as_chunks().0 {
                    [crc, length, ..] => {
                        if u32::from_le_bytes(*crc) != self.crc
                            || u32::from_le_bytes(*length) != self.length
                        {
                            return Err(());
                        }
                        used += 8;
                        self.part = Part::Next;
                    }
                    _ if more => return Ok((used, Status::NeedInput)),
                    _ => return Err(()),
                },
                Part::Next => {
                    if more && left.len() < MAGIC.len() {
                        return Ok((used, Status::NeedInput));
                    }
                    self.part = if left.starts_with(&MAGIC) {
                        Part::Header
                    } else {
                        Part::Done
                    };
                }
                Part::Done => return Ok((used, Status::Done)),
            }
        }
    }
}

/// Decodes a gzip file into `output`, replacing what it holds.
pub fn gunzip(input: &[u8], output: &mut Vec<u8>) -> Result<(), &'static str> {
    const LIMIT: usize = i32::MAX as usize;
    // The trailer holds the last member's size, which mostly is the file's only one.
    // Deflate packs at most 1032:1, so a wrong size cannot ask for much more.
    let size = input
        .last_chunk()
        .map_or(0, |size| u32::from_le_bytes(*size)) as usize;
    output.clear();
    output.resize(size.min(input.len().saturating_mul(1032)).min(LIMIT), 0);
    let mut decoder = Gunzip::new();
    let (mut used, mut written) = (0, 0);
    loop {
        let (count, status) = decoder
            .run(&input[used..], false, output, &mut written)
            .map_err(|()| "Gzip data is damaged or cut off")?;
        used += count;
        if status == Status::Done {
            output.truncate(written);
            return Ok(());
        }
        if output.len() >= LIMIT {
            return Err("Decompressed size exceeds 2GB limit");
        }
        output.resize((output.len() * 2).clamp(64 * 1024, LIMIT), 0);
    }
}
