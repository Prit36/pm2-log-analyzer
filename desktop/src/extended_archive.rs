use std::borrow::Cow;
use std::io::{self, BufRead, Write};

use archive_core::sevenz::{self, Archive, Method};
use archive_core::tar::{self, Tar};
use archive_core::Reader;
use inflate_core::Gunzip;

use crate::blocks;
use crate::classifier::{self, LogCategory};
use crate::file_map::FileMap;

/// Owning the mmap lets RAR keep a seekable source without copying compressed bytes.
pub enum ArchiveSource {
    Mmap(FileMap),
    Buffer(Vec<u8>),
}

impl AsRef<[u8]> for ArchiveSource {
    fn as_ref(&self) -> &[u8] {
        match self {
            Self::Mmap(data) => data,
            Self::Buffer(data) => data,
        }
    }
}

pub fn is_archive_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    [
        ".rar", ".7z", ".tar", ".tar.gz", ".tgz", ".tar.bz2", ".tbz", ".tbz2", ".tar.xz", ".txz",
    ]
    .iter()
    .any(|suffix| lower.ends_with(suffix))
}

pub fn is_archive_content(data: &[u8]) -> bool {
    data.starts_with(b"Rar!\x1a\x07")
        || data.starts_with(sevenz::MAGIC)
        || data.starts_with(b"BZh")
        || data.starts_with(b"\xfd7zXZ\0")
        || is_tar_header(data)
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
            Self::Borrowed(_) | Self::Reader(_) => Ok(()),
            Self::Rar(entry) => entry.skip().map(|_| ()).map_err(|error| error.to_string()),
        }
    }
}

/// Visit files without materializing log entries.
pub fn for_each_stream(
    name: &str,
    source: ArchiveSource,
    threads: usize,
    mut consume: impl FnMut(EntryInfo<'_>, EntryData<'_>) -> Result<(), String>,
) -> Result<(), String> {
    let data = source.as_ref();
    if data.starts_with(b"Rar!\x1a\x07") {
        return visit_rar(source, None, |_, entry, data| consume(entry, data));
    }
    if data.starts_with(sevenz::MAGIC) {
        return visit_7z(data, threads, consume);
    }
    if data.starts_with(b"\x1f\x8b") {
        return visit_tar(Reader::new(data, Gunzip::new(), u64::MAX), consume);
    }
    if data.starts_with(b"BZh") {
        return pool_core::scope(|scope| {
            let reader = blocks::bzip2(scope, data, threads).map_err(|error| error.to_string())?;
            visit_tar(reader, consume)
        });
    }
    if data.starts_with(b"\xfd7zXZ\0") {
        return pool_core::scope(|scope| visit_tar(blocks::xz(scope, data, threads), consume));
    }
    if is_tar_header(data) || name.to_ascii_lowercase().ends_with(".tar") {
        return visit_tar_slice(data, consume);
    }
    Err(format!("Invalid or unsupported archive: {name}"))
}

/// `for_each_stream` for a caller that restores archive order itself: a non-solid RAR
/// visits its nested archives first, so their decoders start while the rest of the
/// archive decodes. `consume` also gets each entry's position in archive order.
pub fn for_each_stream_nested_first(
    name: &str,
    source: ArchiveSource,
    threads: usize,
    mut consume: impl FnMut(usize, EntryInfo<'_>, EntryData<'_>) -> Result<(), String>,
) -> Result<(), String> {
    if source.as_ref().starts_with(b"Rar!\x1a\x07") {
        return visit_rar(source, Some(KEPT_BYTES), consume);
    }
    let mut order = 0;
    for_each_stream(name, source, threads, |entry, data| {
        order += 1;
        consume(order, entry, data)
    })
}

/// Legacy expansion callers still need complete buffers. Native ingest instead
/// consumes `for_each_stream` through a bounded, recycled parser buffer pool.
pub fn for_each_entry(
    name: &str,
    source: ArchiveSource,
    mut consume: impl FnMut(&str, Cow<'_, [u8]>),
) -> Result<(), String> {
    for_each_stream(
        name,
        source,
        pool_core::threads(),
        |EntryInfo {
             name: entry_name,
             size,
             ..
         },
         data| {
            if let EntryData::Borrowed(bytes) = data {
                consume(entry_name, Cow::Borrowed(bytes));
                return Ok(());
            }
            let mut output = entry_buffer(size.unwrap_or(0))?;
            let written = data.copy_to(&mut output)?;
            if size.is_some_and(|expected| expected != written) {
                return Err(format!("Incomplete archive entry: {entry_name}"));
            }
            consume(entry_name, Cow::Owned(output));
            Ok(())
        },
    )
}

fn entry_buffer(size: u64) -> Result<Vec<u8>, String> {
    let capacity = usize::try_from(size).map_err(|error| error.to_string())?;
    let mut output = Vec::new();
    output
        .try_reserve_exact(capacity)
        .map_err(|error| error.to_string())?;
    Ok(output)
}

fn usable_entry(name: &str, size: u64) -> bool {
    size > 0 && classifier::classify_name(name) != LogCategory::Skip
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

/// With `kept`, the caller restores archive order itself and its writers keep that many bytes.
fn visit_rar(
    source: ArchiveSource,
    kept: Option<usize>,
    mut consume: impl FnMut(usize, EntryInfo<'_>, EntryData<'_>) -> Result<(), String>,
) -> Result<(), String> {
    let mut archive =
        unrar_rs::RarArchive::open_bytes(source).map_err(|error| error.to_string())?;
    if let Some(kept) = kept {
        archive.keep_output(kept);
    }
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
    if kept.is_some() && !archive.is_solid() && !entries.iter().any(|info| info.compression.solid) {
        order.sort_by_key(|&index| {
            let name = entries[index].name.to_ascii_lowercase();
            !(name.ends_with(".gz") || name.ends_with(".zip") || is_archive_name(&name))
        });
    }
    for index in order {
        let info = &entries[index];
        if info.is_encrypted {
            return Err("Password-protected RAR archives are not supported".into());
        }
        let entry = archive.by_index(index).map_err(|error| error.to_string())?;
        if info.is_directory
            || info.is_symlink
            || info.is_hardlink
            || !usable_entry(&info.name, info.unpacked_size.unwrap_or(1))
        {
            entry.skip().map_err(|error| error.to_string())?;
            continue;
        }
        let entry_info = EntryInfo {
            name: &info.name,
            size: info.unpacked_size,
            crc32: info.crc32,
        };
        consume(index, entry_info, EntryData::Rar(entry))?;
    }
    Ok(())
}
