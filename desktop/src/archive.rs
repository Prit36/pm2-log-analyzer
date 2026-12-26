//! Reading RAR, 7z and TAR archives, compressed or not.

use std::io::{self, BufRead, Write};
use std::ops::Range;
use std::sync::Arc;

use archive_core::sevenz::{self, Archive, Method};
use archive_core::tar::{self, Tar};
use archive_core::{has_archive_name, Reader};
use inflate_core::Gunzip;

use crate::blocks;
use crate::file_map::FileMap;
use crate::gzip;

const RAR: &[u8] = b"Rar!\x1a\x07";
const BZIP2: &[u8] = b"BZh";
const XZ: &[u8] = b"\xfd7zXZ\0";

/// Owning the mmap lets RAR keep a seekable source without copying compressed bytes.
pub enum Source {
    Mmap(FileMap),
    Buffer(Vec<u8>),
}

impl AsRef<[u8]> for Source {
    fn as_ref(&self) -> &[u8] {
        match self {
            Self::Mmap(data) => data,
            Self::Buffer(data) => data,
        }
    }
}

/// Whether a file is an archive by its content. A GZIP file can hold a TAR or a log.
pub fn has_archive_content(data: &[u8]) -> bool {
    !data.starts_with(gzip::MAGIC) && is_packed(data) || is_tar_header(data)
}

/// Whether an archive has to be decoded. A plain TAR has its files as they are.
pub fn is_packed(data: &[u8]) -> bool {
    [RAR, sevenz::MAGIC, BZIP2, XZ, gzip::MAGIC]
        .iter()
        .any(|magic| data.starts_with(magic))
}

fn is_tar_header(data: &[u8]) -> bool {
    data.first_chunk().is_some_and(tar::is_header)
}

/// What an archive says about one entry.
pub struct EntryInfo<'a> {
    pub name: &'a str,
    pub size: Option<u64>,
    /// CRC-32 of the unpacked bytes; TAR stores none.
    pub crc32: Option<u32>,
}

/// Entry streams stay on the decoder thread; RAR's `Read` adapter would spool the
/// whole entry, whereas `copy_to` sends decoded bytes directly to the consumer.
pub enum EntryData<'a> {
    Borrowed(&'a [u8]),
    /// A stored entry backed by the archive's shared mmap or buffer, avoiding a copy.
    Shared {
        source: Arc<Source>,
        range: Range<usize>,
        crc32: Option<u32>,
    },
    Reader(&'a mut dyn BufRead),
    Rar(unrar_rs::Entry<'a>),
}

impl EntryData<'_> {
    /// Lets the writer keep what it gets without copying it, as far as the format can.
    pub fn keeper(&self) -> Option<unrar_rs::Keeper> {
        match self {
            Self::Rar(entry) => entry.keeper(),
            _ => None,
        }
    }

    pub fn copy_to(self, writer: &mut dyn Write) -> Result<u64, String> {
        match self {
            Self::Borrowed(bytes) => {
                writer.write_all(bytes).map_err(|error| error.to_string())?;
                Ok(bytes.len() as u64)
            }
            Self::Shared {
                source,
                range,
                crc32,
            } => {
                let bytes = &source.as_ref().as_ref()[range];
                if let Some(expected) = crc32 {
                    let actual = simd_core::crc32(bytes, 0);
                    if actual != expected {
                        return Err(format!(
                            "data CRC mismatch: expected {expected:#010x}, got {actual:#010x}"
                        ));
                    }
                }
                writer.write_all(bytes).map_err(|error| error.to_string())?;
                Ok(bytes.len() as u64)
            }
            Self::Reader(reader) => {
                let mut written = 0u64;
                loop {
                    let bytes = reader.fill_buf().map_err(|error| error.to_string())?;
                    let len = bytes.len();
                    if len == 0 {
                        return Ok(written);
                    }
                    writer.write_all(bytes).map_err(|error| error.to_string())?;
                    reader.consume(len);
                    written += len as u64;
                }
            }
            Self::Rar(entry) => entry.copy_to(writer).map_err(|error| error.to_string()),
        }
    }

    /// [`Self::copy_to`], but may return a CRC-32 that the caller has to compare.
    pub fn copy_unchecked(self, writer: &mut dyn Write) -> Result<(u64, Option<u32>), String> {
        match self {
            Self::Shared {
                source,
                range,
                crc32,
            } => {
                let bytes = &source.as_ref().as_ref()[range];
                writer.write_all(bytes).map_err(|error| error.to_string())?;
                Ok((bytes.len() as u64, crc32))
            }
            Self::Rar(entry) => entry
                .copy_unchecked(writer)
                .map_err(|error| error.to_string()),
            data => Ok((data.copy_to(writer)?, None)),
        }
    }

    /// Pass over an entry nobody needs; solid archives still have to decode it.
    pub fn skip(self) -> Result<(), String> {
        match self {
            // A reader passes over what is left of an entry.
            Self::Borrowed(_) | Self::Shared { .. } | Self::Reader(_) => Ok(()),
            Self::Rar(entry) => entry.skip().map(|_| ()).map_err(|error| error.to_string()),
        }
    }
}

/// Calls `consume` with each file that can be a log or an archive, and with its position. A RAR
/// that is not solid passes its nested archives first, so that they decode while the rest of it
/// does; the caller restores the order.
pub fn for_each_entry(
    name: &str,
    source: Source,
    threads: usize,
    mut consume: impl FnMut(usize, EntryInfo<'_>, EntryData<'_>) -> Result<(), String>,
) -> Result<(), String> {
    let data = source.as_ref();
    if data.starts_with(RAR) {
        return visit_rar(source, consume);
    }
    let mut order = 0;
    let consume = |entry: EntryInfo<'_>, data: EntryData<'_>| {
        order += 1;
        consume(order, entry, data)
    };
    if data.starts_with(sevenz::MAGIC) {
        visit_7z(data, threads, consume)
    } else if data.starts_with(gzip::MAGIC) {
        visit_tar(Reader::new(data, Gunzip::new(), u64::MAX), consume)
    } else if data.starts_with(BZIP2) {
        pool_core::scope(|scope| {
            let reader = blocks::bzip2(scope, data, threads).map_err(|error| error.to_string())?;
            visit_tar(reader, consume)
        })
    } else if data.starts_with(XZ) {
        pool_core::scope(|scope| visit_tar(blocks::xz(scope, data, threads), consume))
    } else if is_tar_header(data) || name.to_ascii_lowercase().ends_with(".tar") {
        visit_tar_slice(data, consume)
    } else {
        Err(format!("Invalid or unsupported archive: {name}"))
    }
}

fn usable_entry(name: &str, size: u64) -> bool {
    size > 0 && !archive_core::is_ignored_file(name)
}

fn visit_7z(
    data: &[u8],
    threads: usize,
    mut consume: impl FnMut(EntryInfo<'_>, EntryData<'_>) -> Result<(), String>,
) -> Result<(), String> {
    let archive = Archive::read(data.len() as u64, |at, bytes| {
        bytes.copy_from_slice(&data[at as usize..][..bytes.len()]);
        Ok(())
    })
    .map_err(|error| error.to_string())?;
    pool_core::scope(|scope| {
        archive.visit(
            |file| usable_entry(&file.name, file.size) && !archive.is_executable(file),
            |folder| {
                let packed = &data[folder.start as usize..][..folder.packed as usize];
                match folder.method {
                    Method::Lzma2 { .. } => blocks::lzma2(scope, packed, threads),
                    _ => None,
                }
                .map_or_else(|| folder.decode(packed), Ok)
            },
            |_, file, reader| {
                let info = EntryInfo {
                    name: &file.name,
                    size: Some(file.size),
                    crc32: file.crc,
                };
                consume(info, EntryData::Reader(reader)).map_err(io::Error::other)
            },
        )
    })
    .map_err(|error| error.to_string())
}

fn visit_tar_slice(
    data: &[u8],
    mut consume: impl FnMut(EntryInfo<'_>, EntryData<'_>) -> Result<(), String>,
) -> Result<(), String> {
    let entries = tar::list(data.len() as u64, |at, bytes| {
        bytes.copy_from_slice(&data[at as usize..][..bytes.len()]);
        Ok(())
    })
    .map_err(|error| error.to_string())?;
    for (entry, start) in entries {
        if entry.is_file && usable_entry(&entry.name, entry.size) {
            let info = EntryInfo {
                name: &entry.name,
                size: Some(entry.size),
                crc32: None,
            };
            consume(
                info,
                EntryData::Borrowed(&data[start as usize..][..entry.size as usize]),
            )?;
        }
    }
    Ok(())
}

fn visit_tar(
    reader: impl BufRead,
    mut consume: impl FnMut(EntryInfo<'_>, EntryData<'_>) -> Result<(), String>,
) -> Result<(), String> {
    let mut archive = Tar::new(reader);
    while let Some(entry) = archive.next_entry().map_err(|error| error.to_string())? {
        if entry.is_file && usable_entry(&entry.name, entry.size) {
            let info = EntryInfo {
                name: &entry.name,
                size: Some(entry.size),
                crc32: None,
            };
            consume(info, EntryData::Reader(&mut archive))?;
        }
    }
    Ok(())
}

/// How much of a RAR entry its writer may keep at once.
const KEPT_BYTES: usize = 8 << 20;

#[derive(Clone)]
struct SharedSource(Arc<Source>);

impl AsRef<[u8]> for SharedSource {
    fn as_ref(&self) -> &[u8] {
        self.0.as_ref().as_ref()
    }
}

fn visit_rar(
    source: Source,
    mut consume: impl FnMut(usize, EntryInfo<'_>, EntryData<'_>) -> Result<(), String>,
) -> Result<(), String> {
    let shared = Arc::new(source);
    let mut archive = unrar_rs::RarArchive::open_bytes(SharedSource(shared.clone()))
        .map_err(|error| error.to_string())?;
    archive.keep_output(KEPT_BYTES);
    let entries: Vec<_> = archive.entries().collect();
    if archive.more_volumes()
        || entries
            .iter()
            .any(|info| !archive.is_extractable(&info.raw_name))
    {
        return Err("Split RAR archives are not supported; use a single-volume archive".into());
    }
    let mut order: Vec<usize> = (0..entries.len()).collect();
    // Members of a non-solid archive decode independently, in any order.
    if !archive.is_solid() && !entries.iter().any(|info| info.compression.solid) {
        order.sort_by_key(|&index| {
            let name = entries[index].name.to_ascii_lowercase();
            !(name.ends_with(".gz") || name.ends_with(".zip") || has_archive_name(&name))
        });
    }
    let total_len = shared.as_ref().as_ref().len() as u64;
    for index in order {
        let info = &entries[index];
        if info.is_encrypted {
            return Err("Password-protected RAR archives are not supported".into());
        }
        let is_skipped = info.is_directory
            || info.is_symlink
            || info.is_hardlink
            || !usable_entry(&info.name, info.unpacked_size.unwrap_or(1));
        if is_skipped {
            let entry = archive.by_index(index).map_err(|error| error.to_string())?;
            entry.skip().map_err(|error| error.to_string())?;
            continue;
        }
        let entry_info = EntryInfo {
            name: &info.name,
            size: info.unpacked_size,
            crc32: info.crc32,
        };
        if let Some(stored) = archive.stored_range(index) {
            if stored
                .offset
                .checked_add(stored.len)
                .is_some_and(|end| end <= total_len)
            {
                let start = stored.offset as usize;
                let end = start + stored.len as usize;
                consume(
                    index,
                    entry_info,
                    EntryData::Shared {
                        source: shared.clone(),
                        range: start..end,
                        crc32: stored.crc32,
                    },
                )?;
                continue;
            }
        }
        let entry = archive.by_index(index).map_err(|error| error.to_string())?;
        consume(index, entry_info, EntryData::Rar(entry))?;
    }
    Ok(())
}
