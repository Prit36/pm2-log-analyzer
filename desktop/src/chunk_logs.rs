//! Parsing one large compressed log while it decodes.
//!
//! The lines of a log are parsed in small parts, soon after they are decoded and while they are
//! still in a cache, so the decompressed log never exists as a whole. A deflated log decodes on
//! all threads, and each of them parses what it decoded. Every other format decodes in order,
//! and hands its parts to [`Parts`].

use std::collections::BTreeMap;

use super::*;
use crate::par_inflate::{chunk_count, inflate_into, Chunk, Output};

/// Unread lines kept as samples per log, like one engine keeps.
const SAMPLES: usize = 40;
/// Chunks one MongoDB engine parses in a row.
const MONGO_CHUNKS: usize = 4;

/// Parses the parts of one log, which come in any order and hold whole lines.
trait Lines: Sync {
    /// What each thread keeps between its parts.
    type Worker: Send;
    fn worker(&self) -> Self::Worker;
    /// Parse the part at `index`.
    fn parse(&self, worker: &mut Self::Worker, index: usize, lines: &[u8]);
    /// Put together what the workers have.
    fn finish(self, workers: Vec<Self::Worker>) -> LogShards;
}

/// Hands the chunks of a deflated log to its parser.
struct Chunks<'a, L> {
    lines: L,
    progress: &'a SharedProgress<'a>,
}

impl<L: Lines> Output for Chunks<'_, L> {
    type Worker = (Vec<u8>, L::Worker);
    const LINES: bool = true;

    fn worker(&self) -> Self::Worker {
        (Vec::new(), self.lines.worker())
    }

    fn take(
        &self,
        (buffer, worker): &mut Self::Worker,
        chunk: Chunk,
        fill: &mut dyn FnMut(&mut [u8]),
    ) {
        whole_lines(buffer, &chunk, fill);
        self.lines.parse(worker, chunk.index, buffer);
        self.progress.add(chunk.len as u64);
    }
}

/// A log whose parts are cut by a decoder and parsed by any thread.
pub trait Parts: Send + Sync {
    /// Parse the part at `index`.
    fn parse(&self, index: usize, lines: &[u8]);
    /// What the log gives once every part was parsed.
    fn finish(self: Box<Self>) -> LogShards;
}

struct PartsOf<L: Lines> {
    lines: L,
    /// Workers no thread uses now.
    idle: Mutex<Vec<L::Worker>>,
}

impl<L: Lines + Send> Parts for PartsOf<L> {
    fn parse(&self, index: usize, lines: &[u8]) {
        let idle = self.idle.lock().unwrap().pop();
        let mut worker = idle.unwrap_or_else(|| self.lines.worker());
        self.lines.parse(&mut worker, index, lines);
        self.idle.lock().unwrap().push(worker);
    }

    fn finish(self: Box<Self>) -> LogShards {
        self.lines.finish(self.idle.into_inner().unwrap())
    }
}

/// How many bytes a part of a log should have.
pub fn part_size(category: LogCategory) -> usize {
    // Every part of a MongoDB log gets an engine, which knows nothing of the lines before it.
    if category == LogCategory::Mongo {
        2 << 20
    } else {
        512 << 10
    }
}

/// A parser for the parts of a log of about `size` bytes. `None` when it is not a log, or its
/// import was cancelled.
pub fn parts<'a>(
    category: LogCategory,
    size: Option<u64>,
    options: &'a Pm2ShardOptions,
    progress: &'a SharedProgress<'a>,
) -> Option<Box<dyn Parts + 'a>> {
    fn boxed<'a, L: Lines<Worker: 'a> + Send + 'a>(lines: L) -> Option<Box<dyn Parts + 'a>> {
        Some(Box::new(PartsOf {
            lines,
            idle: Mutex::default(),
        }))
    }
    match category {
        LogCategory::Pm2 => {
            let size = size
                .and_then(|size| usize::try_from(size).ok())
                .unwrap_or(0);
            boxed(Pm2Lines::new(options, size))
        }
        LogCategory::Nginx => boxed(NginxLines::new(progress)?),
        LogCategory::Mongo => boxed(MongoLines::default()),
        _ => None,
    }
}

/// Write a chunk behind the line it finishes; `buffer` then holds whole lines.
fn whole_lines(buffer: &mut Vec<u8>, chunk: &Chunk, fill: &mut dyn FnMut(&mut [u8])) {
    let unfinished = chunk.unfinished.len();
    // Only what the last chunk did not reach is zeroed.
    buffer.resize(unfinished + chunk.len, 0);
    buffer[..unfinished].copy_from_slice(chunk.unfinished);
    fill(&mut buffer[unfinished..]);
    if !chunk.last {
        let end = simd_core::rfind_byte(&buffer[unfinished..], b'\n');
        buffer.truncate(end.map_or(0, |at| unfinished + at + 1));
    }
}

/// What a chunk of PM2 lines gives that must stay in log order: cron events and samples of
/// unread lines.
type Ordered = (Vec<pm2_core::CronEv>, Vec<Vec<u8>>);

/// PM2 lines, parsed by one engine per worker.
struct Pm2Lines<'a> {
    options: &'a Pm2ShardOptions,
    /// Expected bytes per worker.
    share: usize,
    ordered: Mutex<BTreeMap<usize, Ordered>>,
}

impl<'a> Pm2Lines<'a> {
    fn new(options: &'a Pm2ShardOptions, size: usize) -> Self {
        let workers = size
            .div_ceil(part_size(LogCategory::Pm2))
            .clamp(1, pool_core::threads());
        Self {
            options,
            share: size / workers,
            ordered: Mutex::default(),
        }
    }
}

impl Lines for Pm2Lines<'_> {
    type Worker = pm2_core::Pm2Engine;

    fn worker(&self) -> Self::Worker {
        let mut engine = pm2_core::Pm2Engine::new();
        engine.begin_lines(self.share);
        engine
    }

    fn parse(&self, engine: &mut Self::Worker, index: usize, lines: &[u8]) {
        let ordered = engine.parse_lines(lines);
        engine.settle_streams(self.options.mode);
        if !ordered.0.is_empty() || !ordered.1.is_empty() {
            self.ordered.lock().unwrap().insert(index, ordered);
        }
    }

    fn finish(self, workers: Vec<Self::Worker>) -> LogShards {
        let mut cron = Vec::new();
        let mut samples = Vec::new();
        for (events, unread) in self.ordered.into_inner().unwrap().into_values() {
            cron.extend(events);
            samples.extend(unread);
        }
        samples.truncate(SAMPLES);
        let engines = pool_core::map(workers, |mut engine| {
            engine.finish_streams();
            let partial = self.options.reaggregate(&mut engine);
            (engine, partial)
        });
        let mut shards = LogShards::default();
        (shards.pm2, shards.pm2_partials) = engines.into_iter().unzip();
        if let Some(first) = shards.pm2.first_mut() {
            first.set_ordered(cron, samples);
        }
        shards
    }
}

/// Nginx lines, parsed by one engine per worker.
struct NginxLines<'a> {
    progress: &'a SharedProgress<'a>,
    /// Samples of unread lines by part.
    samples: Mutex<BTreeMap<usize, Vec<String>>>,
}

impl<'a> NginxLines<'a> {
    /// `None` once the import is cancelled.
    fn new(progress: &'a SharedProgress<'a>) -> Option<Self> {
        let is_cancelled = progress.nginx.is_some_and(|context| !context.prepare());
        (!is_cancelled).then(|| Self {
            progress,
            samples: Mutex::default(),
        })
    }
}

impl Lines for NginxLines<'_> {
    type Worker = nginx_core::Engine;

    fn worker(&self) -> Self::Worker {
        Default::default()
    }

    fn parse(&self, engine: &mut Self::Worker, index: usize, lines: &[u8]) {
        // A cancelled import drops what was parsed.
        if self
            .progress
            .nginx
            .is_some_and(|context| !context.current())
        {
            return;
        }
        engine.feed_slice(lines);
        engine.end_source();
        let samples = std::mem::take(engine.unread_samples());
        if !samples.is_empty() {
            self.samples.lock().unwrap().insert(index, samples);
        }
    }

    fn finish(self, workers: Vec<Self::Worker>) -> LogShards {
        let mut shards = LogShards {
            nginx: workers,
            ..LogShards::default()
        };
        if let Some(first) = shards.nginx.first_mut() {
            let samples = self.samples.into_inner().unwrap().into_values().flatten();
            *first.unread_samples() = samples.take(SAMPLES).collect();
        }
        shards
    }
}

/// MongoDB engines merged in log order, while the lines of later ones are still parsed.
#[derive(Default)]
pub struct MongoMerge {
    /// The engine whose turn it is.
    next: usize,
    waiting: BTreeMap<usize, mongo_core::MongoEngine>,
    merged: Option<mongo_core::MongoEngine>,
    merging: bool,
}

impl MongoMerge {
    /// Add the engine at `index`, and merge every engine whose turn it is.
    pub fn add(merge: &Mutex<Self>, index: usize, engine: mongo_core::MongoEngine) {
        let mut state = merge.lock().unwrap();
        state.waiting.insert(index, engine);
        if state.merging {
            return;
        }
        state.merging = true;
        loop {
            let next = state.next;
            let Some(engine) = state.waiting.remove(&next) else {
                break;
            };
            state.next += 1;
            let merged = state.merged.take();
            drop(state);
            let merged = match merged {
                Some(mut merged) => {
                    merged.merge(engine);
                    merged
                }
                None => engine,
            };
            state = merge.lock().unwrap();
            state.merged = Some(merged);
        }
        state.merging = false;
    }

    /// The merged engine, once every engine was added.
    pub fn finish(merge: Mutex<Self>) -> Option<mongo_core::MongoEngine> {
        merge.into_inner().unwrap().merged
    }
}

/// MongoDB lines. Their order matters, so each part gets an engine of its own.
#[derive(Default)]
struct MongoLines {
    merge: Mutex<MongoMerge>,
    records: Arc<mongo_core::Records>,
}

impl MongoLines {
    fn parse_all<'l>(&self, index: usize, lines: impl IntoIterator<Item = &'l [u8]>) {
        let mut engine = mongo_core::MongoEngine::for_shard(Some(self.records.clone()));
        for lines in lines {
            engine.feed_slice(lines);
        }
        engine.end_shard();
        MongoMerge::add(&self.merge, index, engine);
    }
}

impl Lines for MongoLines {
    type Worker = ();

    fn worker(&self) {}

    fn parse(&self, (): &mut (), index: usize, lines: &[u8]) {
        self.parse_all(index, [lines]);
    }

    fn finish(self, _: Vec<()>) -> LogShards {
        LogShards {
            mongo: MongoMerge::finish(self.merge).into_iter().collect(),
            ..LogShards::default()
        }
    }
}

/// The chunks of a deflated MongoDB log. An engine should get more than one has, so it parses a
/// few in a row.
struct MongoChunks<'a> {
    lines: MongoLines,
    progress: &'a SharedProgress<'a>,
    chunks: usize,
    /// The lines of chunks whose neighbours are still missing, by chunk.
    waiting: Mutex<BTreeMap<usize, Vec<u8>>>,
    free: Mutex<Vec<Vec<u8>>>,
}

impl Output for MongoChunks<'_> {
    type Worker = Vec<u8>;
    const LINES: bool = true;

    fn worker(&self) -> Self::Worker {
        Vec::new()
    }

    fn take(&self, buffer: &mut Vec<u8>, chunk: Chunk, fill: &mut dyn FnMut(&mut [u8])) {
        whole_lines(buffer, &chunk, fill);
        self.progress.add(chunk.len as u64);
        let group = chunk.index / MONGO_CHUNKS;
        let range = group * MONGO_CHUNKS..((group + 1) * MONGO_CHUNKS).min(self.chunks);
        let mut waiting = self.waiting.lock().unwrap();
        waiting.insert(chunk.index, std::mem::take(buffer));
        if waiting.range(range.clone()).count() < range.len() {
            drop(waiting);
            *buffer = self.free.lock().unwrap().pop().unwrap_or_default();
            return;
        }
        let lines: Vec<_> = range.filter_map(|index| waiting.remove(&index)).collect();
        drop(waiting);

        self.lines.parse_all(group, lines.iter().map(Vec::as_slice));
        let mut free = self.free.lock().unwrap();
        free.extend(lines);
        *buffer = free.pop().unwrap_or_default();
    }
}

/// Decode and parse the raw deflate stream of one log on all threads. `None` when the
/// stream is too small for that or does not decode to `size` bytes with checksum `crc32`.
pub fn parse_deflated(
    data: &[u8],
    size: usize,
    crc32: u32,
    category: LogCategory,
    options: &Pm2ShardOptions,
    progress: &SharedProgress<'_>,
) -> Option<LogShards> {
    fn run<L: Lines>(
        lines: L,
        data: &[u8],
        size: usize,
        crc32: u32,
        progress: &SharedProgress<'_>,
    ) -> Option<LogShards> {
        let output = Chunks { lines, progress };
        let workers = inflate_into(data, size, crc32, &output)?;
        Some(
            output
                .lines
                .finish(workers.into_iter().map(|(_, worker)| worker).collect()),
        )
    }
    match category {
        LogCategory::Pm2 => run(Pm2Lines::new(options, size), data, size, crc32, progress),
        LogCategory::Nginx => run(NginxLines::new(progress)?, data, size, crc32, progress),
        LogCategory::Mongo => {
            let output = MongoChunks {
                lines: MongoLines::default(),
                progress,
                chunks: chunk_count(data),
                waiting: Mutex::default(),
                free: Mutex::default(),
            };
            inflate_into(data, size, crc32, &output)?;
            Some(output.lines.finish(Vec::new()))
        }
        _ => None,
    }
}
