//! Reading GZIP files.

use std::sync::atomic::{AtomicBool, Ordering::Relaxed};

use inflate_core::{gunzip, header_length};
use simd_core::Needle;

use crate::par_inflate::inflate_verified;

pub const MAGIC: &[u8] = b"\x1f\x8b";

/// The CRC-32 and size (mod 2^32) from a GZIP file's 8-byte trailer, without scanning
/// for concatenated members. Callers must verify that a single deflate member covers the
/// whole file (as `inflate_into` does) or confirm with [`has_later_member`].
pub fn quick_trailer(gz_bytes: &[u8]) -> Option<(u32, u64)> {
    if gz_bytes.len() < 18 || !gz_bytes.starts_with(MAGIC) {
        return None;
    }
    let trailer = &gz_bytes[gz_bytes.len() - 8..];
    let number = |at| u32::from_le_bytes(trailer[at..at + 4].try_into().unwrap());
    Some((number(0), u64::from(number(4))))
}

/// The CRC-32 and size (mod 2^32) of a GZIP file's decompressed bytes, read from
/// its 8-byte trailer without inflating anything. `None` when the file joins
/// several members, whose last trailer describes the last member only.
pub fn trailer(gz_bytes: &[u8]) -> Option<(u32, u64)> {
    let trailer = quick_trailer(gz_bytes)?;
    (!has_later_member(gz_bytes)).then_some(trailer)
}

/// Whether another GZIP member header follows the first one. Compressed data matches
/// all the checked header fields by chance about once in 200 GB. Runs on all threads,
/// because this is often the first read of a memory-mapped file.
fn has_later_member(gz_bytes: &[u8]) -> bool {
    const BLOCK: usize = 1024 * 1024;
    let rest = &gz_bytes[1..];
    let needle = Needle::new(b"\x1f\x8b\x08");
    let found = AtomicBool::new(false);
    pool_core::map((0..rest.len()).step_by(BLOCK), |start| {
        // A header starting in this block may end in the next one.
        let mut bytes = &rest[start..rest.len().min(start + BLOCK + 9)];
        while !found.load(Relaxed) {
            let Some(at) = needle.find(bytes) else { break };
            // Flags, then 4 bytes of time, extra flags and the operating system.
            let is_header = bytes[at..].get(3..10).is_some_and(|header| {
                header[0] < 0x20
                    && matches!(header[5], 0 | 2 | 4)
                    && matches!(header[6], 0..=13 | 255)
            });
            found.fetch_or(is_header, Relaxed);
            bytes = &bytes[at + 1..];
        }
    });
    found.into_inner()
}

/// The raw deflate stream between a GZIP member's header and its 8-byte trailer.
pub fn body(gz_bytes: &[u8]) -> Option<&[u8]> {
    let header = header_length(gz_bytes).ok()??;
    gz_bytes.get(header..gz_bytes.len().checked_sub(8)?)
}

/// The unpacked bytes of every member.
pub fn unpack(gz_bytes: &[u8]) -> Result<Vec<u8>, String> {
    const MAX_OUTPUT: u64 = 2 * 1024 * 1024 * 1024;

    // A single member decodes to exactly the trailer's size.
    let size = trailer(gz_bytes).filter(|&(_, size)| size > 0 && size < MAX_OUTPUT);
    if let (Some((crc32, size)), Some(body)) = (size, body(gz_bytes)) {
        if let Some(data) = inflate_verified(body, size as usize, crc32) {
            return Ok(data);
        }
    }
    let mut data = Vec::new();
    gunzip(gz_bytes, &mut data).map_err(|error| error.to_string())?;
    Ok(data)
}
