//! RAR4 and RAR 1.4 header parsing.
//!
//! RAR4 uses a completely different format from RAR5: fixed-size
//! little-endian fields instead of vints. Each header starts with:
//! - CRC16 (2 bytes): CRC of header data starting from header_type
//! - Header type (1 byte)
//! - Flags (2 bytes)
//! - Header size (2 bytes): total header size including these 7 bytes
//! - Optional: data size (4 bytes) if HAS_DATA flag set
//!
//! Reference: RAR 4.x technical note, libarchive (BSD).

use std::io::{Read, Seek, SeekFrom};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crate::error::{RarError, RarResult};
use crate::limits::MAX_HEADERS_PER_VOLUME;
use crate::types::{
    ArchiveFormat, Checksum, CompressionInfo, CompressionMethod, FileHeader, HostOs, ParsedHeaders,
};

/// Minimum header size: CRC(2) + type(1) + flags(2) + size(2) = 7 bytes.
const MIN_HEADER_SIZE: usize = 7;
/// Size of a RAR 1.4 file header without its name.
const RAR14_FILE_HEADER_SIZE: usize = 21;

mod header_type {
    pub const MARK: u8 = 0x72;
    pub const ARCHIVE: u8 = 0x73;
    pub const FILE: u8 = 0x74;
    pub const COMMENT: u8 = 0x75;
    /// Same layout as a file header: comments, NTFS streams and the like.
    pub const SERVICE: u8 = 0x7a;
    pub const END_ARCHIVE: u8 = 0x7b;
}

mod header_flag {
    pub const HAS_DATA: u16 = 0x8000;
    pub const SKIP_IF_UNKNOWN: u16 = 0x4000;
}

mod archive_flag {
    pub const SOLID: u16 = 0x0008;
    pub const ENCRYPTED_HEADERS: u16 = 0x0080;
}

mod end_flag {
    pub const NEXT_VOLUME: u16 = 0x0001;
}

mod file_flag {
    pub const SPLIT_AFTER: u16 = 0x0002;
    pub const ENCRYPTED: u16 = 0x0004;
    /// Uses previous files' data for the dictionary.
    pub const SOLID: u16 = 0x0010;
    /// Dictionary-size bits; all set marks a directory.
    pub const WINDOW_MASK: u16 = 0x00e0;
    /// The high halves of 64-bit sizes are present.
    pub const LARGE: u16 = 0x0100;
    pub const UNICODE: u16 = 0x0200;
    /// An 8-byte encryption salt follows the name.
    pub const SALT: u16 = 0x0400;
    pub const EXT_TIME: u16 = 0x1000;
}

/// Reads header fields that may be cut off; what is missing reads as 0.
struct Fields<'a>(&'a [u8]);

impl<'a> Fields<'a> {
    fn array<const N: usize>(&mut self) -> [u8; N] {
        let Some((bytes, rest)) = self.0.split_first_chunk() else {
            return [0; N];
        };
        self.0 = rest;
        *bytes
    }

    fn u8(&mut self) -> u8 {
        self.array::<1>()[0]
    }

    fn u16(&mut self) -> u16 {
        u16::from_le_bytes(self.array())
    }

    fn u32(&mut self) -> u32 {
        u32::from_le_bytes(self.array())
    }

    fn take(&mut self, len: usize) -> &'a [u8] {
        let (bytes, rest) = self.0.split_at(len.min(self.0.len()));
        self.0 = rest;
        bytes
    }
}

struct RawHeader {
    header_type: u8,
    flags: u16,
    /// The whole header, from its CRC on.
    data: Vec<u8>,
    /// Where the data area starts in the stream (right after the header).
    data_offset: u64,
    /// Size of the data area following the header (0 if none).
    data_area_size: u64,
}

/// Read one header, or `None` at the end of the stream.
///
/// The stored CRC16 is not checked: a damaged header is still worth listing,
/// and each member's own checksum decides whether its data is usable.
fn read_raw_header<R: Read + Seek>(reader: &mut R) -> RarResult<Option<RawHeader>> {
    let offset = reader.stream_position()?;

    let mut start = [0u8; MIN_HEADER_SIZE];
    match reader.read_exact(&mut start[..1]) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(RarError::Io(e)),
    }
    // EOF after a header has started is corruption, not a clean boundary.
    reader.read_exact(&mut start[1..])?;

    let flags = u16::from_le_bytes([start[3], start[4]]);
    let header_size = u16::from_le_bytes([start[5], start[6]]);
    if usize::from(header_size) < MIN_HEADER_SIZE {
        return Err(RarError::CorruptArchive {
            detail: format!(
                "RAR4 header size {header_size} is less than minimum {MIN_HEADER_SIZE}"
            ),
        });
    }

    let mut data = vec![0u8; usize::from(header_size)];
    data[..MIN_HEADER_SIZE].copy_from_slice(&start);
    reader.read_exact(&mut data[MIN_HEADER_SIZE..])?;

    let data_area_size = if flags & header_flag::HAS_DATA != 0 {
        Fields(&data[MIN_HEADER_SIZE..]).u32()
    } else {
        0
    };
    Ok(Some(RawHeader {
        header_type: start[2],
        flags,
        data,
        data_offset: offset + u64::from(header_size),
        data_area_size: data_area_size.into(),
    }))
}

/// Seek `bytes` forward from the current position.
///
/// Packed sizes are untrusted 64-bit header fields and `SeekFrom::Current`
/// takes an `i64`, so a cast could turn a skip into a rewind and the walk would
/// never end. The absolute target only ever moves forward.
fn skip_forward<R: Seek>(reader: &mut R, bytes: u64) -> RarResult<()> {
    if bytes == 0 {
        return Ok(());
    }
    let pos = reader.stream_position()?;
    let target = pos
        .checked_add(bytes)
        .filter(|target| *target <= i64::MAX as u64)
        .ok_or_else(|| RarError::CorruptArchive {
            detail: format!(
                "RAR4 header at offset {pos} declares a {bytes}-byte data area, past the end of the seekable range"
            ),
        })?;
    reader.seek(SeekFrom::Start(target))?;
    Ok(())
}

/// Keeps the header walk finite and inside the archive.
struct Walk {
    headers: usize,
    stream_len: u64,
}

impl Walk {
    fn new<R: Seek>(reader: &mut R) -> RarResult<Self> {
        let position = reader.stream_position()?;
        let stream_len = reader.seek(SeekFrom::End(0))?;
        reader.seek(SeekFrom::Start(position))?;
        Ok(Self {
            headers: 0,
            stream_len,
        })
    }

    fn count_header(&mut self) -> RarResult<()> {
        self.headers += 1;
        if self.headers > MAX_HEADERS_PER_VOLUME {
            return Err(RarError::ResourceLimit {
                detail: format!("RAR4 volume declares more than {MAX_HEADERS_PER_VOLUME} headers"),
            });
        }
        Ok(())
    }

    /// Move past a member's packed data, which has to end inside the archive
    /// unless it continues in the next volume. The decoder sizes its work from
    /// the header, so a tiny file declaring gigabytes is refused here.
    fn skip_member_data<R: Seek>(&self, reader: &mut R, file: &FileHeader) -> RarResult<()> {
        let fits = file
            .data_offset
            .checked_add(file.data_size)
            .is_some_and(|end| end <= self.stream_len);
        if !fits && !file.split_after {
            return Err(RarError::CorruptArchive {
                detail: format!(
                    "RAR4 member {:?} at offset {} declares {} packed bytes, \
                     past the {} bytes in this volume",
                    file.name, file.data_offset, file.data_size, self.stream_len
                ),
            });
        }
        skip_forward(reader, file.data_size)
    }
}

/// Parse all RAR4 headers. The reader is positioned right after the signature.
pub fn parse_headers<R: Read + Seek>(reader: &mut R) -> RarResult<ParsedHeaders> {
    let mut is_solid = None;
    let mut more_volumes = false;
    let mut files = Vec::new();
    let mut walk = Walk::new(reader)?;
    while let Some(raw) = read_raw_header(reader)? {
        walk.count_header()?;
        match raw.header_type {
            header_type::ARCHIVE => {
                if raw.flags & archive_flag::ENCRYPTED_HEADERS != 0 {
                    return Err(RarError::EncryptedArchive);
                }
                is_solid = Some(raw.flags & archive_flag::SOLID != 0);
            }
            header_type::FILE => {
                let file = parse_file(&raw);
                walk.skip_member_data(reader, &file)?;
                files.push(file);
                continue;
            }
            // Same layout as a file, whose sizes may be 64-bit.
            header_type::SERVICE => {
                walk.skip_member_data(reader, &parse_file(&raw))?;
                continue;
            }
            header_type::END_ARCHIVE => {
                more_volumes = raw.flags & end_flag::NEXT_VOLUME != 0;
                break;
            }
            // The signature again, comments, recovery records, old services.
            header_type::MARK | header_type::COMMENT..header_type::SERVICE => {}
            other if raw.flags & header_flag::SKIP_IF_UNKNOWN == 0 => {
                return Err(RarError::CorruptArchive {
                    detail: format!("RAR4 unknown required header type {other:#04x}"),
                });
            }
            _ => {}
        }
        skip_forward(reader, raw.data_area_size)?;
    }

    let is_solid = is_solid.ok_or_else(|| RarError::CorruptArchive {
        detail: "RAR4 archive missing archive header".into(),
    })?;
    if is_solid {
        mark_old_files_solid(&mut files);
    }
    Ok(ParsedHeaders {
        is_solid,
        more_volumes,
        files,
    })
}

/// RAR 1.3 through RAR 1.5 use the archive-level solid flag because those
/// formats do not reliably store a per-file solid bit.
fn mark_old_files_solid(files: &mut [FileHeader]) {
    for file in files {
        file.compression.solid |= file.compression.version <= 15;
    }
}

/// Parse a RAR4 file or service header.
fn parse_file(raw: &RawHeader) -> FileHeader {
    let mut fields = Fields(&raw.data[MIN_HEADER_SIZE..]);
    let packed_low = fields.u32();
    let unpacked_low = fields.u32();
    let host_os = match fields.u8() {
        2 => HostOs::Windows,
        3 => HostOs::Unix,
        _ => HostOs::Other,
    };
    let crc32 = fields.u32();
    let dos_time = fields.u32();
    let unpack_version = fields.u8();
    let method = fields.u8();
    let name_len = usize::from(fields.u16());
    let attributes = fields.u32();

    let mut data_size = u64::from(packed_low);
    let mut unpacked_size = u64::from(unpacked_low);
    let size_unknown = if raw.flags & file_flag::LARGE != 0 {
        data_size |= u64::from(fields.u32()) << 32;
        unpacked_size |= u64::from(fields.u32()) << 32;
        unpacked_size == u64::MAX
    } else {
        unpacked_low == u32::MAX
    };

    let name = fields.take(name_len);
    let name = if raw.flags & file_flag::UNICODE != 0 {
        decode_rar4_unicode_name(name)
    } else {
        decode_rar4_c_string_name(name)
    };
    if raw.flags & file_flag::SALT != 0 {
        fields.take(8);
    }
    let mut mtime = dos_datetime_to_system_time(dos_time);
    if raw.flags & file_flag::EXT_TIME != 0 {
        mtime = mtime.map(|time| add_extended_time(time, fields));
    }

    // Modern headers mark directories in the dictionary bits, older ones in
    // the host-specific attributes.
    let is_directory = raw.flags & file_flag::WINDOW_MASK == file_flag::WINDOW_MASK
        || (unpack_version < 20 && attributes & 0x10 != 0);
    let dict_size = if is_directory {
        0
    } else {
        0x1_0000u64 << ((raw.flags & file_flag::WINDOW_MASK) >> 5)
    };

    FileHeader {
        name,
        unpacked_size: (!size_unknown).then_some(unpacked_size),
        mtime,
        checksum: Some(Checksum::Crc32(crc32)),
        blake2sp: None,
        compression: CompressionInfo {
            format: ArchiveFormat::Rar4,
            version: unpack_version,
            solid: raw.header_type == header_type::FILE && raw.flags & file_flag::SOLID != 0,
            method: method_from_byte(method),
            dict_size,
        },
        host_os,
        is_directory,
        is_symlink: host_os == HostOs::Unix && attributes & 0xF000 == 0xA000,
        is_hardlink: false,
        is_file_copy: false,
        is_encrypted: raw.flags & file_flag::ENCRYPTED != 0,
        split_after: raw.flags & file_flag::SPLIT_AFTER != 0,
        data_offset: raw.data_offset,
        data_size,
    }
}

/// Methods are stored as `0x30` (store) through `0x35` (best).
fn method_from_byte(byte: u8) -> CompressionMethod {
    match byte {
        0x30..=0x35 => CompressionMethod::from_code(byte - 0x30),
        other => CompressionMethod::Unknown(other),
    }
}

/// Add the part of the modification time that the 2-second DOS time lacks.
fn add_extended_time(mut time: SystemTime, mut fields: Fields<'_>) -> SystemTime {
    let mode = fields.u16() >> 12;
    if mode & 8 != 0 {
        if mode & 4 != 0 {
            time += Duration::from_secs(1);
        }
        let count = mode & 3;
        let mut hundred_ns = 0u32;
        for byte in 0..count {
            hundred_ns |= u32::from(fields.u8()) << ((byte + 3 - count) * 8);
        }
        time += Duration::from_nanos(u64::from(hundred_ns) * 100);
    }
    time
}

/// Parse all RAR 1.4 headers. The reader is positioned at the `RE~^` marker,
/// which is part of the main header: marker, header size (u16), flags (u8).
pub fn parse_rar14_headers<R: Read + Seek>(reader: &mut R) -> RarResult<ParsedHeaders> {
    let mut main = [0u8; 7];
    reader.read_exact(&mut main).map_err(|e| {
        if e.kind() == std::io::ErrorKind::UnexpectedEof {
            RarError::InvalidSignature
        } else {
            RarError::Io(e)
        }
    })?;
    let main_size = u16::from_le_bytes([main[4], main[5]]);
    let comment_size = main_size
        .checked_sub(7)
        .ok_or_else(|| RarError::CorruptArchive {
            detail: format!("RAR14 main header size {main_size} is less than 7"),
        })?;
    let is_solid = u16::from(main[6]) & archive_flag::SOLID != 0;
    skip_forward(reader, comment_size.into())?;

    let mut files = Vec::new();
    let mut walk = Walk::new(reader)?;
    loop {
        let offset = reader.stream_position()?;
        let mut header = vec![0u8; RAR14_FILE_HEADER_SIZE];
        match reader.read_exact(&mut header) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => break,
            Err(e) => return Err(RarError::Io(e)),
        }
        let header_size = u16::from_le_bytes([header[10], header[11]]);
        if usize::from(header_size) < RAR14_FILE_HEADER_SIZE {
            return Err(RarError::CorruptArchive {
                detail: format!("RAR14 file header size {header_size} is less than 21"),
            });
        }
        header.resize(header_size.into(), 0);
        reader
            .read_exact(&mut header[RAR14_FILE_HEADER_SIZE..])
            .map_err(|e| {
                if e.kind() == std::io::ErrorKind::UnexpectedEof {
                    RarError::TruncatedHeader { offset }
                } else {
                    RarError::Io(e)
                }
            })?;
        let file = parse_rar14_file(&header, offset)?;
        walk.count_header()?;
        walk.skip_member_data(reader, &file)?;
        files.push(file);
    }
    if is_solid {
        mark_old_files_solid(&mut files);
    }
    Ok(ParsedHeaders {
        is_solid,
        more_volumes: false,
        files,
    })
}

fn parse_rar14_file(header: &[u8], offset: u64) -> RarResult<FileHeader> {
    let mut fields = Fields(header);
    let data_size = fields.u32().into();
    let unpacked_size = fields.u32().into();
    let checksum = fields.u16();
    let _header_size = fields.u16();
    let dos_time = fields.u32();
    let attributes = fields.u8();
    let flags = u16::from(fields.u8());
    let version = if fields.u8() == 2 { 13 } else { 10 };
    let name_len = usize::from(fields.u8());
    let method = fields.u8();
    if fields.0.len() < name_len {
        return Err(RarError::TruncatedHeader { offset });
    }
    Ok(FileHeader {
        name: decode_rar4_c_string_name(fields.take(name_len)),
        unpacked_size: Some(unpacked_size),
        mtime: dos_datetime_to_system_time(dos_time),
        checksum: Some(Checksum::Rar14(checksum)),
        blake2sp: None,
        compression: CompressionInfo {
            format: ArchiveFormat::Rar14,
            version,
            solid: false,
            method: method_from_byte(method),
            dict_size: 0x10000,
        },
        host_os: HostOs::Other,
        is_directory: attributes & 0x10 != 0,
        is_symlink: false,
        is_hardlink: false,
        is_file_copy: false,
        is_encrypted: flags & file_flag::ENCRYPTED != 0,
        split_after: flags & file_flag::SPLIT_AFTER != 0,
        data_offset: offset + header.len() as u64,
        data_size,
    })
}

/// Legacy checksum for RAR 1.4 archives.
pub(crate) fn checksum14_update(mut crc: u16, data: &[u8]) -> u16 {
    for &byte in data {
        crc = crc.wrapping_add(u16::from(byte));
        crc = crc.rotate_left(1);
    }
    crc
}

/// Decode a RAR4 unicode filename.
///
/// RAR4 unicode encoding: the buffer contains the ASCII name followed by a
/// null byte, then a compact unicode encoding. If there's no null byte,
/// the whole thing is just ASCII/OEM.
fn decode_rar4_unicode_name(data: &[u8]) -> String {
    // Find the null separator between ASCII and unicode portions.
    let null_pos = data.iter().position(|&b| b == 0);

    let Some(null_pos) = null_pos else {
        return decode_rar4_plain_name(data);
    };

    let ascii_name = &data[..null_pos];
    let unicode_data = &data[null_pos + 1..];

    if unicode_data.is_empty() {
        return decode_rar4_plain_name(ascii_name);
    }

    let mut enc_pos = 0usize;
    let mut dec_pos = 0usize;
    let high_byte = unicode_data.get(enc_pos).copied().unwrap_or(0);
    enc_pos = enc_pos.saturating_add(1);

    let mut flags = 0u8;
    let mut flag_bits = 0u8;
    let mut result = Vec::with_capacity(ascii_name.len());

    while enc_pos < unicode_data.len() {
        if flag_bits == 0 {
            flags = unicode_data[enc_pos];
            enc_pos += 1;
            flag_bits = 8;
            if enc_pos > unicode_data.len() {
                break;
            }
        }

        match flags >> 6 {
            0 => {
                if enc_pos >= unicode_data.len() {
                    break;
                }
                result.resize(dec_pos + 1, 0);
                result[dec_pos] = unicode_data[enc_pos] as u16;
                enc_pos += 1;
                dec_pos += 1;
            }
            1 => {
                if enc_pos >= unicode_data.len() {
                    break;
                }
                result.resize(dec_pos + 1, 0);
                result[dec_pos] = unicode_data[enc_pos] as u16 | ((high_byte as u16) << 8);
                enc_pos += 1;
                dec_pos += 1;
            }
            2 => {
                if enc_pos + 1 >= unicode_data.len() {
                    break;
                }
                result.resize(dec_pos + 1, 0);
                result[dec_pos] =
                    unicode_data[enc_pos] as u16 | ((unicode_data[enc_pos + 1] as u16) << 8);
                enc_pos += 2;
                dec_pos += 1;
            }
            3 => {
                if enc_pos >= unicode_data.len() {
                    break;
                }
                let mut length = unicode_data[enc_pos];
                enc_pos += 1;

                if (length & 0x80) != 0 {
                    if enc_pos >= unicode_data.len() {
                        break;
                    }
                    let correction = unicode_data[enc_pos];
                    enc_pos += 1;
                    for _ in 0..(((length & 0x7F) as usize) + 2) {
                        if dec_pos >= ascii_name.len() {
                            break;
                        }
                        result.resize(dec_pos + 1, 0);
                        result[dec_pos] = (((ascii_name[dec_pos] as u16)
                            .wrapping_add(correction as u16))
                            & 0x00FF)
                            | ((high_byte as u16) << 8);
                        dec_pos += 1;
                    }
                } else {
                    length = length.saturating_add(2);
                    for _ in 0..length {
                        if dec_pos >= ascii_name.len() {
                            break;
                        }
                        result.resize(dec_pos + 1, 0);
                        result[dec_pos] = ascii_name[dec_pos] as u16;
                        dec_pos += 1;
                    }
                }
            }
            _ => unreachable!(),
        }

        flags <<= 2;
        flag_bits -= 2;
    }

    if result.is_empty() {
        return decode_rar4_plain_name(ascii_name);
    }

    if let Some(zero_pos) = result.iter().position(|unit| *unit == 0) {
        result.truncate(zero_pos);
    }

    String::from_utf16_lossy(&result)
}

fn decode_rar4_c_string_name(data: &[u8]) -> String {
    let nul_end = data
        .iter()
        .position(|byte| *byte == 0)
        .unwrap_or(data.len());
    decode_rar4_plain_name(&data[..nul_end])
}

fn decode_rar4_plain_name(data: &[u8]) -> String {
    crate::rar5::decode_utf8_prefix_until_nul(data)
}

/// Convert a DOS date/time u32 to SystemTime.
fn dos_datetime_to_system_time(dos_dt: u32) -> Option<SystemTime> {
    let time_part = (dos_dt & 0xFFFF) as u16;
    let date_part = (dos_dt >> 16) as u16;

    let second = ((time_part & 0x1F) * 2) as u32;
    let minute = ((time_part >> 5) & 0x3F) as u32;
    let hour = ((time_part >> 11) & 0x1F) as u32;

    let day = (date_part & 0x1F) as u32;
    let month = ((date_part >> 5) & 0x0F) as u32;
    let year = ((date_part >> 9) & 0x7F) as u32 + 1980;

    if day == 0 || month == 0 || month > 12 || hour > 23 || minute > 59 || second > 59 {
        return None;
    }

    local_datetime_to_system_time(year, month, day, hour, minute, second)
}

#[cfg(all(target_arch = "wasm32", target_os = "unknown"))]
fn local_datetime_to_system_time(
    year: u32,
    month: u32,
    day: u32,
    hour: u32,
    minute: u32,
    second: u32,
) -> Option<SystemTime> {
    // DOS timestamps are local wall time. Use the browser's timezone and DST
    // rules, matching native mktime rather than interpreting them as UTC.
    let millis = js_sys::Date::new_with_year_month_day_hr_min_sec(
        year,
        month as i32 - 1,
        day as i32,
        hour as i32,
        minute as i32,
        second as i32,
    )
    .get_time();
    if !millis.is_finite() || millis < 0.0 {
        return None;
    }
    Some(UNIX_EPOCH + Duration::from_millis(millis as u64))
}

#[cfg(windows)]
fn local_datetime_to_system_time(
    year: u32,
    month: u32,
    day: u32,
    hour: u32,
    minute: u32,
    second: u32,
) -> Option<SystemTime> {
    #[repr(C)]
    #[derive(Default)]
    struct SystemTimeParts {
        year: u16,
        month: u16,
        day_of_week: u16,
        day: u16,
        hour: u16,
        minute: u16,
        second: u16,
        milliseconds: u16,
    }
    #[repr(C)]
    #[derive(Default)]
    struct FileTime {
        low: u32,
        high: u32,
    }
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn TzSpecificLocalTimeToSystemTime(
            time_zone: *const std::ffi::c_void,
            local: *const SystemTimeParts,
            utc: *mut SystemTimeParts,
        ) -> i32;
        fn SystemTimeToFileTime(time: *const SystemTimeParts, file_time: *mut FileTime) -> i32;
    }

    let local = SystemTimeParts {
        year: year as u16,
        month: month as u16,
        day: day as u16,
        hour: hour as u16,
        minute: minute as u16,
        second: second as u16,
        ..Default::default()
    };
    let mut utc = SystemTimeParts::default();
    let mut file_time = FileTime::default();
    // SAFETY: the structs match SYSTEMTIME and FILETIME, every pointer is to a
    // live local, and a null time zone means the current one.
    let converted = unsafe {
        TzSpecificLocalTimeToSystemTime(std::ptr::null(), &local, &mut utc) != 0
            && SystemTimeToFileTime(&utc, &mut file_time) != 0
    };
    if !converted {
        return None;
    }

    const UNIX_EPOCH_AS_WINDOWS_TICKS: u64 = 116_444_736_000_000_000;
    const TICKS_PER_SECOND: u64 = 10_000_000;
    let ticks = (u64::from(file_time.high) << 32) | u64::from(file_time.low);
    let unix_ticks = ticks.checked_sub(UNIX_EPOCH_AS_WINDOWS_TICKS)?;
    Some(
        UNIX_EPOCH
            + Duration::from_secs(unix_ticks / TICKS_PER_SECOND)
            + Duration::from_nanos(unix_ticks % TICKS_PER_SECOND * 100),
    )
}
