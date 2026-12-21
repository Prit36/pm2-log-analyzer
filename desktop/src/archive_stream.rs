use std::collections::BTreeMap;
use std::io::{self, Write};
use std::sync::mpsc::{sync_channel, Receiver, SyncSender};

use super::*;

const CHUNK_SIZE: usize = 16 * 1024 * 1024;
const BUFFER_COUNT: usize = 3;
const SNIFF_SIZE: usize = 4096;

enum Job {
    Pm2(Vec<u8>),
    Nginx(Vec<u8>),
    Mongo(Receiver<Vec<u8>>, Option<u64>),
    Nested(String, String, Vec<u8>, Arc<LogContent>),
}

enum Parsed {
    Shards(LogShards),
    Nested(IngestPipelineOutcome),
}

/// Visits one entry: its position in archive order, name, declared size, identity and data.
type EntryVisitor<'v> = dyn FnMut(usize, &str, Option<u64>, Arc<LogContent>, extended_archive::EntryData<'_>) -> Result<(), String> + 'v;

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
    let threads = cpus.min(8).div_ceil(progress.archive_count).max(1);
    run(path, entry_in_archive, depth, options, progress, cpus, move |visit| {
        extended_archive::for_each_stream_nested_first(name, source, threads, |order, entry, data| {
            let content = progress.entry_content(file, order, &entry);
            if !progress.claim(&content) {
                return data.skip();
            }
            visit(order, entry.name, entry.size, content, data)
        })
    })
}

fn entry_in_archive(archive_path: &str, entry_name: &str) -> String {
    format!("{archive_path}/{entry_name}")
}

/// Stream one deflated ZIP entry into bounded chunk parsers instead of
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
    run(path, |path, _| path.to_string(), depth, options, progress, cpus, |visit| {
        let mut decoder = flate2::read::DeflateDecoder::new(compressed);
        visit(
            0,
            &entry.name,
            Some(entry.uncompressed_size as u64),
            content,
            extended_archive::EntryData::Reader(&mut decoder),
        )
    })
}

/// Stream one nested GZIP member into bounded chunk parsers instead of inflating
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
    run(path, |gz_path, _| gz_path.to_string(), depth, options, progress, cpus, |visit| {
        let mut decoder = flate2::read::GzDecoder::new(gz_bytes);
        visit(0, name, Some(size), content, extended_archive::EntryData::Reader(&mut decoder))
    })
}

/// Decode independently of Rayon: a candidate may already occupy a pool worker,
/// and nested/batch imports must never wait for another Rayon decoder to start.
fn run(
    path: &str,
    entry_path: fn(&str, &str) -> String,
    depth: usize,
    options: &Pm2ShardOptions,
    progress: &SharedProgress<'_>,
    cpus: usize,
    produce: impl FnOnce(&mut EntryVisitor<'_>) -> Result<(), String> + Send,
) -> IngestPipelineOutcome {
    std::thread::scope(|scope| {
        let (jobs_tx, jobs_rx) = sync_channel(BUFFER_COUNT);
        let (free_tx, free_rx) = sync_channel(BUFFER_COUNT);
        for _ in 0..BUFFER_COUNT {
            free_tx.send(Vec::with_capacity(CHUNK_SIZE)).unwrap();
        }
        let producer = std::thread::Builder::new()
            .name("archive-decode".into())
            .stack_size(16 * 1024 * 1024)
            .spawn_scoped(scope, move || {
                let mut files = BTreeMap::new();
                produce(
                    &mut |order, entry_name, size, content, data| {
                        let entry_path = entry_path(path, entry_name);
                        let mut sink = EntrySink::new(
                            order,
                            entry_name,
                            &entry_path,
                            size,
                            content,
                            &jobs_tx,
                            &free_rx,
                            progress,
                        );
                        let written = data.copy_to(&mut sink)?;
                        if size.is_some_and(|expected| expected != written) {
                            return Err(format!("Incomplete archive entry: {entry_name}"));
                        }
                        if let Some(file) = sink.finish()? {
                            files.insert(order, file);
                        }
                        Ok(())
                    },
                )?;
                Ok::<_, String>(files)
            });
        let producer = match producer {
            Ok(producer) => producer,
            Err(error) => return failed(path, error.to_string()),
        };

        let parse = |job| match job {
            Job::Nginx(mut bytes) => {
                let mut shards = LogShards::default();
                if !bytes.is_empty() && !progress.nginx.is_some_and(|context| !context.current()) {
                    let mut engine = nginx_core::Engine::new();
                    engine.feed_slice(&bytes);
                    engine.end_source();
                    shards.nginx.push(engine);
                }
                bytes.clear();
                if bytes.capacity() > CHUNK_SIZE {
                    bytes = Vec::with_capacity(CHUNK_SIZE);
                }
                let _ = free_tx.send(bytes);
                Parsed::Shards(shards)
            }
            Job::Pm2(mut bytes) => {
                let mut shards = LogShards::default();
                if bytes.is_empty() {
                    // An exact chunk boundary can leave the producer holding
                    // an empty recycled buffer at the end of an entry.
                } else {
                    let mut engine = pm2_core::Pm2Engine::new();
                    let len = bytes.len() as f64;
                    engine.parse_shard(&bytes, 0.0, len, len);
                    shards.pm2_partials.push(engine.reaggregate_decoded(
                        options.mode,
                        options.status,
                        options.min_ms,
                        options.date_filter.as_bytes(),
                        true,
                    ));
                    shards.pm2.push(engine);
                }
                bytes.clear();
                if bytes.capacity() > CHUNK_SIZE {
                    bytes = Vec::with_capacity(CHUNK_SIZE);
                }
                // There are exactly BUFFER_COUNT buffers, so returning one
                // cannot fill the pool while another is still outstanding.
                let _ = free_tx.send(bytes);
                Parsed::Shards(shards)
            }
            Job::Nested(name, path, bytes, content) => Parsed::Nested(pipeline_archive_bytes(
                &name,
                &path,
                Cow::Owned(bytes),
                &content,
                depth + 1,
                options,
                progress,
                cpus,
            )),
            Job::Mongo(chunks, size) => Parsed::Shards(LogShards {
                mongo: parse_mongo_stream(chunks, size, cpus, &free_tx),
                ..LogShards::default()
            }),
        };

        let outcomes = Mutex::new(Vec::new());
        let run = |index, order, job| {
            let parsed = parse(job);
            outcomes.lock().unwrap().push(((order, index), parsed));
        };
        let queue = Arc::new(JobQueue {
            jobs: Mutex::new(jobs_rx.into_iter().enumerate()),
            waiting: Mutex::new(0),
        });
        rayon::scope(|scope| take_jobs(scope, &queue, &run));
        // Jobs finish out of order; the entry's archive position, then the job index,
        // restore archive order, which cron pairing and unmatched samples rely on even
        // when nested archives decode first.
        let mut outcomes = outcomes.into_inner().unwrap();
        outcomes.sort_unstable_by_key(|(key, _)| *key);
        let mut files = match producer.join() {
            Ok(Ok(files)) => files,
            Ok(Err(error)) => return failed(path, error),
            Err(_) => return failed(path, "Archive decoder thread failed".into()),
        };
        let mut outcome = IngestPipelineOutcome::default();
        for ((order, _), parsed) in outcomes {
            match parsed {
                Parsed::Nested(nested) => outcome.merge(nested),
                Parsed::Shards(mut shards) => {
                    if let Some((file, content)) = files.remove(&order) {
                        outcome.logs.push(ParsedLog { file, content, shards });
                    } else if let Some(log) = outcome.logs.last_mut() {
                        log.shards.append(&mut shards);
                    }
                }
            }
        }
        outcome
    })
}

/// The jobs of one archive, in the order its decoder sends them.
struct JobQueue {
    jobs: Mutex<std::iter::Enumerate<std::sync::mpsc::IntoIter<(usize, Job)>>>,
    /// Threads that wait for the next job.
    waiting: Mutex<usize>,
}

/// Threads that may wait for one archive's next job. Others are left to the logs inside
/// nested archives, which are parsed while the archive still decodes.
const WAITING_THREADS: usize = 2;

/// Run jobs until the decoder is done or enough other threads wait for it.
fn take_jobs<'s>(
    scope: &rayon::Scope<'s>,
    queue: &Arc<JobQueue>,
    run: &'s (impl Fn(usize, usize, Job) + Sync),
) {
    loop {
        let mut waiting = queue.waiting.lock().unwrap();
        if *waiting == WAITING_THREADS {
            return;
        }
        *waiting += 1;
        drop(waiting);
        let next = queue.jobs.lock().unwrap().next();
        *queue.waiting.lock().unwrap() -= 1;
        let Some((index, (order, job))) = next else {
            return;
        };
        // Another thread waits for the next job while this one runs.
        let queue = queue.clone();
        scope.spawn(move |scope| take_jobs(scope, &queue, run));
        run(index, order, job);
    }
}

/// Keep the original logical shard boundaries: a Mongo query-hash fingerprint
/// and connection metadata depend on earlier lines in that same shard. Physical
/// decoder buffers may be smaller, but must never reset those parser caches.
fn parse_mongo_stream(
    chunks: Receiver<Vec<u8>>,
    size: Option<u64>,
    cpus: usize,
    free: &SyncSender<Vec<u8>>,
) -> Vec<mongo_core::MongoEngine> {
    let plan = size
        .and_then(|size| usize::try_from(size).ok())
        .map(|size| mongo_shard_plan(size, cpus))
        .unwrap_or_else(|| vec![(0, usize::MAX)]);
    let mut shards = Vec::with_capacity(plan.len());
    let records = (plan.len() > 1).then(Arc::<mongo_core::Records>::default);
    let next_shard = || mongo_core::MongoEngine::for_shard(records.clone());
    let mut engine = next_shard();
    let mut shard_index = 0;
    let mut absolute = 0usize;
    for mut bytes in chunks {
        let mut cursor = 0;
        while cursor < bytes.len() && shard_index < plan.len() {
            let boundary = plan[shard_index].1.saturating_sub(absolute);
            if boundary < cursor {
                engine.end_shard();
                shards.push(engine);
                engine = next_shard();
                shard_index += 1;
                continue;
            }
            if boundary > bytes.len() {
                engine.feed_slice(&bytes[cursor..]);
                break;
            }
            // Like `parse_shard`, a line that straddles the boundary stays in this shard.
            let starts_line = boundary == cursor || boundary > 0 && bytes[boundary - 1] == b'\n';
            let end = if starts_line {
                boundary
            } else {
                bytes[boundary..]
                    .iter()
                    .position(|byte| *byte == b'\n')
                    .map_or(bytes.len(), |newline| boundary + newline + 1)
            };
            engine.feed_slice(&bytes[cursor..end]);
            engine.end_shard();
            shards.push(engine);
            engine = next_shard();
            shard_index += 1;
            cursor = end;
        }
        absolute += bytes.len();
        bytes.clear();
        if bytes.capacity() > CHUNK_SIZE {
            bytes = Vec::with_capacity(CHUNK_SIZE);
        }
        let _ = free.send(bytes);
    }
    engine.end_shard();
    if engine.total_lines() > 0 {
        shards.push(engine);
    }
    shards
}

fn failed(path: &str, error: String) -> IngestPipelineOutcome {
    IngestPipelineOutcome {
        archive_errors: vec![(path.into(), format!("Failed to read archive '{path}': {error}"))],
        ..IngestPipelineOutcome::default()
    }
}

struct EntrySink<'a, 'p> {
    order: usize,
    name: &'a str,
    path: &'a str,
    size: Option<u64>,
    jobs: &'a SyncSender<(usize, Job)>,
    free: &'a Receiver<Vec<u8>>,
    progress: &'a SharedProgress<'p>,
    category: Option<LogCategory>,
    bytes: Vec<u8>,
    target: usize,
    written: u64,
    progress_bytes: u64,
    mongo_chunks: Option<SyncSender<Vec<u8>>>,
    content: Arc<LogContent>,
    checksum: Option<Checksum>,
}

impl<'a, 'p> EntrySink<'a, 'p> {
    fn new(
        order: usize,
        name: &'a str,
        path: &'a str,
        size: Option<u64>,
        content: Arc<LogContent>,
        jobs: &'a SyncSender<(usize, Job)>,
        free: &'a Receiver<Vec<u8>>,
        progress: &'a SharedProgress<'p>,
    ) -> Self {
        Self {
            order,
            name,
            path,
            size,
            jobs,
            free,
            progress,
            category: None,
            bytes: Vec::with_capacity(SNIFF_SIZE),
            target: CHUNK_SIZE,
            written: 0,
            progress_bytes: 0,
            mongo_chunks: None,
            checksum: content.needs_checksum().then(Checksum::default),
            content,
        }
    }

    fn classify(&mut self) -> io::Result<()> {
        let category = classifier::classify_file_or_entry(self.name, &self.bytes);
        self.category = Some(category);
        if matches!(category, LogCategory::Pm2 | LogCategory::Mongo | LogCategory::Nginx) {
            if category == LogCategory::Nginx && self.progress.nginx.is_some_and(|context| !context.prepare()) {
                return Err(io::Error::new(io::ErrorKind::Interrupted, "Nginx import cancelled"));
            }
            if category == LogCategory::Mongo {
                let (sender, receiver) = sync_channel(BUFFER_COUNT);
                self.jobs
                    .send((self.order, Job::Mongo(receiver, self.size)))
                    .map_err(|error| io::Error::other(error.to_string()))?;
                self.mongo_chunks = Some(sender);
            }
            let mut buffer = self.free.recv().map_err(io::Error::other)?;
            buffer.extend_from_slice(&self.bytes);
            self.bytes = buffer;
        } else if matches!(
            category,
            LogCategory::Zip | LogCategory::Gzip | LogCategory::Archive
        ) {
            if let Some(size) = self.size.and_then(|size| usize::try_from(size).ok()) {
                self.bytes
                    .try_reserve_exact(size.saturating_sub(self.bytes.len()))
                    .map_err(io::Error::other)?;
            }
        } else {
            self.bytes.clear();
        }
        Ok(())
    }

    fn send_chunk(&mut self, end: usize) -> io::Result<()> {
        let tail = self.bytes[end..].to_vec();
        self.bytes.truncate(end);
        let bytes = std::mem::take(&mut self.bytes);
        self.send_buffer(bytes)?;
        self.bytes = self.free.recv().map_err(io::Error::other)?;
        self.bytes.extend_from_slice(&tail);
        self.target = CHUNK_SIZE.max(self.bytes.len().saturating_add(1));
        Ok(())
    }

    fn send_buffer(&self, bytes: Vec<u8>) -> io::Result<()> {
        if let Some(mongo) = &self.mongo_chunks {
            mongo.send(bytes).map_err(io::Error::other)
        } else {
            self.jobs
                .send((self.order, if self.category == Some(LogCategory::Nginx) { Job::Nginx(bytes) } else { Job::Pm2(bytes) }))
                .map_err(|error| io::Error::other(error.to_string()))
        }
    }

    fn finish(mut self) -> Result<Option<(NativeFileInfo, Arc<LogContent>)>, String> {
        self.progress.add(self.progress_bytes);
        if self.category.is_none() {
            self.classify().map_err(|error| error.to_string())?;
        }
        if let Some(checksum) = self.checksum.take() {
            let crc32 = checksum.0.sum();
            if self.size.is_some() {
                self.content.set_crc32(crc32);
            } else {
                self.content = LogContent::known(crc32, self.written);
            }
        }
        match self.category.unwrap() {
            category @ (LogCategory::Pm2 | LogCategory::Mongo | LogCategory::Nginx) => {
                let bytes = std::mem::take(&mut self.bytes);
                self.send_buffer(bytes).map_err(|error| error.to_string())?;
                let file = NativeFileInfo {
                    name: self
                        .name
                        .rsplit('/')
                        .next()
                        .unwrap_or(self.name)
                        .to_string(),
                    path: self.path.to_string(),
                    size: self.written,
                    category: if category == LogCategory::Pm2 {
                        "pm2"
                    } else if category == LogCategory::Mongo {
                        "mongo"
                    } else {
                        "nginx"
                    }
                    .into(),
                };
                Ok(Some((file, self.content)))
            }
            LogCategory::Zip | LogCategory::Gzip | LogCategory::Archive => {
                self.jobs
                    .send((self.order, Job::Nested(self.name.into(), self.path.into(), self.bytes, self.content)))
                    .map_err(|error| error.to_string())?;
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
        self.progress_bytes += len as u64;
        if let Some(checksum) = &mut self.checksum {
            checksum.0.update(data);
        }
        if self.progress_bytes >= 8 * 1024 * 1024 {
            self.progress.add(self.progress_bytes);
            self.progress_bytes = 0;
        }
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
                while !data.is_empty() {
                    let take = (self.target - self.bytes.len()).min(data.len());
                    self.bytes.extend_from_slice(&data[..take]);
                    data = &data[take..];
                    if self.bytes.len() == self.target {
                        if let Some(last) = self.bytes.iter().rposition(|byte| *byte == b'\n') {
                            self.send_chunk(last + 1)?;
                        } else {
                            // A log line may exceed the chunk size. Keep exactly
                            // that line together rather than dropping its tail.
                            self.target = self
                                .target
                                .checked_add(CHUNK_SIZE)
                                .ok_or_else(|| io::Error::other("Log line size overflow"))?;
                            self.bytes
                                .try_reserve_exact(CHUNK_SIZE)
                                .map_err(io::Error::other)?;
                        }
                    }
                }
            }
            LogCategory::Zip | LogCategory::Gzip | LogCategory::Archive => {
                self.bytes.extend_from_slice(data)
            }
            _ => {}
        }
        Ok(len)
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}
