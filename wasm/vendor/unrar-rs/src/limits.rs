/// Minimum LZ window allocation used by modern RAR unpackers.
///
/// RAR5 headers can declare 128 KiB, but the extraction window uses at least
/// 256 KiB so filter accounting always has enough room.
pub const RAR_MIN_LZ_WINDOW_SIZE: u64 = 0x40000;

/// Largest dictionary the RAR5 format can declare.
pub const RAR_UNPACK_MAX_DICT_SIZE: u64 = 0x1000000000;

/// Largest dictionary a member may use here.
pub const MAX_DICT_SIZE: u64 = 256 * 1024 * 1024;

/// Largest PPMd model arena a RAR3 block header can declare.
///
/// The header stores the arena size as one byte `mem`, and the model is
/// started over `(mem + 1)` MiB, so 256 MiB is the format's ceiling.
pub const RAR_PPMD_MAX_ARENA_SIZE: u64 = 256 << 20;

/// Maximum RAR5 header body size accepted by the parser.
pub const RAR5_MAX_HEADER_BODY: u64 = 0x200000;

/// Finite anti-abuse ceiling for a single packed or unpacked member.
pub const MAX_MEMBER_DATA_SIZE: u64 = 500 * 1024 * 1024 * 1024;

/// Maximum number of headers accepted from a RAR4 archive.
///
/// Every accepted header is kept in memory, so an unterminated scan is
/// unbounded memory as well as unbounded time. The forward-only header walk
/// already makes a scan end; this caps the damage if that ever breaks.
pub const MAX_HEADERS_PER_VOLUME: usize = 1 << 20;
