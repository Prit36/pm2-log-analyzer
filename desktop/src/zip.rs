//! Reading ZIP files.

use std::borrow::Cow;

use inflate_core::{inflate, Inflater};
use simd_core::crc32;

use crate::kind::HEAD_BYTES;
use crate::par_inflate::inflate_verified;

pub const MAGIC: &[u8] = b"PK\x03\x04";

/// A row of the central directory.
#[derive(Debug, Clone)]
pub struct Entry {
    pub name: String,
    pub compression_method: u16,
    pub encrypted: bool,
    /// CRC-32 of the uncompressed bytes, as stored in the central directory.
    pub crc32: u32,
    pub compressed_size: usize,
    pub uncompressed_size: usize,
    pub data_start: usize,
}

impl Entry {
    /// The entry's bytes as they are in the file.
    fn packed<'a>(&self, zip_bytes: &'a [u8]) -> &'a [u8] {
        &zip_bytes[self.data_start..][..self.compressed_size]
    }

    /// The entry's raw deflate stream, if it is one.
    pub fn deflated<'a>(&self, zip_bytes: &'a [u8]) -> Option<&'a [u8]> {
        (!self.encrypted && self.compression_method == 8).then(|| self.packed(zip_bytes))
    }
}

/// The rows of the central directory.
pub fn entries(zip_bytes: &[u8]) -> Result<Vec<Entry>, String> {
    let eocd_offset = find_eocd(zip_bytes)?;
    let eocd = &zip_bytes[eocd_offset..];
    let (total_entries, cd_size, cd_offset) = zip64_directory(zip_bytes, eocd_offset)
        .unwrap_or_else(|| {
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
        (
            little_endian_u64(record, 32),
            little_endian_u64(record, 40),
            little_endian_u64(record, 48),
        )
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
            let large = values
                .into_iter()
                .filter(|value| **value == u32::MAX as usize);
            for (value, bytes) in large.zip(field.as_chunks::<8>().0) {
                *value = u64::from_le_bytes(*bytes) as usize;
            }
            return;
        }
        extra = rest;
    }
}

/// One central-directory record: its metadata (when the local header checks out)
/// and the cursor position of the next record.
struct CentralEntry {
    meta: Option<Entry>,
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
            [
                &mut uncompressed_size,
                &mut compressed_size,
                &mut local_header_offset,
            ],
        );
    }
    let meta = local_header_data_start(zip_bytes, local_header_offset, compressed_size).map(
        |data_start| Entry {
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

/// The bytes of an entry. An archive inside stays packed.
pub fn unpack<'a>(zip_bytes: &'a [u8], entry: &Entry) -> Result<Cow<'a, [u8]>, String> {
    let packed = entry.packed(zip_bytes);
    let size = entry.uncompressed_size;
    let data: Cow<[u8]> = match entry.compression_method {
        _ if entry.encrypted => return Err("the entry is encrypted".into()),
        0 => packed.into(),
        8 => {
            // Large entries decode on all threads, the rest and any stream that cannot be
            // split on this one.
            if let Some(data) = inflate_verified(packed, size, entry.crc32) {
                return Ok(data.into());
            }
            let mut data = vec![0; size];
            let written = inflate(&mut Inflater::new(), packed, &mut data).map(|(_, end)| end);
            data.truncate(written.unwrap_or(0));
            data.into()
        }
        method => return Err(format!("ZIP compression method {method} is not supported")),
    };
    if data.len() == size && crc32(&data, 0) == entry.crc32 {
        Ok(data)
    } else {
        Err("the entry is damaged".into())
    }
}

/// The first bytes of a raw deflate stream. Damage is reported when all of it is decoded.
pub fn deflate_head(data: &[u8]) -> Vec<u8> {
    let (mut head, mut written) = (vec![0; HEAD_BYTES], 0);
    let _ = Inflater::new().run(data, false, &mut head, &mut written);
    head.truncate(written);
    head
}
