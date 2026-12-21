use std::time::SystemTime;

/// The RAR archive format version.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ArchiveFormat {
    Rar14,
    Rar4,
    Rar5,
}

impl ArchiveFormat {
    pub fn is_rar4_family(self) -> bool {
        matches!(self, Self::Rar14 | Self::Rar4)
    }
}

/// Host operating system that created the archive.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostOs {
    Windows,
    Unix,
    Other,
}

/// The checksum of a member's unpacked data that its file header states.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Checksum {
    /// RAR 1.4 stores a 16-bit rotating sum, not a CRC.
    Rar14(u16),
    Crc32(u32),
}

/// A file header of any format, as the extraction code needs it.
#[derive(Debug, Clone)]
pub struct FileHeader {
    /// The name as stored, before [`crate::path::sanitize_member_path`].
    pub name: String,
    /// `None` when the archive does not state it.
    pub unpacked_size: Option<u64>,
    pub mtime: Option<SystemTime>,
    pub checksum: Option<Checksum>,
    pub blake2sp: Option<[u8; 32]>,
    pub compression: CompressionInfo,
    pub host_os: HostOs,
    pub is_directory: bool,
    pub is_symlink: bool,
    pub is_hardlink: bool,
    pub is_file_copy: bool,
    pub is_encrypted: bool,
    /// The member's data continues in the next volume.
    pub split_after: bool,
    /// Where the packed data starts, and its size in this volume.
    pub data_offset: u64,
    pub data_size: u64,
}

/// The headers of one archive.
#[derive(Debug, Default)]
pub struct ParsedHeaders {
    pub is_solid: bool,
    pub more_volumes: bool,
    pub files: Vec<FileHeader>,
}

/// Compression method used for a file entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CompressionMethod {
    /// No compression (store / method 0).
    Store,
    /// Fastest compression (method 1).
    Fastest,
    /// Fast compression (method 2).
    Fast,
    /// Normal compression (method 3).
    Normal,
    /// Good compression (method 4).
    Good,
    /// Best compression (method 5).
    Best,
    /// Unknown method value.
    Unknown(u8),
}

impl CompressionMethod {
    /// Create from the 3-bit method code in compression info.
    pub fn from_code(code: u8) -> Self {
        match code {
            0 => CompressionMethod::Store,
            1 => CompressionMethod::Fastest,
            2 => CompressionMethod::Fast,
            3 => CompressionMethod::Normal,
            4 => CompressionMethod::Good,
            5 => CompressionMethod::Best,
            other => CompressionMethod::Unknown(other),
        }
    }

    /// Return the numeric method code.
    pub fn code(&self) -> u8 {
        match self {
            CompressionMethod::Store => 0,
            CompressionMethod::Fastest => 1,
            CompressionMethod::Fast => 2,
            CompressionMethod::Normal => 3,
            CompressionMethod::Good => 4,
            CompressionMethod::Best => 5,
            CompressionMethod::Unknown(c) => *c,
        }
    }
}

/// Decoded compression information from the bit-packed vint field.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CompressionInfo {
    /// Archive format (RAR4 vs RAR5) — determines which decompressor to use.
    pub format: ArchiveFormat,
    /// Algorithm version (currently 0).
    pub version: u8,
    /// Solid flag: continue dictionary from previous file.
    pub solid: bool,
    /// Compression method.
    pub method: CompressionMethod,
    /// Dictionary size in bytes.
    pub dict_size: u64,
}

/// Metadata for a single file/directory in the archive.
#[derive(Debug, Clone)]
pub struct MemberInfo {
    /// The sanitized file name (safe for extraction).
    pub name: String,
    /// The original unsanitized name from the archive header.
    pub raw_name: String,
    pub unpacked_size: Option<u64>,
    pub compressed_size: u64,
    pub is_directory: bool,
    pub crc32: Option<u32>,
    pub mtime: Option<SystemTime>,
    pub compression: CompressionInfo,
    pub is_encrypted: bool,
    pub is_symlink: bool,
    pub is_hardlink: bool,
    pub is_file_copy: bool,
}
