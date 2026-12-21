use std::fmt;
use std::io;

/// Errors that can occur when parsing or extracting RAR archives.
#[derive(Debug)]
#[non_exhaustive]
pub enum RarError {
    Io(io::Error),
    InvalidSignature,
    CorruptArchive {
        detail: String,
    },
    HeaderCrcMismatch {
        expected: u32,
        actual: u32,
    },
    DataCrcMismatch {
        member: String,
        expected: u32,
        actual: u32,
    },
    Blake2Mismatch {
        member: String,
    },
    EncryptedArchive,
    EncryptedMember {
        member: String,
    },
    UnsupportedCompression {
        method: u8,
        version: u8,
    },
    DictionaryTooLarge {
        size: u64,
        max: u64,
    },
    TruncatedHeader {
        offset: u64,
    },
    InvalidVint {
        offset: u64,
    },
    InvalidHuffmanTable,
    ResourceLimit {
        detail: String,
    },
    MemberIndexOutOfRange {
        index: usize,
        len: usize,
    },
    SolidOrderViolation {
        required: String,
        requested: String,
    },
    SolidStatePoisoned {
        member: String,
        detail: String,
    },
}

impl fmt::Display for RarError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io(error) => write!(f, "I/O error: {error}"),
            Self::InvalidSignature => f.write_str("not a RAR archive (bad signature)"),
            Self::CorruptArchive { detail } => write!(f, "corrupt archive: {detail}"),
            Self::HeaderCrcMismatch { expected, actual } => write!(
                f,
                "header CRC mismatch: expected {expected:#010x}, got {actual:#010x}"
            ),
            Self::DataCrcMismatch {
                member,
                expected,
                actual,
            } => write!(
                f,
                "data CRC mismatch for {member}: expected {expected:#010x}, got {actual:#010x}"
            ),
            Self::Blake2Mismatch { member } => write!(f, "BLAKE2 hash mismatch for {member}"),
            Self::EncryptedArchive => f.write_str("archive is encrypted (header-level encryption)"),
            Self::EncryptedMember { member } => write!(f, "member {member} is encrypted"),
            Self::UnsupportedCompression { method, version } => write!(
                f,
                "unsupported compression method {method} version {version}"
            ),
            Self::DictionaryTooLarge { size, max } => {
                write!(f, "dictionary size {size} exceeds maximum allowed {max}")
            }
            Self::TruncatedHeader { offset } => write!(f, "truncated header at offset {offset}"),
            Self::InvalidVint { offset } => write!(f, "invalid vint encoding at offset {offset}"),
            Self::InvalidHuffmanTable => f.write_str("Huffman table construction failed"),
            Self::ResourceLimit { detail } => write!(f, "resource limit exceeded: {detail}"),
            Self::MemberIndexOutOfRange { index, len } => write!(
                f,
                "member index {index} is out of range: the archive lists {len} members"
            ),
            Self::SolidOrderViolation {
                required,
                requested,
            } => write!(
                f,
                "solid archive requires sequential extraction: must extract {required} before {requested}"
            ),
            Self::SolidStatePoisoned { member, detail } => write!(
                f,
                "solid decoder state was left mid-member by {member} and no longer describes the archive: {detail}"
            ),
        }
    }
}

impl std::error::Error for RarError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Io(error) => Some(error),
            _ => None,
        }
    }
}

impl From<io::Error> for RarError {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

pub type RarResult<T> = Result<T, RarError>;
