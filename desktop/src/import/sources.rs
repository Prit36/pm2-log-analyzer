//! The files an import reads, without those that are copies.

use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use super::content::{ContentClaims, FileStamp, LogContent};
use super::Failure;
use crate::file_map::FileMap;
use crate::kind::{file_kind, FileKind, LogKind};
use crate::{gzip, zip};
use archive_core::has_archive_name;

/// A file to import.
pub struct Source {
    pub path: String,
    pub name: String,
    pub map: FileMap,
    pub kind: FileKind,
    /// The identity of its bytes, or of those of the log in a GZIP file.
    pub content: Arc<LogContent>,
    /// The logs in a ZIP file.
    pub zip: Option<Vec<ZipLog>>,
}

/// An entry of a ZIP file worth unpacking, with the identity that the directory tells.
pub type ZipLog = (zip::Entry, Arc<LogContent>);

pub fn zip_logs(entries: Vec<zip::Entry>) -> impl Iterator<Item = ZipLog> {
    entries
        .into_iter()
        .filter(|entry| {
            !entry.name.ends_with('/')
                && entry.uncompressed_size > 0
                && !archive_core::is_ignored_file(&entry.name)
        })
        .map(|entry| {
            let content = LogContent::known(entry.crc32, entry.uncompressed_size as u64);
            (entry, content)
        })
}

/// Every existing file of `paths`, and those in the folders among them that can be a log.
pub fn list(paths: &[String]) -> Vec<PathBuf> {
    let mut files = Vec::new();
    for path in paths {
        let path = Path::new(path);
        if path.is_file() {
            files.push(path.into());
        } else {
            list_folder(path, &mut files);
        }
    }
    files
}

fn list_folder(folder: &Path, files: &mut Vec<PathBuf>) {
    for entry in std::fs::read_dir(folder).into_iter().flatten().flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
        if name.starts_with('.') || name.starts_with("__macosx") {
            continue;
        }
        if !path.is_file() {
            list_folder(&path, files);
        } else if is_listed(&name) {
            files.push(path);
        }
    }
}

fn is_listed(name: &str) -> bool {
    has_archive_name(name)
        || name.rsplit_once('.').is_some_and(|(_, extension)| {
            matches!(
                extension,
                "log" | "txt" | "json" | "out" | "err" | "zip" | "gz"
            ) || {
                let digits = extension.strip_prefix("log").unwrap_or(extension);
                !digits.is_empty() && digits.bytes().all(|byte| byte.is_ascii_digit())
            }
        })
}

/// Only a file chosen directly can fall back to the open dashboard. Skip unrecognized files
/// found while scanning a folder.
pub fn open(paths: &[PathBuf], chosen: &[String], unknown_kind: LogKind) -> Vec<Source> {
    let sources = pool_core::map(paths, |path| {
        let file = File::open(path).ok()?;
        let metadata = file.metadata().ok()?;
        if metadata.len() == 0 {
            return None;
        }
        let map = FileMap::new(&file).ok()?;
        let name = path.file_name()?.to_string_lossy().into_owned();
        let path_text = path.to_string_lossy().into_owned();
        let kind = match file_kind(&name, &map) {
            FileKind::Ignored => return None,
            FileKind::Unknown if chosen.contains(&path_text) => FileKind::Log(unknown_kind),
            FileKind::Unknown => return None,
            kind => kind,
        };
        Some(Source {
            path: path_text,
            name,
            map,
            kind,
            content: LogContent::file(FileStamp::new(path, &metadata)),
            zip: None,
        })
    });
    sources.into_iter().flatten().collect()
}

pub struct Plan {
    pub sources: Vec<Source>,
    /// How much will be parsed.
    pub bytes: u64,
    pub archives: usize,
    pub failures: Vec<Failure>,
}

/// Drop the files and ZIP entries that are copies or `broken`, keeping the first in input
/// order. A ZIP file without a readable directory gets `broken`.
pub fn plan(files: Vec<Source>, claims: &ContentClaims, broken: &mut HashSet<String>) -> Plan {
    let mut failures = Vec::new();
    let mut sources: Vec<Source> = files
        .into_iter()
        .filter(|file| !broken.contains(&file.path))
        .collect();
    let mut size_counts: HashMap<u64, usize> = HashMap::new();
    let mut gzip_sizes: Vec<Option<(u32, u64)>> = Vec::with_capacity(sources.len());
    sources.retain_mut(|source| {
        if source.kind == FileKind::Archive {
            // Its entries are claimed as they decode.
            gzip_sizes.push(None);
        } else if source.map.starts_with(zip::MAGIC) {
            match zip::entries(&source.map) {
                Ok(entries) => {
                    let is_read =
                        |entry: &zip::Entry| !broken.contains(&entry_path(&source.path, entry));
                    let logs: Vec<_> = zip_logs(entries)
                        .filter(|(entry, _)| is_read(entry))
                        .collect();
                    for (_, content) in &logs {
                        *size_counts.entry(content.size()).or_default() += 1;
                    }
                    source.zip = Some(logs);
                    gzip_sizes.push(None);
                }
                Err(error) => {
                    broken.insert(source.path.clone());
                    failures.push(Failure {
                        path: source.path.clone(),
                        error,
                    });
                    return false;
                }
            }
        } else if let Some(trailer) = gzip::quick_trailer(&source.map) {
            // Track both compressed and trailer sizes so colliding files trigger the member scan.
            *size_counts.entry(source.content.size()).or_default() += 1;
            *size_counts.entry(trailer.1).or_default() += 1;
            gzip_sizes.push(Some(trailer));
        } else {
            *size_counts.entry(source.content.size()).or_default() += 1;
            gzip_sizes.push(None);
        }
        true
    });

    // Only scan for concatenated gzip members when another source shares the trailer size;
    // otherwise single-member integrity is proven during parallel decompression.
    for (source, trailer) in sources.iter_mut().zip(gzip_sizes) {
        if let Some((_, size)) = trailer {
            if size_counts.get(&size).copied().unwrap_or(0) > 1 || claims.has_size(size) {
                if let Some((crc32, size)) = gzip::trailer(&source.map) {
                    source.content = LogContent::known(crc32, size);
                }
            }
        }
    }

    claims.checksum_files(sources.iter().flat_map(|source| match &source.zip {
        Some(logs) => logs.iter().map(|(_, content)| content).collect(),
        None => vec![&source.content],
    }));

    let mut bytes = 0;
    sources.retain_mut(|source| {
        let mut claim = |content: &Arc<LogContent>| {
            let is_first = claims.claim(content);
            bytes += if is_first { content.size() } else { 0 };
            is_first
        };
        match &mut source.zip {
            Some(logs) => {
                logs.retain(|(_, content)| claim(content));
                !logs.is_empty()
            }
            None => claim(&source.content),
        }
    });
    let is_archive = |source: &&Source| source.kind == FileKind::Archive;
    Plan {
        archives: sources.iter().filter(is_archive).count(),
        sources,
        bytes,
        failures,
    }
}

/// The path of an entry of the ZIP file at `path`.
pub fn entry_path(path: &str, entry: &zip::Entry) -> String {
    format!("{path}/{}", entry.name)
}

#[cfg(test)]
mod tests {
    use super::*;
    use json_core::from_json;

    #[derive(Default)]
    struct Case {
        name: String,
        head: Vec<u16>,
        listed: bool,
        kind: String,
    }
    from_json!(Case {
        name,
        head,
        listed,
        kind
    });

    #[test]
    fn folder_and_archive_rules_match_the_browser() {
        let files: Vec<Case> =
            json_core::parse(include_str!("../../../tests/unit/fileRules.json")).unwrap();
        for Case {
            name,
            head,
            listed,
            kind,
        } in files
        {
            assert_eq!(is_listed(&name.to_ascii_lowercase()), listed, "{name}");
            let bytes: Vec<u8> = head.into_iter().map(|b| u8::try_from(b).unwrap()).collect();
            let found = match file_kind(&name, &bytes) {
                FileKind::Ignored => "ignored",
                FileKind::Zip | FileKind::Gzip | FileKind::Archive => "archive",
                FileKind::Log(_) => "log",
                FileKind::Unknown => "unknown",
            };
            assert_eq!(found, kind, "{name}: {bytes:?}");
        }
    }
}
