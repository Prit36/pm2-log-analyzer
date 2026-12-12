//! RAR5 header parsing.
//!
//! Every RAR5 block has:
//! - Header CRC32 (uint32, little-endian) covering everything from header size onward
//! - Header size (vint) - bytes from header type through end of extra area
//! - Header type (vint)
//! - Header flags (vint)
//! - Extra area size (vint, if flag 0x0001)
//! - Data area size (vint, if flag 0x0002)
//! - Type-specific fields
//! - Extra area

use std::io::{Read, Seek, SeekFrom};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crate::error::{RarError, RarResult};
use crate::limits::{RAR_UNPACK_MAX_DICT_SIZE, RAR5_MAX_HEADER_BODY};
use crate::types::{
    ArchiveFormat, Checksum, CompressionInfo, CompressionMethod, FileHeader, HostOs, ParsedHeaders,
};
use crate::vint::{read_vint, read_vint_from, read_vint_lossy};

const MAX_HEADER_SIZE_VINT_BYTES: usize = 3;
const MAX_PATH_SIZE: u64 = 0x10000;

mod block {
    pub const MAIN_ARCHIVE: u64 = 1;
    pub const FILE: u64 = 2;
    pub const SERVICE: u64 = 3;
    pub const ENCRYPTION: u64 = 4;
    pub const END_ARCHIVE: u64 = 5;

    pub const HAS_EXTRA_AREA: u64 = 0x0001;
    pub const HAS_DATA_AREA: u64 = 0x0002;
    pub const SKIP_IF_UNKNOWN: u64 = 0x0004;
    pub const SPLIT_AFTER: u64 = 0x0010;
}

mod main_flag {
    pub const VOLUME_NUMBER: u64 = 0x0002;
    pub const SOLID: u64 = 0x0004;
    /// Extra record holding the Quick Open offset.
    pub const LOCATOR_RECORD: u64 = 0x01;
    pub const LOCATOR_QUICK_OPEN: u64 = 0x01;
}

mod end_flag {
    pub const MORE_VOLUMES: u64 = 0x0001;
}

mod file_flag {
    pub const DIRECTORY: u64 = 0x0001;
    pub const TIME_PRESENT: u64 = 0x0002;
    pub const CRC32_PRESENT: u64 = 0x0004;
    pub const UNPACKED_SIZE_UNKNOWN: u64 = 0x0008;
}

/// Extra area records of a file header.
mod extra {
    pub const FILE_ENCRYPTION: u64 = 0x01;
    pub const FILE_HASH: u64 = 0x02;
    pub const FILE_TIME: u64 = 0x03;
    pub const FILE_VERSION: u64 = 0x04;
    pub const REDIRECTION: u64 = 0x05;

    pub const TIME_IS_UNIX: u64 = 0x01;
    pub const TIME_HAS_MTIME: u64 = 0x02;
    pub const TIME_HAS_CTIME: u64 = 0x04;
    pub const TIME_HAS_ATIME: u64 = 0x08;
    pub const TIME_HAS_UNIX_NS: u64 = 0x10;
}

/// The fields every block starts with, and its undecoded body.
struct RawHeader {
    /// Position of the header's CRC32 field in the stream.
    offset: u64,
    header_type: u64,
    flags: u64,
    /// Header type through the end of the extra area.
    body: Vec<u8>,
    /// Where the type-specific fields start in `body`.
    fields_start: usize,
    extra_area_size: u64,
    /// Where the data area starts in the stream (right after the header).
    data_offset: u64,
    data_area_size: u64,
}

impl RawHeader {
    fn from_body(offset: u64, header_size_vint_len: usize, body: Vec<u8>) -> RarResult<Self> {
        let mut pos = 0;
        let mut next = || {
            let (value, read) = read_vint(&body[pos..])?;
            pos += read;
            Ok::<_, RarError>(value)
        };
        let header_type = next()?;
        let flags = next()?;
        let extra_area_size = if flags & block::HAS_EXTRA_AREA != 0 {
            next()?
        } else {
            0
        };
        let data_area_size = if flags & block::HAS_DATA_AREA != 0 {
            next()?
        } else {
            0
        };
        Ok(Self {
            offset,
            header_type,
            flags,
            data_offset: offset + 4 + header_size_vint_len as u64 + body.len() as u64,
            fields_start: pos,
            extra_area_size,
            data_area_size,
            body,
        })
    }

    fn extra_area(&self) -> &[u8] {
        usize::try_from(self.extra_area_size)
            .ok()
            .and_then(|size| self.body.len().checked_sub(size))
            .map_or(&[], |start| &self.body[start..])
    }
}

/// Read the next header, or `None` at the end of the stream.
///
/// The stored CRC32 is not checked: a damaged header is still worth listing,
/// and each member's own checksum decides whether its data is usable.
fn read_raw_header<R: Read + Seek>(reader: &mut R) -> RarResult<Option<RawHeader>> {
    let offset = reader.stream_position()?;

    let mut crc = [0u8; 4];
    match reader.read_exact(&mut crc) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(RarError::Io(e)),
    }

    let (header_size, header_size_vint_len) = read_vint_from(reader)?;
    validate_header_size(offset, header_size, header_size_vint_len)?;

    let mut body = vec![0u8; header_size as usize];
    reader.read_exact(&mut body).map_err(|e| {
        if e.kind() == std::io::ErrorKind::UnexpectedEof {
            RarError::TruncatedHeader { offset }
        } else {
            RarError::Io(e)
        }
    })?;
    RawHeader::from_body(offset, header_size_vint_len, body).map(Some)
}

fn skip_data_area<R: Seek>(reader: &mut R, raw: &RawHeader) -> RarResult<()> {
    if raw.data_area_size > 0 {
        let size = i64::try_from(raw.data_area_size).map_err(|_| RarError::CorruptArchive {
            detail: format!(
                "data area size {} exceeds seekable range",
                raw.data_area_size
            ),
        })?;
        reader.seek(SeekFrom::Current(size))?;
    }
    Ok(())
}

fn validate_header_size(
    offset: u64,
    header_size: u64,
    header_size_vint_len: usize,
) -> RarResult<()> {
    if header_size == 0 {
        return Err(RarError::CorruptArchive {
            detail: format!("zero header size at offset {offset}"),
        });
    }

    if header_size_vint_len > MAX_HEADER_SIZE_VINT_BYTES {
        return Err(RarError::CorruptArchive {
            detail: format!(
                "header size vint at offset {} uses {} bytes, exceeding RAR5 maximum {}",
                offset, header_size_vint_len, MAX_HEADER_SIZE_VINT_BYTES
            ),
        });
    }

    if header_size > RAR5_MAX_HEADER_BODY {
        return Err(RarError::CorruptArchive {
            detail: format!(
                "header size {} exceeds maximum {}",
                header_size, RAR5_MAX_HEADER_BODY
            ),
        });
    }

    Ok(())
}

/// Parse all headers. The reader is positioned right after the signature.
pub fn parse_headers<R: Read + Seek>(reader: &mut R) -> RarResult<ParsedHeaders> {
    let mut result = ParsedHeaders::default();
    while let Some(raw) = read_raw_header(reader)? {
        if raw.header_type == block::END_ARCHIVE {
            result.more_volumes = parse_more_volumes(&raw);
            break;
        }
        dispatch_header(&raw, &mut result)?;
        if raw.header_type == block::MAIN_ARCHIVE
            && let Some(offset) = quick_open_offset(&raw)
            && let Some(files) = try_parse_quick_open(reader, offset)?
        {
            result.files = files.files;
            result.more_volumes = files.more_volumes;
            break;
        }
        skip_data_area(reader, &raw)?;
    }
    Ok(result)
}

/// Add what a header says to `result`. The end-of-archive header is the
/// caller's.
fn dispatch_header(raw: &RawHeader, result: &mut ParsedHeaders) -> RarResult<()> {
    match raw.header_type {
        block::MAIN_ARCHIVE => result.is_solid = parse_solid(raw)?,
        block::FILE => result.files.push(parse_file(raw)?),
        // Comments, recovery records and the like: checked, not used.
        block::SERVICE => {
            parse_file(raw)?;
        }
        // Every header after this one is encrypted.
        block::ENCRYPTION => return Err(RarError::EncryptedArchive),
        other if raw.flags & block::SKIP_IF_UNKNOWN == 0 => {
            return Err(RarError::CorruptArchive {
                detail: format!("unknown header type {other} at offset {}", raw.offset),
            });
        }
        _ => {}
    }
    Ok(())
}

fn parse_more_volumes(raw: &RawHeader) -> bool {
    let (flags, _) = read_vint_lossy(&raw.body[raw.fields_start..]);
    flags & end_flag::MORE_VOLUMES != 0
}

fn parse_solid(raw: &RawHeader) -> RarResult<bool> {
    let fields = &raw.body[raw.fields_start..];
    let (flags, read) = read_vint(fields)?;
    if flags & main_flag::VOLUME_NUMBER != 0 {
        read_vint(&fields[read..])?;
    }
    Ok(flags & main_flag::SOLID != 0)
}

/// Where the main header says the Quick Open block is.
fn quick_open_offset(raw: &RawHeader) -> Option<u64> {
    let mut found = None;
    let mut data = raw.extra_area();
    while let Some((record_type, record, rest)) = next_main_record(data) {
        if record_type == main_flag::LOCATOR_RECORD {
            let (flags, read) = read_vint_lossy(record);
            if flags & main_flag::LOCATOR_QUICK_OPEN != 0 {
                let (offset, _) = read_vint_lossy(&record[read..]);
                if offset != 0 {
                    found = raw.offset.checked_add(offset);
                }
            }
        }
        data = rest;
    }
    found
}

fn next_main_record(data: &[u8]) -> Option<(u64, &[u8], &[u8])> {
    let (size, read) = read_vint(data).ok()?;
    let data = &data[read..];
    let (record, rest) = data.split_at_checked(usize::try_from(size).ok()?)?;
    let (record_type, read) = read_vint(record).ok()?;
    Some((record_type, &record[read..], rest))
}

/// Parse a file header: flags, unpacked size, attributes, modification time
/// (uint32, flag 0x0002), CRC32 (uint32, flag 0x0004), compression info, host
/// OS, name length and name, then the extra area. Service headers share the
/// layout.
fn parse_file(raw: &RawHeader) -> RarResult<FileHeader> {
    let body = &raw.body[raw.fields_start..];
    let fields_len = usize::try_from(raw.extra_area_size)
        .ok()
        .and_then(|size| body.len().checked_sub(size))
        .ok_or(RarError::TruncatedHeader { offset: raw.offset })?;
    let mut fields = Fields(&body[..fields_len]);

    let flags = fields.vint();
    let is_directory = flags & file_flag::DIRECTORY != 0;
    let unpacked_size = fields.vint();
    let _attributes = fields.vint();
    let mtime = (flags & file_flag::TIME_PRESENT != 0)
        .then(|| UNIX_EPOCH + Duration::from_secs(fields.u32().into()));
    let crc32 = (flags & file_flag::CRC32_PRESENT != 0).then(|| fields.u32());
    let compression = decode_compression_info(fields.vint(), is_directory)?;
    let host_os = match fields.vint() {
        0 => HostOs::Windows,
        1 => HostOs::Unix,
        _ => HostOs::Other,
    };
    let name_len = fields.vint().min(MAX_PATH_SIZE) as usize;
    let name = &fields.0[..fields.0.len().min(name_len)];

    let mut header = FileHeader {
        name: decode_rar5_name(name),
        unpacked_size: (flags & file_flag::UNPACKED_SIZE_UNKNOWN == 0).then_some(unpacked_size),
        mtime,
        checksum: crc32.map(Checksum::Crc32),
        blake2sp: None,
        compression,
        host_os,
        is_directory,
        is_symlink: false,
        is_hardlink: false,
        is_file_copy: false,
        is_encrypted: false,
        split_after: raw.flags & block::SPLIT_AFTER != 0,
        data_offset: raw.data_offset,
        data_size: raw.data_area_size,
    };
    apply_extra_records(raw.extra_area(), &mut header);
    Ok(header)
}

/// Reads header fields that may be cut off; what is missing reads as 0.
struct Fields<'a>(&'a [u8]);

impl Fields<'_> {
    fn vint(&mut self) -> u64 {
        let (value, read) = read_vint_lossy(self.0);
        self.0 = &self.0[read..];
        value
    }

    fn u32(&mut self) -> u32 {
        let Some((bytes, rest)) = self.0.split_first_chunk() else {
            return 0;
        };
        self.0 = rest;
        u32::from_le_bytes(*bytes)
    }

    fn u64(&mut self) -> u64 {
        let low = self.u32();
        u64::from(low) | (u64::from(self.u32()) << 32)
    }
}

fn apply_extra_records(mut data: &[u8], header: &mut FileHeader) {
    while data.len() >= 2 {
        let (size, read) = read_vint_lossy(data);
        data = &data[read..];
        if size == 0 {
            break;
        }
        let Some((record, rest)) = usize::try_from(size)
            .ok()
            .and_then(|size| data.split_at_checked(size))
        else {
            break;
        };
        data = rest;

        let mut record = Fields(record);
        match record.vint() {
            extra::FILE_ENCRYPTION => header.is_encrypted = true,
            extra::FILE_HASH => {
                let hash_type = record.vint();
                if hash_type == 0 {
                    let mut hash = [0u8; 32];
                    let stored = &record.0[..record.0.len().min(32)];
                    hash[..stored.len()].copy_from_slice(stored);
                    header.blake2sp = Some(hash);
                }
            }
            extra::FILE_TIME => {
                if let Some(mtime) = parse_mtime(record) {
                    header.mtime = Some(mtime);
                }
            }
            extra::FILE_VERSION => {
                let _flags = record.vint();
                let version = record.vint();
                if version != 0 {
                    header.name.push(';');
                    header.name.push_str(&version.to_string());
                }
            }
            extra::REDIRECTION => {
                let kind = record.vint();
                let _flags = record.vint();
                let target_len = record.vint();
                if target_len != 0 && target_len < MAX_PATH_SIZE {
                    header.is_symlink = matches!(kind, 1..=3);
                    header.is_hardlink = kind == 4;
                    header.is_file_copy = kind == 5;
                }
            }
            _ => {}
        }
    }
}

/// The modification time of a high-precision time record. Creation and access
/// time follow it, and with Unix times the nanoseconds come after all three.
fn parse_mtime(mut record: Fields<'_>) -> Option<SystemTime> {
    if record.0.len() < 5 {
        return None;
    }
    let flags = record.vint();
    if flags & extra::TIME_HAS_MTIME == 0 {
        return None;
    }
    if flags & extra::TIME_IS_UNIX == 0 {
        return system_time_from_windows(record.u64());
    }
    let time = UNIX_EPOCH + Duration::from_secs(record.u32().into());
    if flags & extra::TIME_HAS_UNIX_NS == 0 {
        return Some(time);
    }
    for other in [extra::TIME_HAS_CTIME, extra::TIME_HAS_ATIME] {
        if flags & other != 0 {
            record.u32();
        }
    }
    let nanos = record.u32() & 0x3fff_ffff;
    Some(if nanos < 1_000_000_000 {
        time + Duration::from_nanos(nanos.into())
    } else {
        time
    })
}

fn system_time_from_windows(filetime: u64) -> Option<SystemTime> {
    const TICKS_PER_SECOND: u64 = 10_000_000;
    const UNIX_EPOCH_SECONDS: u64 = 11_644_473_600;
    let seconds = filetime / TICKS_PER_SECOND;
    let nanos = ((filetime % TICKS_PER_SECOND) * 100) as u32;

    if seconds >= UNIX_EPOCH_SECONDS {
        UNIX_EPOCH.checked_add(Duration::new(seconds - UNIX_EPOCH_SECONDS, nanos))
    } else {
        UNIX_EPOCH.checked_sub(Duration::new(UNIX_EPOCH_SECONDS - seconds, nanos))
    }
}

const RAR5_DICT_BASE: u64 = 128 * 1024;
const FCI_RAR5_COMPAT: u64 = 0x0010_0000;

fn rar5_dict_size(dict_code: u8) -> RarResult<u64> {
    RAR5_DICT_BASE
        .checked_shl(dict_code as u32)
        .ok_or_else(|| RarError::CorruptArchive {
            detail: format!("RAR5 dictionary code {dict_code} overflowed"),
        })
}

fn rar7_dict_size(raw: u64) -> RarResult<u64> {
    let dict_code = ((raw >> 10) & 0x1F) as u8;
    let fraction = (raw >> 15) & 0x1F;
    let base = rar5_dict_size(dict_code)?;
    Ok(base + (base / 32) * fraction)
}

/// Decode the bit-packed compression info:
/// - Bits 0-5: algorithm (`0 = RAR5`, `1 = RAR7`)
/// - Bit 6: solid flag
/// - Bits 7-9: method (0=store, 1-5=compression levels)
/// - Bits 10-13: RAR5 dictionary size code, bits 10-14: RAR7's
/// - Bits 15-19: RAR7 fractional dictionary size in 1/32 units
/// - Bit 20: `FCI_RAR5_COMPAT`
fn decode_compression_info(raw: u64, is_directory: bool) -> RarResult<CompressionInfo> {
    let raw_version = (raw & 0x3F) as u8; // bits 0-5
    let solid = (raw >> 6) & 1 != 0; // bit 6
    let method_code = ((raw >> 7) & 0x07) as u8; // bits 7-9

    let (version, dict_size) = match raw_version {
        0 if is_directory => (0, 0),
        0 => (0, rar5_dict_size(((raw >> 10) & 0x0F) as u8)?),
        1 if is_directory => (1, 0),
        1 => {
            let version = if raw & FCI_RAR5_COMPAT != 0 { 0 } else { 1 };
            (version, rar7_dict_size(raw)?)
        }
        other if method_code == 0 => (other, 0),
        other => {
            return Err(RarError::UnsupportedCompression {
                method: method_code,
                version: other,
            });
        }
    };
    if dict_size > RAR_UNPACK_MAX_DICT_SIZE {
        return Err(RarError::DictionaryTooLarge {
            size: dict_size,
            max: RAR_UNPACK_MAX_DICT_SIZE,
        });
    }

    Ok(CompressionInfo {
        format: ArchiveFormat::Rar5,
        version,
        solid,
        method: CompressionMethod::from_code(method_code),
        dict_size,
    })
}

/// Decode RAR5 UTF-8 text with the archive format's lenient header rules.
///
/// The legacy decoder behavior validates only continuation-byte shapes, so
/// overlong sequences are decoded instead of rejected. Header readers keep the
/// decoded prefix before the first malformed byte and stop at the first NUL byte.
pub(crate) fn decode_utf8_prefix_until_nul(bytes: &[u8]) -> String {
    let mut decoded = String::new();
    let mut pos = 0usize;

    while let Some(&first) = bytes.get(pos) {
        if first == 0 {
            break;
        }
        pos += 1;

        let scalar = if first < 0x80 {
            u32::from(first)
        } else if first >> 5 == 0b110 {
            let Some(&b1) = bytes.get(pos) else {
                break;
            };
            if b1 & 0xc0 != 0x80 {
                break;
            }
            pos += 1;
            (u32::from(first & 0x1f) << 6) | u32::from(b1 & 0x3f)
        } else if first >> 4 == 0b1110 {
            let (Some(&b1), Some(&b2)) = (bytes.get(pos), bytes.get(pos + 1)) else {
                break;
            };
            if b1 & 0xc0 != 0x80 || b2 & 0xc0 != 0x80 {
                break;
            }
            pos += 2;
            (u32::from(first & 0x0f) << 12) | (u32::from(b1 & 0x3f) << 6) | u32::from(b2 & 0x3f)
        } else if first >> 3 == 0b11110 {
            let (Some(&b1), Some(&b2), Some(&b3)) =
                (bytes.get(pos), bytes.get(pos + 1), bytes.get(pos + 2))
            else {
                break;
            };
            if b1 & 0xc0 != 0x80 || b2 & 0xc0 != 0x80 || b3 & 0xc0 != 0x80 {
                break;
            }
            pos += 3;
            (u32::from(first & 0x07) << 18)
                | (u32::from(b1 & 0x3f) << 12)
                | (u32::from(b2 & 0x3f) << 6)
                | u32::from(b3 & 0x3f)
        } else {
            break;
        };

        if scalar > 0x10ffff {
            continue;
        }
        let ch = if (0xd800..=0xdfff).contains(&scalar) {
            char::REPLACEMENT_CHARACTER
        } else {
            let Some(ch) = char::from_u32(scalar) else {
                continue;
            };
            ch
        };
        decoded.push(ch);
    }

    decoded
}

fn decode_rar5_name(name_bytes: &[u8]) -> String {
    let decoded = decode_utf8_prefix_until_nul(name_bytes);
    repair_private_use_utf8_name(&decoded).unwrap_or(decoded)
}

fn repair_private_use_utf8_name(name: &str) -> Option<String> {
    let marker = name.find('\u{fffe}')?;
    let prefix = &name[..marker];
    let suffix = &name[marker + '\u{fffe}'.len_utf8()..];

    let mut repaired_bytes = Vec::with_capacity(suffix.len());
    let mut saw_encoded_byte = false;

    for ch in suffix.chars() {
        let scalar = ch as u32;
        if let Some(byte) = scalar.checked_sub(0xE000).filter(|value| *value <= 0xFF) {
            repaired_bytes.push(byte as u8);
            saw_encoded_byte = true;
        } else if ch.is_ascii() {
            repaired_bytes.push(ch as u8);
        } else {
            return None;
        }
    }

    if !saw_encoded_byte {
        return None;
    }

    String::from_utf8(repaired_bytes)
        .ok()
        .map(|decoded| format!("{prefix}{decoded}"))
}

/// Read the member list from the Quick Open block, which holds a copy of every
/// header, instead of seeking past each member's data. `None` when the block
/// is unusable; the reader is then back where it was.
fn try_parse_quick_open<R: Read + Seek>(
    reader: &mut R,
    offset: u64,
) -> RarResult<Option<ParsedHeaders>> {
    let restore_pos = reader.stream_position()?;
    let attempt = parse_quick_open(reader, offset);
    reader.seek(SeekFrom::Start(restore_pos))?;
    Ok(attempt.ok().flatten())
}

fn parse_quick_open<R: Read + Seek>(
    reader: &mut R,
    offset: u64,
) -> RarResult<Option<ParsedHeaders>> {
    reader.seek(SeekFrom::Start(offset))?;
    let Some(quick_open) = read_raw_header(reader)? else {
        return Ok(None);
    };
    if quick_open.header_type != block::SERVICE {
        return Ok(None);
    }
    let service = parse_file(&quick_open)?;
    if service.name != "QO"
        || service.compression.method != CompressionMethod::Store
        || service.is_encrypted
    {
        return Ok(None);
    }

    let mut remaining = service.unpacked_size.unwrap_or(quick_open.data_area_size);
    let mut result = ParsedHeaders::default();
    while let Some(raw) = read_quick_open_record(reader, &mut remaining, quick_open.offset)? {
        if raw.header_type == block::END_ARCHIVE {
            result.more_volumes = parse_more_volumes(&raw);
            return Ok(Some(result));
        }
        dispatch_header(&raw, &mut result)?;
    }
    Ok(None)
}

fn read_quick_open_record<R: Read>(
    reader: &mut R,
    remaining: &mut u64,
    qopen_header_offset: u64,
) -> RarResult<Option<RawHeader>> {
    if *remaining == 0 {
        return Ok(None);
    }
    if *remaining < 5 {
        return Err(RarError::CorruptArchive {
            detail: "RAR5 QuickOpen record is too short".into(),
        });
    }

    let mut stored_crc_bytes = [0u8; 4];
    read_quick_open_exact(reader, remaining, &mut stored_crc_bytes)?;
    let stored_crc = u32::from_le_bytes(stored_crc_bytes);
    let size_vint = read_quick_open_vint(reader, remaining)?;
    let (body_size, body_size_vint_len) = read_vint(&size_vint)?;
    if body_size_vint_len != size_vint.len() || body_size == 0 {
        return Err(RarError::CorruptArchive {
            detail: "RAR5 QuickOpen record has invalid body size".into(),
        });
    }
    validate_header_size(qopen_header_offset, body_size, body_size_vint_len)?;
    if body_size > RAR5_MAX_HEADER_BODY {
        return Err(RarError::CorruptArchive {
            detail: format!(
                "RAR5 QuickOpen record body size {} exceeds maximum {}",
                body_size, RAR5_MAX_HEADER_BODY
            ),
        });
    }
    if body_size > *remaining {
        return Err(RarError::CorruptArchive {
            detail: format!(
                "RAR5 QuickOpen record body size {} exceeds remaining payload {}",
                body_size, *remaining
            ),
        });
    }

    let body_len = usize::try_from(body_size).map_err(|_| RarError::CorruptArchive {
        detail: format!("RAR5 QuickOpen record body size {body_size} does not fit in memory"),
    })?;
    let mut body = vec![0u8; body_len];
    read_quick_open_exact(reader, remaining, &mut body)?;

    let computed_crc = {
        let mut hasher = crc32fast::Hasher::new();
        hasher.update(&size_vint);
        hasher.update(&body);
        hasher.finalize()
    };
    if computed_crc != stored_crc {
        return Err(RarError::HeaderCrcMismatch {
            expected: stored_crc,
            actual: computed_crc,
        });
    }

    let mut pos = 0usize;
    let (_flags, read) = read_vint(body.get(pos..).unwrap_or(&[]))?;
    pos += read;
    let (offset_from_qopen, read) = read_vint(body.get(pos..).unwrap_or(&[]))?;
    pos += read;
    let (cached_header_size, read) = read_vint(body.get(pos..).unwrap_or(&[]))?;
    pos += read;

    if cached_header_size > RAR5_MAX_HEADER_BODY {
        return Err(RarError::CorruptArchive {
            detail: format!(
                "RAR5 QuickOpen cached header size {} exceeds maximum {}",
                cached_header_size, RAR5_MAX_HEADER_BODY
            ),
        });
    }
    let cached_len = usize::try_from(cached_header_size).map_err(|_| RarError::CorruptArchive {
        detail: format!(
            "RAR5 QuickOpen cached header size {cached_header_size} does not fit in memory"
        ),
    })?;
    let cached_end = pos
        .checked_add(cached_len)
        .ok_or_else(|| RarError::CorruptArchive {
            detail: "RAR5 QuickOpen cached header length overflowed".into(),
        })?;
    if cached_end > body.len() {
        return Err(RarError::CorruptArchive {
            detail: "RAR5 QuickOpen cached header extends beyond record body".into(),
        });
    }

    let original_offset = qopen_header_offset
        .checked_sub(offset_from_qopen)
        .ok_or_else(|| RarError::CorruptArchive {
            detail: format!(
                "RAR5 QuickOpen offset {} exceeds QOpen header offset {}",
                offset_from_qopen, qopen_header_offset
            ),
        })?;
    parse_quick_open_cached_header(&body[pos..cached_end], original_offset).map(Some)
}

fn read_quick_open_exact<R: Read>(
    reader: &mut R,
    remaining: &mut u64,
    buf: &mut [u8],
) -> RarResult<()> {
    let len = u64::try_from(buf.len()).map_err(|_| RarError::CorruptArchive {
        detail: "RAR5 QuickOpen read length does not fit in u64".into(),
    })?;
    if len > *remaining {
        return Err(RarError::CorruptArchive {
            detail: "RAR5 QuickOpen record exceeds service payload".into(),
        });
    }
    reader.read_exact(buf).map_err(|error| {
        if error.kind() == std::io::ErrorKind::UnexpectedEof {
            RarError::CorruptArchive {
                detail: "truncated RAR5 QuickOpen payload".into(),
            }
        } else {
            RarError::Io(error)
        }
    })?;
    *remaining -= len;
    Ok(())
}

fn read_quick_open_vint<R: Read>(reader: &mut R, remaining: &mut u64) -> RarResult<Vec<u8>> {
    let mut bytes = Vec::with_capacity(10);
    loop {
        if *remaining == 0 || bytes.len() >= 10 {
            return Err(RarError::CorruptArchive {
                detail: "truncated RAR5 QuickOpen vint".into(),
            });
        }
        let mut byte = [0u8; 1];
        read_quick_open_exact(reader, remaining, &mut byte)?;
        bytes.push(byte[0]);
        if byte[0] & 0x80 == 0 {
            return Ok(bytes);
        }
    }
}

fn parse_quick_open_cached_header(bytes: &[u8], offset: u64) -> RarResult<RawHeader> {
    if bytes.len() < 5 {
        return Err(RarError::CorruptArchive {
            detail: "RAR5 QuickOpen cached header is too short".into(),
        });
    }
    let (header_size, header_size_vint_len) = read_vint(&bytes[4..])?;
    validate_header_size(offset, header_size, header_size_vint_len)?;
    let body = &bytes[4 + header_size_vint_len..];
    if body.len() as u64 != header_size {
        return Err(RarError::CorruptArchive {
            detail: "RAR5 QuickOpen cached header size does not match record payload".into(),
        });
    }
    RawHeader::from_body(offset, header_size_vint_len, body.to_vec())
}
