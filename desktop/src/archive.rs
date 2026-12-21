use std::borrow::Cow;
use std::io::Read;

use rayon::prelude::*;

#[derive(Debug, Clone)]
pub struct ZipEntryMeta {
    pub name: String,
    pub compression_method: u16,
    pub encrypted: bool,
    /// CRC-32 of the uncompressed bytes, as stored in the central directory.
    pub crc32: u32,
    pub compressed_size: usize,
    pub uncompressed_size: usize,
    pub data_start: usize,
}

impl ZipEntryMeta {
    /// Whether `extract_zip_entry` knows how to read the entry.
    pub fn is_readable(&self) -> bool {
        !self.encrypted && matches!(self.compression_method, 0 | 8)
    }
}

/// Parse Central Directory entries from a ZIP archive byte slice (e.g. mmap).
pub fn parse_zip_entries(zip_bytes: &[u8]) -> Result<Vec<ZipEntryMeta>, String> {
    let eocd_offset = find_eocd(zip_bytes)?;
    let eocd = &zip_bytes[eocd_offset..];
    let (total_entries, cd_size, cd_offset) =
        zip64_directory(zip_bytes, eocd_offset).unwrap_or_else(|| {
            (
                little_endian_u16(eocd, 10) as usize,
                little_endian_u32(eocd, 12) as usize,
                little_endian_u32(eocd, 16) as usize,
            )
        });
    if cd_offset.saturating_add(cd_size) > zip_bytes.len() {
        return Err("Invalid Central Directory offset in ZIP archive".into());
    }

    let mut entries = Vec::with_capacity(total_entries.min(1024));
    let mut cursor = cd_offset;
    for _ in 0..total_entries {
        let Some(entry) = parse_central_entry(zip_bytes, cursor) else {
            break;
        };
        cursor = entry.next_cursor;
        if let Some(meta) = entry.meta {
            entries.push(meta);
        }
    }
    Ok(entries)
}

/// The offset of the End of Central Directory record, searched from the file tail.
fn find_eocd(zip_bytes: &[u8]) -> Result<usize, String> {
    if zip_bytes.len() < 22 {
        return Err("File too small to be a valid ZIP archive".into());
    }
    // EOCD is within the last 65557 bytes (22 min + 65535 max comment).
    let search_start = zip_bytes.len().saturating_sub(65_557);
    let tail = &zip_bytes[search_start..];
    for index in (0..=tail.len().saturating_sub(22)).rev() {
        if &tail[index..index + 4] == b"PK\x05\x06" {
            return Ok(search_start + index);
        }
    }
    Err("End of Central Directory record not found".into())
}

/// Entry count, size and offset of the central directory from the ZIP64 record, which an
/// archive has when one of them does not fit the plain end record.
fn zip64_directory(zip_bytes: &[u8], eocd_offset: usize) -> Option<(usize, usize, usize)> {
    let locator = zip_bytes.get(eocd_offset.checked_sub(20)?..eocd_offset)?;
    if !locator.starts_with(b"PK\x06\x07") {
        return None;
    }
    let record = zip_bytes.get(little_endian_u64(locator, 8)..)?.get(..56)?;
    record.starts_with(b"PK\x06\x06").then(|| {
        (little_endian_u64(record, 32), little_endian_u64(record, 40), little_endian_u64(record, 48))
    })
}

/// Replaces the sizes and the offset that do not fit their 32-bit fields with the ones in
/// the entry's ZIP64 extra field, which holds only those, in this order.
fn read_zip64_extra(mut extra: &[u8], values: [&mut usize; 3]) {
    while extra.len() >= 4 {
        let length = little_endian_u16(extra, 2) as usize;
        let Some((field, rest)) = extra[4..].split_at_checked(length) else {
            return;
        };
        if little_endian_u16(extra, 0) == 1 {
            let large = values.into_iter().filter(|value| **value == u32::MAX as usize);
            for (value, bytes) in large.zip(field.chunks_exact(8)) {
                *value = little_endian_u64(bytes, 0);
            }
            return;
        }
        extra = rest;
    }
}

/// One central-directory record: its metadata (when the local header checks out)
/// and the cursor position of the next record.
struct CentralEntry {
    meta: Option<ZipEntryMeta>,
    next_cursor: usize,
}

/// Read one central-directory record, or `None` at the end of the directory.
fn parse_central_entry(zip_bytes: &[u8], cursor: usize) -> Option<CentralEntry> {
    if cursor + 46 > zip_bytes.len() || &zip_bytes[cursor..cursor + 4] != b"PK\x01\x02" {
        return None;
    }
    let record = &zip_bytes[cursor..];
    let compression_method = little_endian_u16(record, 10);
    let crc32 = little_endian_u32(record, 16);
    let mut compressed_size = little_endian_u32(record, 20) as usize;
    let mut uncompressed_size = little_endian_u32(record, 24) as usize;
    let name_len = little_endian_u16(record, 28) as usize;
    let extra_len = little_endian_u16(record, 30) as usize;
    let comment_len = little_endian_u16(record, 32) as usize;
    let mut local_header_offset = little_endian_u32(record, 42) as usize;
    let next_cursor = cursor + 46 + name_len + extra_len + comment_len;

    let name_start = cursor + 46;
    let name_end = name_start + name_len;
    if name_end > zip_bytes.len() {
        return None;
    }
    let name = String::from_utf8_lossy(&zip_bytes[name_start..name_end]).to_string();
    if let Some(extra) = zip_bytes.get(name_end..name_end + extra_len) {
        read_zip64_extra(
            extra,
            [&mut uncompressed_size, &mut compressed_size, &mut local_header_offset],
        );
    }
    let meta = local_header_data_start(zip_bytes, local_header_offset, compressed_size).map(
        |data_start| ZipEntryMeta {
            name,
            compression_method,
            encrypted: little_endian_u16(record, 8) & 1 != 0,
            crc32,
            compressed_size,
            uncompressed_size,
            data_start,
        },
    );
    Some(CentralEntry { meta, next_cursor })
}

/// The offset of the entry's data, read from its local header.
fn local_header_data_start(
    zip_bytes: &[u8],
    local_header_offset: usize,
    compressed_size: usize,
) -> Option<usize> {
    if local_header_offset.saturating_add(30) > zip_bytes.len() {
        return None;
    }
    if &zip_bytes[local_header_offset..local_header_offset + 4] != b"PK\x03\x04" {
        return None;
    }
    let header = &zip_bytes[local_header_offset..];
    let name_len = little_endian_u16(header, 26) as usize;
    let extra_len = little_endian_u16(header, 28) as usize;
    let data_start = local_header_offset + 30 + name_len + extra_len;
    (data_start.saturating_add(compressed_size) <= zip_bytes.len()).then_some(data_start)
}

/// A little-endian `u16` at `offset`.
fn little_endian_u16(bytes: &[u8], offset: usize) -> u16 {
    u16::from_le_bytes([bytes[offset], bytes[offset + 1]])
}

/// A little-endian `u32` at `offset`.
fn little_endian_u32(bytes: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes([
        bytes[offset],
        bytes[offset + 1],
        bytes[offset + 2],
        bytes[offset + 3],
    ])
}


/// A little-endian `u64` at `offset`.
fn little_endian_u64(bytes: &[u8], offset: usize) -> usize {
    u64::from_le_bytes(bytes[offset..offset + 8].try_into().unwrap()) as usize
}

/// Decompress or slice a single ZIP entry.
/// Handles Method 0 (Stored) and Method 8 (Deflated); a nested GZIP stays packed.
pub fn extract_zip_entry<'a>(
    zip_bytes: &'a [u8],
    entry: &ZipEntryMeta,
) -> Result<Cow<'a, [u8]>, String> {
    if entry.encrypted {
        return Err(format!("'{}' is encrypted", entry.name));
    }
    let raw_slice = &zip_bytes[entry.data_start..entry.data_start + entry.compressed_size];

    let decompressed = match entry.compression_method {
        0 => Cow::Borrowed(raw_slice),
        8 => {
            // Raw Deflate (RFC 1951). Large entries decode on all threads; the rest,
            // and any stream that cannot be split, use libdeflate, which is
            // measurably faster than the pure-Rust decoder on log data (~1.3x: 268MB
            // pm2 237->172ms, 458MB mongo 265->203ms).
            let out = match crate::par_inflate::inflate_verified(
                raw_slice,
                entry.uncompressed_size,
                entry.crc32,
            ) {
                Some(out) => out,
                None => {
                    let mut out = vec![0u8; entry.uncompressed_size];
                    let mut decompressor = libdeflater::Decompressor::new();
                    match decompressor.deflate_decompress(raw_slice, &mut out) {
                        Ok(len) if len == entry.uncompressed_size => {}
                        Ok(len) => {
                            return Err(format!(
                                "Deflate decompression size mismatch for '{}': {len} != {}",
                                entry.name, entry.uncompressed_size,
                            ));
                        }
                        Err(err) => {
                            return Err(format!(
                                "Deflate decompression failed for '{}': {err:?}",
                                entry.name,
                            ));
                        }
                    }
                    out
                }
            };

            Cow::Owned(out)
        }
        other => {
            return Err(format!(
                "Unsupported ZIP compression method {} for '{}'",
                other, entry.name,
            ));
        }
    };

    Ok(decompressed)
}

/// The first bytes of a ZIP entry, enough to classify it; empty when it cannot be read.
pub fn zip_entry_head(zip_bytes: &[u8], entry: &ZipEntryMeta) -> Vec<u8> {
    let raw_slice = &zip_bytes[entry.data_start..entry.data_start + entry.compressed_size];
    let mut head = Vec::new();
    match entry.compression_method {
        0 => head.extend_from_slice(&raw_slice[..raw_slice.len().min(4096)]),
        8 => head = deflate_head(raw_slice),
        _ => {}
    }
    head
}

/// The first bytes of a raw deflate stream. Damage is reported when all of it is decoded.
pub fn deflate_head(data: &[u8]) -> Vec<u8> {
    let mut head = Vec::new();
    let _ = flate2::read::DeflateDecoder::new(data).take(4096).read_to_end(&mut head);
    head
}

/// The CRC-32 and size (mod 2^32) of a GZIP file's decompressed bytes, read from
/// its 8-byte trailer without inflating anything. `None` when the file joins
/// several members, whose last trailer describes the last member only.
pub fn gzip_trailer(gz_bytes: &[u8]) -> Option<(u32, u64)> {
    if gz_bytes.len() < 18 || !gz_bytes.starts_with(&[0x1f, 0x8b]) || has_later_member(gz_bytes) {
        return None;
    }
    let trailer = &gz_bytes[gz_bytes.len() - 8..];
    Some((little_endian_u32(trailer, 0), u64::from(little_endian_u32(trailer, 4))))
}

/// Whether another GZIP member header follows the first one. Compressed data matches
/// all the checked header fields by chance about once in 200 GB. Runs on all threads,
/// because this is often the first read of a memory-mapped file.
fn has_later_member(gz_bytes: &[u8]) -> bool {
    const BLOCK: usize = 1024 * 1024;
    let rest = &gz_bytes[1..];
    (0..rest.len().div_ceil(BLOCK)).into_par_iter().any(|block| {
        let start = block * BLOCK;
        // A header starting in this block may end in the next one.
        let bytes = &rest[start..rest.len().min(start + BLOCK + 9)];
        memchr::memmem::find_iter(bytes, b"\x1f\x8b\x08").any(|at| {
            // Flags, then 4 bytes of time, extra flags and the operating system.
            bytes[at..].get(3..10).is_some_and(|header| {
                header[0] < 0x20 && matches!(header[5], 0 | 2 | 4) && matches!(header[6], 0..=13 | 255)
            })
        })
    })
}

/// The raw deflate stream between a GZIP member's header and its 8-byte trailer.
pub fn gzip_deflate_body(gz_bytes: &[u8]) -> Option<&[u8]> {
    if gz_bytes.len() < 18 || gz_bytes[..3] != [0x1f, 0x8b, 8] {
        return None;
    }
    let flags = gz_bytes[3];
    let mut pos = 10;
    if flags & 4 != 0 {
        let extra = gz_bytes.get(pos..pos + 2)?;
        pos += 2 + usize::from(u16::from_le_bytes([extra[0], extra[1]]));
    }
    for flag in [8, 16] {
        // Zero-terminated file name, then comment.
        if flags & flag != 0 {
            pos += gz_bytes.get(pos..)?.iter().position(|&b| b == 0)? + 1;
        }
    }
    if flags & 2 != 0 {
        pos += 2;
    }
    gz_bytes.get(pos..gz_bytes.len() - 8)
}

/// Decompress every member of a GZIP file into `output`.
pub fn decompress_gzip(gz_bytes: &[u8], output: &mut Vec<u8>) -> Result<(), String> {
    const MAX_OUTPUT: u64 = 2 * 1024 * 1024 * 1024;

    // A single member decodes to exactly the trailer's size. libdeflate is faster than
    // zlib-rs on log data, and `vec!` zeroes lazily, so the buffer costs nothing up front.
    if let Some((crc, size)) = gzip_trailer(gz_bytes).filter(|&(_, size)| size > 0 && size < MAX_OUTPUT) {
        let size = size as usize;
        if let Some(out) = gzip_deflate_body(gz_bytes)
            .and_then(|body| crate::par_inflate::inflate_verified(body, size, crc))
        {
            *output = out;
            return Ok(());
        }
        *output = vec![0u8; size];
        let mut decompressor = libdeflater::Decompressor::new();
        if matches!(decompressor.gzip_decompress(gz_bytes, output), Ok(len) if len == size) {
            return Ok(());
        }
    }

    output.clear();
    let mut rest = gz_bytes;
    loop {
        let mut member = flate2::bufread::GzDecoder::new(rest);
        let room = MAX_OUTPUT - output.len() as u64;
        let written = member
            .by_ref()
            .take(room + 1)
            .read_to_end(output)
            .map_err(|error| format!("GZIP decompression failed: {error}"))?;
        if written as u64 > room {
            return Err("Decompressed GZIP size exceeds 2GB limit".into());
        }
        rest = member.into_inner();
        // Like gzip itself, ignore padding or other bytes after the last member.
        if !rest.starts_with(&[0x1f, 0x8b]) {
            return Ok(());
        }
    }
}

