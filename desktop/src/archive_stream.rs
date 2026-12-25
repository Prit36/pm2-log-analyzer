//! Parsing the logs of an archive while it decodes.
//!
//! The thread that decodes cuts each log into small parts of whole lines, which the pool parses
//! at once. When the pool falls behind, that thread parses some of them itself.

use std::io::{self, Write};
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};

use archive_core::Reader;
use inflate_core::{Gunzip, Inflater};
use pool_core::Scope;

use super::*;
use crate::chunk_logs::{part_size, parts, Parts};
use unrar_rs::{Keeper, Span};

const SNIFF_SIZE: usize = 4096;
/// Parts per thread that wait or are parsed.
const PARTS_AHEAD: usize = 3;

/// Visits one entry: its position in archive order, name, declared size, identity and data.
type EntryVisitor<'v> = dyn FnMut(
        usize,
        &str,
        Option<u64>,
        Arc<LogContent>,
        extended_archive::EntryData<'_>,
    ) -> Result<(), String>
    + 'v;

#[expect(
    clippy::too_many_arguments,
    reason = "the pipeline threads the archive, its options, and the progress ticker"
)]
pub(super) fn pipeline(
    name: &str,
    path: &str,
    source: extended_archive::ArchiveSource,
    file: Option<&Arc<ArchiveFile>>,
    depth: usize,
    options: &Pm2ShardOptions,
    progress: &SharedProgress<'_>,
    cpus: usize,
) -> IngestPipelineOutcome {
    let threads = cpus.div_ceil(progress.archive_count);
    run(
        path,
        entry_in_archive,
        depth,
        options,
        progress,
        cpus,
        move |visit| {
            extended_archive::for_each_stream_nested_first(
                name,
                source,
                threads,
                |order, entry, data| {
                    let content = progress.entry_content(file, order, &entry);
                    if !progress.claim(&content) {
                        return data.skip();
                    }
                    visit(order, entry.name, entry.size, content, data)
                },
            )
        },
    )
}

fn entry_in_archive(archive_path: &str, entry_name: &str) -> String {
    format!("{archive_path}/{entry_name}")
}

/// Parse one deflated ZIP entry while it decodes instead of
/// inflating it into a buffer the size of the whole entry.
#[expect(
    clippy::too_many_arguments,
    reason = "the pipeline threads the archive, its options, and the progress ticker"
)]
pub(super) fn pipeline_zip_entry(
    path: &str,
    entry: &archive::ZipEntryMeta,
    content: Arc<LogContent>,
    compressed: &[u8],
    depth: usize,
    options: &Pm2ShardOptions,
    progress: &SharedProgress<'_>,
    cpus: usize,
) -> IngestPipelineOutcome {
    run(
        path,
        |path, _| path.to_string(),
        depth,
        options,
        progress,
        cpus,
        |visit| {
            let mut decoder = Reader::new(compressed, Inflater::new(), u64::MAX);
            visit(
                0,
                &entry.name,
                Some(entry.uncompressed_size as u64),
                content,
                extended_archive::EntryData::Reader(&mut decoder),
            )
        },
    )
}

/// Parse one nested GZIP member while it decodes instead of inflating
/// it into a buffer the size of its output.
#[expect(
    clippy::too_many_arguments,
    reason = "the pipeline threads the archive, its options, and the progress ticker"
)]
pub(super) fn pipeline_gzip_entry(
    name: &str,
    path: &str,
    gz_bytes: &[u8],
    content: Arc<LogContent>,
    depth: usize,
    options: &Pm2ShardOptions,
    progress: &SharedProgress<'_>,
    cpus: usize,
) -> IngestPipelineOutcome {
    let size = content.size();
    run(
        path,
        |gz_path, _| gz_path.to_string(),
        depth,
        options,
        progress,
        cpus,
        |visit| {
            let mut decoder = Reader::new(gz_bytes, Gunzip::new(), u64::MAX);
            visit(
                0,
                name,
                Some(size),
                content,
                extended_archive::EntryData::Reader(&mut decoder),
            )
        },
    )
}

/// Decodes on this thread.
fn run(
    path: &str,
    entry_path: fn(&str, &str) -> String,
    depth: usize,
    options: &Pm2ShardOptions,
    progress: &SharedProgress<'_>,
    cpus: usize,
    produce: impl FnOnce(&mut EntryVisitor<'_>) -> Result<(), String>,
) -> IngestPipelineOutcome {
    let free = Mutex::default();
    let (parts_left, archives_left) = (AtomicUsize::new(0), AtomicUsize::new(0));
    let nested = Mutex::new(Vec::new());
    let mut logs = Vec::new();
    let pipeline = Pipeline {
        depth,
        options,
        progress,
        cpus,
        free: &free,
        parts_left: &parts_left,
        archives_left: &archives_left,
        nested: &nested,
    };
    // Nested archives have a scope of their own, so that this thread does not start one of them
    // while it only has to wait for a part.
    let result = pool_core::scope(|archives| {
        pool_core::scope(|scope| {
            produce(&mut |order, entry_name, size, content, data| {
                let entry_path = entry_path(path, entry_name);
                let mut sink = EntrySink::new(
                    pipeline,
                    scope,
                    archives,
                    order,
                    entry_name,
                    &entry_path,
                    size,
                    content,
                );
                sink.keeper = data.keeper();
                let (written, crc32) = data.copy_unchecked(&mut sink)?;
                if size.is_some_and(|expected| expected != written) {
                    return Err(format!("Incomplete archive entry: {entry_name}"));
                }
                logs.extend(sink.finish(crc32)?.map(|log| (order, log)));
                Ok(())
            })
        })
    });
    if let Err(error) = result {
        return failed(path, error);
    }
    // The entries' positions restore archive order, which cron pairing and unmatched samples
    // rely on even when nested archives decode first.
    let logs = pool_core::map(logs, |(order, log): (usize, Log<'_>)| {
        let Log {
            file,
            mut content,
            parts,
            crc32,
        } = log;
        let parts = Arc::into_inner(parts).expect("every part is parsed");
        let actual = parts.crc32();
        if let Some(expected) = crc32.filter(|&expected| expected != actual) {
            return Err(wrong_crc32(&file.path, expected, actual));
        }
        if content.needs_checksum() {
            if content.size() == file.size {
                content.set_crc32(actual);
            } else {
                // The archive did not tell the size.
                content = LogContent::known(actual, file.size);
            }
        }
        let logs = vec![ParsedLog {
            file,
            content,
            shards: parts.log.finish(),
        }];
        Ok((
            order,
            IngestPipelineOutcome {
                logs,
                ..IngestPipelineOutcome::default()
            },
        ))
    });
    let mut outcomes = match logs.into_iter().collect::<Result<Vec<_>, _>>() {
        Ok(outcomes) => outcomes,
        Err(error) => return failed(path, error),
    };
    outcomes.append(&mut nested.lock().unwrap());
    outcomes.sort_by_key(|(order, _)| *order);
    let mut outcome = IngestPipelineOutcome::default();
    for (_, entry) in outcomes {
        outcome.merge(entry);
    }
    outcome
}

fn wrong_crc32(path: &str, expected: u32, actual: u32) -> String {
    format!("data CRC mismatch for {path}: expected {expected:#010x}, got {actual:#010x}")
}

/// A log whose parts were handed out.
struct Log<'a> {
    file: NativeFileInfo,
    content: Arc<LogContent>,
    parts: Arc<LogParts<'a>>,
    /// What the archive says about it.
    crc32: Option<u32>,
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
    depth: usize,
    options: &'a Pm2ShardOptions,
    progress: &'a SharedProgress<'a>,
    cpus: usize,
    /// Buffers that were parsed.
    free: &'a Mutex<Vec<Vec<u8>>>,
    /// Parts and nested archives that were handed out and are not finished.
    parts_left: &'a AtomicUsize,
    archives_left: &'a AtomicUsize,
    /// What nested archives gave, by their entry's position.
    nested: &'a Mutex<Vec<(usize, IngestPipelineOutcome)>>,
}

fn failed(path: &str, error: String) -> IngestPipelineOutcome {
    IngestPipelineOutcome {
        archive_errors: vec![(
            path.into(),
            format!("Failed to read archive '{path}': {error}"),
        )],
        ..IngestPipelineOutcome::default()
    }
}

struct EntrySink<'e, 's> {
    pipeline: Pipeline<'s>,
    scope: &'e Scope<'s>,
    archives: &'e Scope<'s>,
    order: usize,
    name: &'e str,
    path: &'e str,
    size: Option<u64>,
    category: Option<LogCategory>,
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
    #[expect(
        clippy::too_many_arguments,
        reason = "an entry has this many properties"
    )]
    fn new(
        pipeline: Pipeline<'s>,
        scope: &'e Scope<'s>,
        archives: &'e Scope<'s>,
        order: usize,
        name: &'e str,
        path: &'e str,
        size: Option<u64>,
        content: Arc<LogContent>,
    ) -> Self {
        Self {
            pipeline,
            scope,
            archives,
            order,
            name,
            path,
            size,
            category: None,
            parts: None,
            count: 0,
            bytes: Vec::with_capacity(SNIFF_SIZE),
            kept: None,
            keeper: None,
            part_size: 0,
            target: 0,
            written: 0,
            content,
            crc32: 0,
        }
    }

    fn classify(&mut self) -> io::Result<()> {
        let category = classifier::classify_file_or_entry(self.name, &self.bytes);
        self.category = Some(category);
        match category {
            LogCategory::Pm2 | LogCategory::Mongo | LogCategory::Nginx => {
                let Pipeline {
                    options, progress, ..
                } = self.pipeline;
                let log = parts(category, self.size, options, progress).ok_or_else(|| {
                    io::Error::new(io::ErrorKind::Interrupted, "Nginx import cancelled")
                })?;
                self.parts = Some(Arc::new(LogParts {
                    log,
                    crcs: Mutex::default(),
                }));
                self.part_size = part_size(category);
                self.target = self.part_size;
                let mut buffer = self.pipeline.free.lock().unwrap().pop().unwrap_or_default();
                buffer.extend_from_slice(&self.bytes);
                self.bytes = buffer;
            }
            LogCategory::Zip | LogCategory::Gzip | LogCategory::Archive => {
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
            depth,
            options,
            progress,
            cpus,
            archives_left,
            nested,
            ..
        } = self.pipeline;
        self.archives
            .help_until(|| archives_left.load(Relaxed) < pool_core::threads());
        archives_left.fetch_add(1, Relaxed);

        let (order, name, path) = (self.order, self.name.to_string(), self.path.to_string());
        let (bytes, content) = (std::mem::take(&mut self.bytes), self.content.clone());
        self.archives.spawn(move |_| {
            let bytes = Cow::Owned(bytes);
            let outcome = pipeline_archive_bytes(
                &name,
                &path,
                bytes,
                &content,
                depth + 1,
                options,
                progress,
                cpus,
            );
            nested.lock().unwrap().push((order, outcome));
            archives_left.fetch_sub(1, Relaxed);
        });
    }

    /// The log, if the entry is one. The archive may have an unchecked CRC-32 for it.
    fn finish(mut self, crc32: Option<u32>) -> Result<Option<Log<'s>>, String> {
        if self.category.is_none() {
            self.classify().map_err(|error| error.to_string())?;
        }
        if self.parts.is_none() {
            if let Some(expected) = crc32.filter(|&expected| expected != self.crc32) {
                return Err(wrong_crc32(self.path, expected, self.crc32));
            }
            if self.content.needs_checksum() {
                if self.size.is_some() {
                    self.content.set_crc32(self.crc32);
                } else {
                    self.content = LogContent::known(self.crc32, self.written);
                }
            }
        }
        match self.category.unwrap() {
            category @ (LogCategory::Pm2 | LogCategory::Mongo | LogCategory::Nginx) => {
                if let Some(kept) = self.kept.take() {
                    self.send_part(move |parse| parse(&kept));
                }
                if !self.bytes.is_empty() {
                    self.send_copied(self.bytes.len());
                }
                let file = NativeFileInfo {
                    name: file_name_of(self.name),
                    path: self.path.to_string(),
                    size: self.written,
                    category: category_label(category).to_string(),
                };
                let content = self.content;
                Ok(self.parts.map(|parts| Log {
                    file,
                    content,
                    parts,
                    crc32,
                }))
            }
            LogCategory::Zip | LogCategory::Gzip | LogCategory::Archive => {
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
        self.pipeline.progress.add(len as u64);
        if self.category.is_none() {
            let take = (SNIFF_SIZE - self.bytes.len()).min(data.len());
            self.bytes.extend_from_slice(&data[..take]);
            data = &data[take..];
            if self.bytes.len() < SNIFF_SIZE {
                return Ok(len);
            }
            self.classify()?;
        }
        match self.category.unwrap() {
            LogCategory::Pm2 | LogCategory::Mongo | LogCategory::Nginx => {
                match self.keeper.as_ref().and_then(|keeper| keeper.keep(data)) {
                    Some(span) => self.add_kept(span)?,
                    None => {
                        if let Some(kept) = self.kept.take() {
                            self.copy_kept(kept)?;
                        }
                        self.add_copied(data)?;
                    }
                }
            }
            LogCategory::Zip | LogCategory::Gzip | LogCategory::Archive => {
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
