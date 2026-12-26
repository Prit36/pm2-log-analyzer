//! `unrar-rs` -- RAR archive reader and extractor.
//!
//! UnRAR source code may be used in any software to handle
//! RAR archives without limitations free of charge, but cannot be
//! used to develop RAR (WinRAR) compatible archiver and to
//! re-create RAR compression algorithm, which is proprietary.
//! Distribution of modified UnRAR source code in separate form
//! or as a part of other software is permitted, provided that
//! full text of this paragraph, starting from "UnRAR source code"
//! words, is included in license, or in documentation if license
//! is not available, and in source code comments of resulting package.
//!
//! This is a reduced copy of the published crate, see `PATCH.md`. It opens a
//! single-volume RAR 1.4, RAR4 or RAR5 archive from any `Read + Seek`, lists
//! its members, and streams one member at a time into a writer. Passwords,
//! split volumes, recovery data and writing files to disk are not included.
//!
//! Verification is part of extraction: a member whose CRC32 or BLAKE2sp does
//! not match is an error rather than a silently wrong result.

mod archive;
mod blake2sp;
mod decompress;
mod error;
mod hash;
mod limits;
mod path;
mod rar4;
mod rar5;
mod signature;
mod types;
mod vint;

pub use archive::{Entry, RarArchive, SplitRange, StoredRange};
pub use decompress::lz::ring::{Keeper, Span};
pub use decompress::lz::split::{SEGMENT_PADDING, SegmentDecoder, SplitMember};
pub use decompress::policy::DecodeMode;
pub use error::{RarError, RarResult};
pub use types::{CompressionInfo, CompressionMethod, MemberInfo};
