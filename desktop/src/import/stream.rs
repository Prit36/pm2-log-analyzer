//! Parsing the logs of an archive while it decodes.
//!
//! The thread that decodes cuts each log into small parts of whole lines, which the pool parses
//! at once. When the pool falls behind, that thread parses some of them itself.

use std::borrow::Cow;
use std::io::{self, Write};
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};
use std::sync::{Arc, Mutex};

use archive_core::Reader;
use inflate_core::{Gunzip, Inflater};
use pool_core::Scope;
use unrar_rs::{Keeper, Span};

use super::chunks::{part_size, parts, Parts};
use super::content::{ArchiveFile, LogContent};
use super::unpack::{read_bytes, Item};
use super::{Import, Outcome, CANCELLED};
use crate::archive::{self, EntryData};
use crate::kind::{file_kind, FileKind, HEAD_BYTES};

/// Parts per thread that wait or are parsed.
const PARTS_AHEAD: usize = 3;

/// Visits one entry: its position in archive order, the entry, its declared size and data.
type EntryVisitor<'v> =
    dyn FnMut(usize, Item<'_>, Option<u64>, EntryData<'_>) -> Result<(), String> + 'v;

/// Parse the logs of a RAR, 7z or compressed TAR archive while it decodes.
pub fn read_archive(
    item: Item,
    source: archive::Source,
    file: Option<&Arc<ArchiveFile>>,
    import: &Import,
) -> Outcome {
    let threads = pool_core::threads().div_ceil(import.archives);
    run(item.path, import, move |visit| {
        archive::for_each_entry(item.name, source, threads, |order, entry, data| {
            let content = import.entry_content(file, order, &entry);
            if !import.claims.claim_ready(&content) {
                return data.skip();
            }
            let inner = Item {
                name: entry.name,
                path: &format!("{}/{}", item.path, entry.name),
                content: &content,
                depth: item.depth + 1,
            };
            visit(order, inner, entry.size, data)
        })
    })
}

/// Parse a deflated entry of a ZIP file while it decodes.
pub fn read_deflated(item: Item, deflated: &[u8], import: &Import) -> Outcome {
    let mut decoder = Reader::new(deflated, Inflater::new(), u64::MAX);
    read_one(item, EntryData::Reader(&mut decoder), import)
}

/// Parse a GZIP file with one member while it decodes.
pub fn read_gzip(item: Item, data: &[u8], import: &Import) -> Outcome {
    let mut decoder = Reader::new(data, Gunzip::new(), u64::MAX);
    read_one(item, EntryData::Reader(&mut decoder), import)
}

fn read_one(item: Item, data: EntryData, import: &Import) -> Outcome {
    run(item.path, import, |visit| {
        visit(0, item, Some(item.content.size()), data)
    })
}

/// Parse what `produce` decodes on this thread.
fn run(
    path: &str,
    import: &Import,
    produce: impl FnOnce(&mut EntryVisitor<'_>) -> Result<(), String>,
) -> Outcome {
    let free = Mutex::default();
    let (parts_left, archives_left) = (AtomicUsize::new(0), AtomicUsize::new(0));
    let nested = Mutex::new(Vec::new());
    let mut logs = Vec::new();
    let pipeline = Pipeline {
        import,
        free: &free,
        parts_left: &parts_left,
        archives_left: &archives_left,
        nested: &nested,
    };
    // Nested archives have a scope of their own, so that this thread does not start one of them
    // while it only has to wait for a part.
    let result = pool_core::scope(|archives| {
        pool_core::scope(|scope| {
            produce(&mut |order, item, size, data| {
                if let EntryData::Shared {
                    source,
                    range,
                    crc32,
                } = data
                {
                    let bytes = &source.as_ref().as_ref()[range.clone()];
                    let head = &bytes[..bytes.len().min(HEAD_BYTES)];
                    match file_kind(item.name, head) {
                        FileKind::Zip | FileKind::Gzip | FileKind::Archive => {
                            if !import.progress.add(bytes.len() as u64) {
                                return Err(CANCELLED.to_string());
                            }
                            let mut content = item.content.clone();
                            if content.needs_checksum() {
                                if let Some(crc) = crc32 {
                                    if size.is_some() {
                                        content.set_crc32(crc);
                                    } else {
                                        content = LogContent::known(crc, bytes.len() as u64);
                                    }
                                }
                            }
                            let (name, path, depth) =
                                (item.name.to_string(), item.path.to_string(), item.depth);
                            let (archives_left, nested) = (pipeline.archives_left, pipeline.nested);
                            archives
                                .help_until(|| archives_left.load(Relaxed) < pool_core::threads());
                            archives_left.fetch_add(1, Relaxed);
                            archives.spawn(move |_| {
                                let bytes = &source.as_ref().as_ref()[range];
                                let outcome = match crc32 {
                                    Some(expected) => {
                                        let actual = simd_core::crc32(bytes, 0);
                                        if actual != expected {
                                            Outcome::failed(
                                                &path,
                                                wrong_crc32(&path, expected, actual),
                                            )
                                        } else {
                                            let inner = Item {
                                                name: &name,
                                                path: &path,
                                                content: &content,
                                                depth,
                                            };
                                            read_bytes(inner, Cow::Borrowed(bytes), import)
                                        }
                                    }
                                    None => {
                                        if content.needs_checksum() {
                                            content.set_crc32(simd_core::crc32(bytes, 0));
                                        }
                                        let inner = Item {
                                            name: &name,
                                            path: &path,
                                            content: &content,
                                            depth,
                                        };
                                        read_bytes(inner, Cow::Borrowed(bytes), import)
                                    }
                                };
                                nested.lock().unwrap().push((order, outcome));
                                archives_left.fetch_sub(1, Relaxed);
                            });
                            return Ok(());
                        }
                        FileKind::Log(kind) => {
                            if !import.progress.add(bytes.len() as u64) {
                                return Err(CANCELLED.to_string());
                            }
                            let log = parts(kind, size, import);
                            let log_parts = Arc::new(LogParts {
                                log,
                                crcs: Mutex::default(),
                            });
                            let step = part_size(kind);
                            let mut index = 0usize;
                            let mut start = 0usize;
                            while start < bytes.len() {
                                let target = start.saturating_add(step).min(bytes.len());
                                let end = if target == bytes.len() {
                                    bytes.len()
                                } else {
                                    simd_core::find_byte(&bytes[target..], b'\n')
                                        .map_or(bytes.len(), |at| target + at + 1)
                                };
                                let part_range = range.start + start..range.start + end;
                                let parts_left = pipeline.parts_left;
                                let limit = pool_core::threads() * PARTS_AHEAD;
                                scope.help_until(|| parts_left.load(Relaxed) < limit);
                                parts_left.fetch_add(1, Relaxed);
                                let shared = source.clone();
                                let log_parts = log_parts.clone();
                                scope.spawn(move |_| {
                                    let slice = &shared.as_ref().as_ref()[part_range];
                                    log_parts.parse(index, slice);
                                    drop(log_parts);
                                    parts_left.fetch_sub(1, Relaxed);
                                });
                                index += 1;
                                start = end;
                            }
                            logs.push((
                                order,
                                Log {
                                    name: item.name.to_string(),
                                    path: item.path.to_string(),
                                    size: bytes.len() as u64,
                                    content: item.content.clone(),
                                    parts: log_parts,
                                    crc32,
                                },
                            ));
                            return Ok(());
                        }
                        _ => {
                            if let Some(expected) = crc32 {
                                let actual = simd_core::crc32(bytes, 0);
                                if actual != expected {
                                    return Err(wrong_crc32(item.path, expected, actual));
                                }
                            }
                            return Ok(());
                        }
                    }
                }
                let mut sink = EntrySink::new(pipeline, scope, archives, order, item, size);
                sink.keeper = data.keeper();
                let (written, crc32) = data.copy_unchecked(&mut sink)?;
                if size.is_some_and(|expected| expected != written) {
                    return Err(format!("Incomplete archive entry: {}", item.name));
                }
                logs.extend(sink.finish(crc32)?.map(|log| (order, log)));
                Ok(())
            })
        })
    });
    if let Err(error) = result {
        return Outcome::failed(path, error);
    }
    // The entries' positions restore archive order, which cron pairing and unmatched samples
    // rely on even when nested archives decode first.
    let logs = pool_core::map(logs, |(order, log): (usize, Log<'_>)| {
        log.finish().map(|log| (order, log))
    });
    let mut outcomes = match logs.into_iter().collect::<Result<Vec<_>, _>>() {
        Ok(outcomes) => outcomes,
        Err(error) => return Outcome::failed(path, error),
    };
    outcomes.append(&mut nested.lock().unwrap());
    outcomes.sort_by_key(|(order, _)| *order);
    outcomes.into_iter().map(|(_, outcome)| outcome).collect()
}

fn wrong_crc32(path: &str, expected: u32, actual: u32) -> String {
    format!("data CRC mismatch for {path}: expected {expected:#010x}, got {actual:#010x}")
}

/// A log whose parts were handed out.
struct Log<'a> {
    name: String,
    path: String,
    size: u64,
    content: Arc<LogContent>,
    parts: Arc<LogParts<'a>>,
    /// What the archive says about it.
    crc32: Option<u32>,
}

impl Log<'_> {
    /// Once every part is parsed.
    fn finish(mut self) -> Result<Outcome, String> {
        let parts = Arc::into_inner(self.parts).expect("every part is parsed");
        let actual = parts.crc32();
        if let Some(expected) = self.crc32.filter(|&expected| expected != actual) {
            return Err(wrong_crc32(&self.path, expected, actual));
        }
        if self.content.needs_checksum() {
            if self.content.size() == self.size {
                self.content.set_crc32(actual);
            } else {
                // The archive did not tell the size.
                self.content = LogContent::known(actual, self.size);
            }
        }
        let shards = parts.log.finish();
        Ok(Outcome::log(&self.name, self.size, self.content, shards))
    }
}

struct LogParts<'a> {
    log: Box<dyn Parts + 'a>,
    /// The position, checksum and length of every part.
    crcs: Mutex<Vec<(usize, u32, u64)>>,
}

impl LogParts<'_> {
    fn parse(&self, index: usize, lines: &[u8]) {
        let crc = (index, simd_core::crc32(lines, 0), lines.len() as u64);
        self.crcs.lock().unwrap().push(crc);
        self.log.parse(index, lines);
    }

    fn crc32(&self) -> u32 {
        let mut crcs = self.crcs.lock().unwrap();
        crcs.sort_unstable();
        crcs.iter().fold(0, |crc, &(_, next, len)| {
            simd_core::crc32_combine(crc, next, len)
        })
    }
}

/// What every entry of one archive shares.
#[derive(Clone, Copy)]
struct Pipeline<'a> {
    import: &'a Import<'a>,
    /// Buffers that were parsed.
    free: &'a Mutex<Vec<Vec<u8>>>,
    /// Parts and nested archives that were handed out and are not finished.
    parts_left: &'a AtomicUsize,
    archives_left: &'a AtomicUsize,
    /// What nested archives gave, by their entry's position.
    nested: &'a Mutex<Vec<(usize, Outcome)>>,
}

struct EntrySink<'e, 's> {
    pipeline: Pipeline<'s>,
    scope: &'e Scope<'s>,
    archives: &'e Scope<'s>,
    order: usize,
    item: Item<'e>,
    size: Option<u64>,
    /// Known after the first bytes.
    kind: Option<FileKind>,
    parts: Option<Arc<LogParts<'s>>>,
    /// Parts handed out.
    count: usize,
    /// Bytes that were not handed out yet: either copied ones, or others that are still in the
    /// decoder's dictionary.
    bytes: Vec<u8>,
    kept: Option<Span>,
    keeper: Option<Keeper>,
    part_size: usize,
    /// Size at which `bytes` is cut.
    target: usize,
    written: u64,
    content: Arc<LogContent>,
    /// The checksum of an entry that is not a log.
    crc32: u32,
}

impl<'e, 's> EntrySink<'e, 's> {
    fn new(
        pipeline: Pipeline<'s>,
        scope: &'e Scope<'s>,
        archives: &'e Scope<'s>,
        order: usize,
        item: Item<'e>,
        size: Option<u64>,
    ) -> Self {
        Self {
            pipeline,
            scope,
            archives,
            order,
            item,
            size,
            kind: None,
            parts: None,
            count: 0,
            bytes: Vec::with_capacity(HEAD_BYTES),
            kept: None,
            keeper: None,
            part_size: 0,
            target: 0,
            written: 0,
            content: item.content.clone(),
            crc32: 0,
        }
    }

    fn classify(&mut self) -> io::Result<()> {
        let kind = file_kind(self.item.name, &self.bytes);
        self.kind = Some(kind);
        match kind {
            FileKind::Log(kind) => {
                let log = parts(kind, self.size, self.pipeline.import);
                self.parts = Some(Arc::new(LogParts {
                    log,
                    crcs: Mutex::default(),
                }));
                self.part_size = part_size(kind);
                self.target = self.part_size;
                let mut buffer = self.pipeline.free.lock().unwrap().pop().unwrap_or_default();
                buffer.extend_from_slice(&self.bytes);
                self.bytes = buffer;
            }
            FileKind::Zip | FileKind::Gzip | FileKind::Archive => {
                self.crc32 = simd_core::crc32(&self.bytes, 0);
                if let Some(size) = self.size.and_then(|size| usize::try_from(size).ok()) {
                    self.bytes
                        .try_reserve_exact(size.saturating_sub(self.bytes.len()))
                        .map_err(io::Error::other)?;
                }
            }
            _ => {
                self.crc32 = simd_core::crc32(&self.bytes, 0);
                self.bytes.clear();
            }
        }
        Ok(())
    }

    /// Hands out the copied bytes up to `end` as a part of the log.
    fn send_copied(&mut self, end: usize) {
        let free = self.pipeline.free;
        let mut next = free.lock().unwrap().pop().unwrap_or_default();
        next.extend_from_slice(&self.bytes[end..]);
        self.bytes.truncate(end);
        let mut lines = std::mem::replace(&mut self.bytes, next);
        self.target = self.part_size.max(self.bytes.len() + 1);
        let largest = self.part_size * 2;
        self.send_part(move |parse| {
            parse(&lines);
            lines.clear();
            if lines.capacity() <= largest {
                free.lock().unwrap().push(lines);
            }
        });
    }

    /// Hands out a part of the log: `part` calls what it gets with the lines.
    fn send_part(&mut self, part: impl FnOnce(&mut dyn FnMut(&[u8])) + Send + 's) {
        let parts_left = self.pipeline.parts_left;
        let limit = pool_core::threads() * PARTS_AHEAD;
        self.scope.help_until(|| parts_left.load(Relaxed) < limit);
        parts_left.fetch_add(1, Relaxed);

        let parts = self.parts.clone().expect("the entry is a log");
        let index = self.count;
        self.count += 1;
        self.scope.spawn(move |_| {
            part(&mut |lines| parts.parse(index, lines));
            drop(parts);
            parts_left.fetch_sub(1, Relaxed);
        });
    }

    fn add_copied(&mut self, mut data: &[u8]) -> io::Result<()> {
        while !data.is_empty() {
            let take = (self.target - self.bytes.len()).min(data.len());
            self.bytes.extend_from_slice(&data[..take]);
            data = &data[take..];
            if self.bytes.len() == self.target {
                if let Some(last) = simd_core::rfind_byte(&self.bytes, b'\n') {
                    self.send_copied(last + 1);
                } else {
                    // A log line may exceed a part. Keep exactly
                    // that line together rather than dropping its tail.
                    self.bytes
                        .try_reserve(self.target)
                        .map_err(io::Error::other)?;
                    self.target *= 2;
                }
            }
        }
        Ok(())
    }

    /// Adds bytes that need no copy, but for the line that copied ones began.
    fn add_kept(&mut self, mut span: Span) -> io::Result<()> {
        if let Some(mut kept) = self.kept.take() {
            match kept.join(span) {
                Ok(()) => span = kept,
                Err(next) => {
                    // The dictionary went on at its start.
                    self.copy_kept(kept)?;
                    span = next;
                }
            }
        }
        if !self.bytes.is_empty() {
            let Some(end) = simd_core::find_byte(&span, b'\n') else {
                return self.add_copied(&span);
            };
            let rest = span.split_off(end + 1);
            self.add_copied(&span)?;
            if !self.bytes.is_empty() {
                self.send_copied(self.bytes.len());
            }
            span = rest;
        }
        if span.len() < self.part_size {
            self.kept = Some(span);
            return Ok(());
        }
        match simd_core::rfind_byte(&span, b'\n') {
            Some(last) => {
                self.kept = Some(span.split_off(last + 1));
                self.send_part(move |parse| parse(&span));
                Ok(())
            }
            None => self.add_copied(&span),
        }
    }

    /// Hands out the whole lines of `kept` and copies the rest.
    fn copy_kept(&mut self, mut kept: Span) -> io::Result<()> {
        let lines = simd_core::rfind_byte(&kept, b'\n').map_or(0, |last| last + 1);
        let rest = kept.split_off(lines);
        if lines > 0 {
            self.send_part(move |parse| parse(&kept));
        }
        self.add_copied(&rest)
    }

    /// Hands out a whole archive that is an entry of this one.
    fn send_archive(&mut self) {
        let Pipeline {
            import,
            archives_left,
            nested,
            ..
        } = self.pipeline;
        self.archives
            .help_until(|| archives_left.load(Relaxed) < pool_core::threads());
        archives_left.fetch_add(1, Relaxed);

        let Item {
            name, path, depth, ..
        } = self.item;
        let (order, name, path) = (self.order, name.to_string(), path.to_string());
        let (bytes, content) = (std::mem::take(&mut self.bytes), self.content.clone());
        self.archives.spawn(move |_| {
            let item = Item {
                name: &name,
                path: &path,
                content: &content,
                depth,
            };
            let outcome = read_bytes(item, Cow::Owned(bytes), import);
            nested.lock().unwrap().push((order, outcome));
            archives_left.fetch_sub(1, Relaxed);
        });
    }

    /// The log, if the entry is one. The archive may have an unchecked CRC-32 for it.
    fn finish(mut self, crc32: Option<u32>) -> Result<Option<Log<'s>>, String> {
        if self.kind.is_none() {
            self.classify().map_err(|error| error.to_string())?;
        }
        if self.parts.is_none() {
            if let Some(expected) = crc32.filter(|&expected| expected != self.crc32) {
                return Err(wrong_crc32(self.item.path, expected, self.crc32));
            }
            if self.content.needs_checksum() {
                if self.size.is_some() {
                    self.content.set_crc32(self.crc32);
                } else {
                    self.content = LogContent::known(self.crc32, self.written);
                }
            }
        }
        match self.kind.unwrap() {
            FileKind::Log(_) => {
                if let Some(kept) = self.kept.take() {
                    self.send_part(move |parse| parse(&kept));
                }
                if !self.bytes.is_empty() {
                    self.send_copied(self.bytes.len());
                }
                let (size, content) = (self.written, self.content);
                Ok(self.parts.map(|parts| Log {
                    name: self.item.name.to_string(),
                    path: self.item.path.to_string(),
                    size,
                    content,
                    parts,
                    crc32,
                }))
            }
            FileKind::Zip | FileKind::Gzip | FileKind::Archive => {
                self.send_archive();
                Ok(None)
            }
            _ => Ok(None),
        }
    }
}

impl Write for EntrySink<'_, '_> {
    fn write(&mut self, mut data: &[u8]) -> io::Result<usize> {
        let len = data.len();
        self.written += len as u64;
        if !self.pipeline.import.progress.add(len as u64) {
            return Err(io::Error::other(CANCELLED));
        }
        if self.kind.is_none() {
            let take = (HEAD_BYTES - self.bytes.len()).min(data.len());
            self.bytes.extend_from_slice(&data[..take]);
            data = &data[take..];
            if self.bytes.len() < HEAD_BYTES {
                return Ok(len);
            }
            self.classify()?;
        }
        match self.kind.unwrap() {
            FileKind::Log(_) => match self.keeper.as_ref().and_then(|keeper| keeper.keep(data)) {
                Some(span) => self.add_kept(span)?,
                None => {
                    if let Some(kept) = self.kept.take() {
                        self.copy_kept(kept)?;
                    }
                    self.add_copied(data)?;
                }
            },
            FileKind::Zip | FileKind::Gzip | FileKind::Archive => {
                self.crc32 = simd_core::crc32(data, self.crc32);
                self.bytes.extend_from_slice(data)
            }
            _ => self.crc32 = simd_core::crc32(data, self.crc32),
        }
        Ok(len)
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}
