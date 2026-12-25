//! Which logs hold the same bytes, the desktop side of `src/engine/browser/contentClaims.ts`.

use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::SystemTime;

use simd_core::crc32;

use crate::archive;
use crate::file_map::FileMap;
use crate::kind::LogKind;

/// A file as it was when it was imported.
#[derive(Debug, Clone)]
pub struct FileStamp {
    path: PathBuf,
    size: u64,
    modified: Option<SystemTime>,
}

impl FileStamp {
    pub fn new(path: &Path, metadata: &std::fs::Metadata) -> Self {
        Self {
            path: path.to_path_buf(),
            size: metadata.len(),
            modified: metadata.modified().ok(),
        }
    }

    /// The file's bytes, unless it has changed since it was imported.
    fn map(&self) -> Option<FileMap> {
        let file = File::open(&self.path).ok()?;
        let metadata = file.metadata().ok()?;
        if metadata.len() != self.size || metadata.modified().ok() != self.modified {
            return None;
        }
        FileMap::new(&file).ok()
    }
}

/// An archive file whose entries have no stored CRC-32 (TAR).
#[derive(Debug)]
pub struct ArchiveFile {
    name: String,
    file: FileStamp,
    crcs: OnceLock<HashMap<usize, u32>>,
}

impl ArchiveFile {
    pub fn new(name: &str, file: FileStamp) -> Arc<Self> {
        Arc::new(Self {
            name: name.to_string(),
            file,
            crcs: OnceLock::new(),
        })
    }

    /// CRC-32 of the entry at `order`, from one more pass over the whole archive.
    fn crc32(&self, order: usize) -> Option<u32> {
        let crcs = self.crcs.get_or_init(|| {
            let mut crcs = HashMap::new();
            let Some(mmap) = self.file.map() else {
                return crcs;
            };
            let source = archive::Source::Mmap(mmap);
            // Entries read before an error keep their checksums.
            let _ = archive::for_each_entry(
                &self.name,
                source,
                pool_core::threads(),
                |order, entry, data| {
                    let mut checksum = Checksum::default();
                    if entry.size == Some(data.copy_to(&mut checksum)?) {
                        crcs.insert(order, checksum.0);
                    }
                    Ok(())
                },
            );
            crcs
        });
        crcs.get(&order).copied()
    }
}

/// Computes the CRC-32 of the bytes written to it.
#[derive(Default)]
pub struct Checksum(pub u32);

impl Write for Checksum {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        self.0 = crc32(data, self.0);
        Ok(data.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

/// Where a CRC-32 that is not known yet comes from.
#[derive(Debug)]
enum CrcSource {
    File(FileStamp),
    ArchiveEntry(Arc<ArchiveFile>, usize),
    /// The decoder sets it when the entry ends.
    Decoder,
}

/// One source of log bytes, identified by their CRC-32 and size.
#[derive(Debug)]
pub struct LogContent {
    size: u64,
    /// `None` when the bytes could not be read again; such content matches nothing.
    crc32: OnceLock<Option<u32>>,
    source: CrcSource,
}

impl LogContent {
    fn new(size: u64, source: CrcSource) -> Arc<Self> {
        Arc::new(Self {
            size,
            crc32: OnceLock::new(),
            source,
        })
    }

    pub fn known(crc32: u32, size: u64) -> Arc<Self> {
        let content = Self::new(size, CrcSource::Decoder);
        content.set_crc32(crc32);
        content
    }

    pub fn file(stamp: FileStamp) -> Arc<Self> {
        Self::new(stamp.size, CrcSource::File(stamp))
    }

    pub fn archive_entry(archive: Arc<ArchiveFile>, order: usize, size: u64) -> Arc<Self> {
        Self::new(size, CrcSource::ArchiveEntry(archive, order))
    }

    /// Content whose decoder must call `set_crc32`.
    pub fn decoding(size: u64) -> Arc<Self> {
        Self::new(size, CrcSource::Decoder)
    }

    pub fn set_crc32(&self, crc32: u32) {
        let _ = self.crc32.set(Some(crc32));
    }

    pub fn needs_checksum(&self) -> bool {
        matches!(self.source, CrcSource::Decoder) && self.crc32.get().is_none()
    }

    /// What the archive says that the CRC-32 of the decoded bytes is.
    pub fn stored_crc32(&self) -> Option<u32> {
        match self.source {
            CrcSource::Decoder => self.crc32.get().copied().flatten(),
            _ => None,
        }
    }

    pub fn is(&self, crc32: u32, size: u64) -> bool {
        self.size == size && self.crc32.get() == Some(&Some(crc32))
    }

    /// The file these bytes are, when they were not decoded from one.
    pub fn stamp(&self) -> Option<&FileStamp> {
        match &self.source {
            CrcSource::File(stamp) => Some(stamp),
            _ => None,
        }
    }

    pub fn size(&self) -> u64 {
        self.size
    }

    /// Whether `crc32` answers without decoding an archive again.
    fn is_ready(&self) -> bool {
        self.crc32.get().is_some() || matches!(self.source, CrcSource::File(_))
    }

    pub fn crc32(&self) -> Option<u32> {
        *self.crc32.get_or_init(|| match &self.source {
            CrcSource::File(stamp) => stamp.map().map(|bytes| crc32(&bytes, 0)),
            CrcSource::ArchiveEntry(archive, order) => archive.crc32(*order),
            CrcSource::Decoder => None,
        })
    }
}

/// Content that is loaded already, and the engine that holds it.
pub type LoadedContent = (LogKind, Arc<LogContent>);

/// The content of a source, and the engine that holds it if it is loaded.
type Claim = (Option<LogKind>, Arc<LogContent>);

/// Every source of one import, so that each log is counted once. A checksum is only
/// computed when two sizes match: ZIP, GZIP, RAR and 7z already store one.
#[derive(Default)]
pub struct ContentClaims {
    by_size: Mutex<HashMap<u64, Vec<Claim>>>,
    /// The kinds of the loaded logs that rejected ones are copies of.
    already_in: Mutex<HashSet<LogKind>>,
    rejected: AtomicBool,
}

impl ContentClaims {
    pub fn new(loaded: &[LoadedContent]) -> Self {
        let claims = Self::default();
        for (kind, content) in loaded {
            claims.register(Some(*kind), content);
        }
        claims
    }

    /// Adds `content` and returns the earlier ones that could have the same bytes.
    fn register(&self, kind: Option<LogKind>, content: &Arc<LogContent>) -> Vec<Claim> {
        let mut by_size = self.by_size.lock().unwrap();
        let same_size = by_size.entry(content.size).or_default();
        let earlier = same_size.clone();
        same_size.push((kind, content.clone()));
        earlier
    }

    /// Hashes, on all threads, the files whose size matches another source, so that
    /// `claim` does not hash them one by one.
    pub fn checksum_files<'a>(&self, incoming: impl Iterator<Item = &'a Arc<LogContent>>) {
        let mut by_size = self.by_size.lock().unwrap().clone();
        for content in incoming {
            by_size
                .entry(content.size)
                .or_default()
                .push((None, content.clone()));
        }
        let files: Vec<_> = by_size
            .into_values()
            .filter(|same_size| same_size.len() > 1)
            .flatten()
            .filter(|(_, content)| content.stamp().is_some())
            .collect();
        pool_core::map(files, |(_, content)| content.crc32());
    }

    pub fn has_size(&self, size: u64) -> bool {
        self.by_size.lock().unwrap().contains_key(&size)
    }

    /// Registers content and tells whether it is the first with its bytes.
    pub fn claim(&self, content: &Arc<LogContent>) -> bool {
        self.claim_if(content, |_| true)
    }

    /// `claim` without waiting for TAR checksums: a copy can pass, and is dropped by
    /// the `claim` every parsed log goes through when the import ends.
    pub fn claim_ready(&self, content: &Arc<LogContent>) -> bool {
        self.claim_if(content, LogContent::is_ready)
    }

    fn claim_if(&self, content: &Arc<LogContent>, compare: impl Fn(&LogContent) -> bool) -> bool {
        let earlier = self.register(None, content);
        if earlier.is_empty() || !compare(content) {
            return true;
        }
        let Some(crc32) = content.crc32() else {
            return true;
        };
        let copy = earlier
            .iter()
            .find(|(_, other)| compare(other) && other.crc32() == Some(crc32));
        let Some((kind, _)) = copy else {
            return true;
        };
        self.rejected.store(true, Ordering::Relaxed);
        self.already_in.lock().unwrap().extend(*kind);
        false
    }

    pub fn rejected_any(&self) -> bool {
        self.rejected.load(Ordering::Relaxed)
    }

    pub fn already_in(self) -> HashSet<LogKind> {
        self.already_in.into_inner().unwrap()
    }
}
