//! Finds the logs in files, archives and archives inside archives.

use std::borrow::Cow;
use std::path::Path;
use std::sync::Arc;

use super::content::{ArchiveFile, LogContent};
use super::sources::{entry_path, zip_logs, Source, ZipLog};
use super::{chunks, stream, Import, Outcome};
use crate::kind::{file_kind, FileKind};
use crate::log_bytes::LogBytes;
use crate::par_inflate::is_large;
use crate::{archive, gzip, zip};

const MAX_DEPTH: usize = 8;
/// Entries of at least this size are parsed while they decode, so that several of them never
/// are in memory as a whole.
const STREAM_MIN_BYTES: u64 = 32 * 1024 * 1024;

/// A file, or an entry of an archive.
#[derive(Clone, Copy)]
pub struct Item<'a> {
    pub name: &'a str,
    /// The path of the file, followed by the one in each archive.
    pub path: &'a str,
    pub content: &'a Arc<LogContent>,
    /// How many archives it is in.
    pub depth: usize,
}

pub fn read(source: Source, import: &Import) -> Outcome {
    if !import.progress.is_running() {
        return Outcome::default();
    }
    let Source {
        path,
        name,
        map,
        kind,
        content,
        zip,
    } = source;
    let item = Item {
        name: &name,
        path: &path,
        content: &content,
        depth: 0,
    };
    if let Some(logs) = zip {
        return read_zip_logs(&path, 0, &map, logs, import);
    }
    match kind {
        FileKind::Archive => read_archive(item, archive::Source::Mmap(map), import),
        FileKind::Log(kind) => {
            let shards = import.parse(kind, LogBytes::of_file(&map, Path::new(&path)));
            Outcome::log(&name, map.len() as u64, content, shards)
        }
        _ => read_bytes(item, Cow::Borrowed(&map), import),
    }
}

/// Read a file whose bytes the caller claimed.
pub fn read_bytes(item: Item, data: Cow<'_, [u8]>, import: &Import) -> Outcome {
    if data.is_empty() || import.broken.contains(item.path) {
        return Outcome::default();
    }
    let is_archive =
        archive_core::has_archive_name(item.name) || archive::has_archive_content(&data);
    let is_zip = data.starts_with(zip::MAGIC);
    let is_gzip = data.starts_with(gzip::MAGIC);
    if (is_archive || is_zip || is_gzip) && item.depth >= MAX_DEPTH {
        return Outcome::failed(item.path, "it is in too many archives");
    }
    if is_archive {
        return read_archive(item, archive::Source::Buffer(data.into_owned()), import);
    }
    if is_zip {
        return read_zip(item, &data, import);
    }
    if is_gzip {
        return read_gzip(item, &data, import);
    }
    let FileKind::Log(kind) = file_kind(item.name, &data) else {
        return Outcome::default();
    };
    let shards = import.parse(kind, data[..].into());
    Outcome::log(item.name, data.len() as u64, item.content.clone(), shards)
}

fn read_gzip(item: Item, data: &[u8], import: &Import) -> Outcome {
    // Only scan for concatenated members when deduplication might care; `parse_deflated`
    // independently requires a single member ending right at the trailer with matching CRC.
    let trailer = gzip::quick_trailer(data);
    let item_name = item.name.strip_suffix(".gz").unwrap_or(item.name);
    if let Some((crc32, size)) = trailer {
        let needs_check = !item.content.is(crc32, size) && import.claims.has_size(size);
        let content = if needs_check {
            match gzip::trailer(data) {
                Some((crc32, size)) => {
                    let content = LogContent::known(crc32, size);
                    if !import.claims.claim_ready(&content) {
                        return Outcome::default();
                    }
                    content
                }
                None => item.content.clone(),
            }
        } else if item.content.is(crc32, size) {
            item.content.clone()
        } else {
            LogContent::known(crc32, size)
        };
        let inner = Item {
            name: item_name,
            content: &content,
            depth: item.depth + 1,
            ..item
        };
        let body = gzip::body(data).filter(|body| is_large(body.len()));
        let parsed = body.and_then(|body| {
            let FileKind::Log(kind) = file_kind(inner.name, &zip::deflate_head(body)) else {
                return None;
            };
            chunks::parse_deflated(body, size as usize, crc32, kind, import)
        });
        if let Some(shards) = parsed {
            if !needs_check && !item.content.is(crc32, size) && !import.claims.claim_ready(&content)
            {
                return Outcome::default();
            }
            return Outcome::log(inner.name, size, content.clone(), shards);
        }
        // Several members of an archive can unpack at once. Only trust `quick_trailer` here
        // after confirming it is a single member.
        if inner.depth > 1
            && (STREAM_MIN_BYTES..2 << 30).contains(&size)
            && gzip::trailer(data).is_some()
        {
            let streamed = stream::read_gzip(inner, data, import);
            if streamed.failures.is_empty() || !streamed.logs.is_empty() {
                return streamed;
            }
        }
    }
    let content = match gzip::trailer(data) {
        Some((crc32, size)) if !item.content.is(crc32, size) => {
            let content = LogContent::known(crc32, size);
            if !import.claims.claim_ready(&content) {
                return Outcome::default();
            }
            content
        }
        _ => item.content.clone(),
    };
    let inner = Item {
        name: item_name,
        content: &content,
        depth: item.depth + 1,
        ..item
    };
    match gzip::unpack(data) {
        Ok(data) => read_bytes(inner, Cow::Owned(data), import),
        Err(error) => Outcome::failed(inner.path, error),
    }
}

/// Read a RAR, 7z or TAR archive.
fn read_archive(item: Item, source: archive::Source, import: &Import) -> Outcome {
    let file = item
        .content
        .stamp()
        .filter(|_| item.depth == 0)
        .map(|stamp| ArchiveFile::new(item.name, stamp.clone()));
    if archive::is_packed(source.as_ref()) {
        return stream::read_archive(item, source, file.as_ref(), import);
    }
    // The entries of a plain TAR are parsed where they are.
    let mut outcome = Outcome::default();
    let result = archive::for_each_entry(item.name, source, 1, |order, entry, data| {
        let archive::EntryData::Borrowed(bytes) = data else {
            return Err("Unsupported archive".into());
        };
        let content = import.entry_content(file.as_ref(), order, &entry);
        if content.needs_checksum() {
            content.set_crc32(simd_core::crc32(bytes, 0));
        }
        if import.claims.claim_ready(&content) {
            let entry = Item {
                name: entry.name,
                path: &format!("{}/{}", item.path, entry.name),
                content: &content,
                depth: item.depth + 1,
            };
            outcome.merge(read_bytes(entry, Cow::Borrowed(bytes), import));
        }
        Ok(())
    });
    match result {
        Ok(()) => outcome,
        Err(error) => Outcome::failed(item.path, error),
    }
}

fn read_zip(item: Item, data: &[u8], import: &Import) -> Outcome {
    let entries = match zip::entries(data) {
        Ok(entries) => entries,
        Err(error) => return Outcome::failed(item.path, error),
    };
    let logs = zip_logs(entries)
        .filter(|(entry, content)| {
            !import.broken.contains(&entry_path(item.path, entry))
                && import.claims.claim_ready(content)
        })
        .collect();
    read_zip_logs(item.path, item.depth, data, logs, import)
}

/// Read the claimed entries of a ZIP file, largest first so that no thread ends up alone.
fn read_zip_logs(
    path: &str,
    depth: usize,
    data: &[u8],
    mut logs: Vec<ZipLog>,
    import: &Import,
) -> Outcome {
    logs.sort_by_key(|(entry, _)| std::cmp::Reverse(entry.compressed_size));
    let outcomes = pool_core::map(logs, |(entry, content)| {
        let item = Item {
            name: &entry.name,
            path: &entry_path(path, &entry),
            content: &content,
            depth: depth + 1,
        };
        read_zip_entry(item, &entry, data, import)
    });
    outcomes.into_iter().collect()
}

fn read_zip_entry(item: Item, entry: &zip::Entry, data: &[u8], import: &Import) -> Outcome {
    let size = entry.uncompressed_size as u64;
    if let Some(deflated) = entry.deflated(data) {
        if is_large(deflated.len()) {
            if let FileKind::Log(kind) = file_kind(item.name, &zip::deflate_head(deflated)) {
                let size = entry.uncompressed_size;
                let parsed = chunks::parse_deflated(deflated, size, entry.crc32, kind, import);
                if let Some(shards) = parsed {
                    return Outcome::log(item.name, size as u64, item.content.clone(), shards);
                }
            }
        }
        if size >= STREAM_MIN_BYTES {
            return stream::read_deflated(item, deflated, import);
        }
    }
    match zip::unpack(data, entry) {
        Ok(data) => read_bytes(item, data, import),
        Err(error) => Outcome::failed(item.path, error),
    }
}
