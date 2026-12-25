//! Parsing one large compressed log while it decodes.
//!
//! The lines of a log are parsed in small parts, soon after they are decoded and while they are
//! still in a cache, so the decompressed log never exists as a whole. A deflated log decodes on
//! all threads, and each of them parses what it decoded. Every other format decodes in order,
//! and hands its parts to [`Parts`].

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use mongo_core::{Engine, Records};

use super::{Import, Progress, Shards};
use crate::kind::LogKind;
use crate::mongo::Merge;
use crate::par_inflate::{chunk_count, inflate_into, Chunk, Output};
use crate::{nginx, pm2};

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
    fn finish(self, workers: Vec<Self::Worker>) -> Shards;
}

/// Hands the chunks of a deflated log to its parser.
struct Chunks<'a, L> {
    lines: L,
    progress: &'a Progress<'a>,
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
        if self.progress.add(chunk.len as u64) {
            self.lines.parse(worker, chunk.index, buffer);
        }
    }
}

/// A log whose parts are cut by a decoder and parsed by any thread.
pub trait Parts: Send + Sync {
    /// Parse the part at `index`.
    fn parse(&self, index: usize, lines: &[u8]);
    /// What the log gives once every part was parsed.
    fn finish(self: Box<Self>) -> Shards;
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

    fn finish(self: Box<Self>) -> Shards {
        self.lines.finish(self.idle.into_inner().unwrap())
    }
}

/// How many bytes a part of a log should have.
pub fn part_size(kind: LogKind) -> usize {
    // Every part of a MongoDB log gets an engine, which knows nothing of the lines before it.
    if kind == LogKind::Mongo {
        2 << 20
    } else {
        512 << 10
    }
}

/// A parser for the parts of a log of about `size` bytes.
pub fn parts<'a>(kind: LogKind, size: Option<u64>, import: &'a Import<'a>) -> Box<dyn Parts + 'a> {
    fn boxed<'a, L: Lines<Worker: 'a> + Send + 'a>(lines: L) -> Box<dyn Parts + 'a> {
        Box::new(PartsOf {
            lines,
            idle: Mutex::default(),
        })
    }
    match kind {
        LogKind::Pm2 => {
            let size = size.and_then(|size| usize::try_from(size).ok());
            boxed(Pm2Lines::new(&import.filters.pm2, size.unwrap_or(0)))
        }
        LogKind::Mongo => boxed(MongoLines::default()),
        LogKind::Nginx => boxed(NginxLines::default()),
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

/// PM2 lines, parsed by one engine per worker.
struct Pm2Lines<'a> {
    filters: &'a pm2_core::Filters,
    /// Expected bytes per worker.
    share: usize,
    /// By part, because they must stay in log order.
    events: Mutex<BTreeMap<usize, pm2_core::Events>>,
}

impl<'a> Pm2Lines<'a> {
    fn new(filters: &'a pm2_core::Filters, size: usize) -> Self {
        let workers = size
            .div_ceil(part_size(LogKind::Pm2))
            .clamp(1, pool_core::threads());
        Self {
            filters,
            share: size / workers,
            events: Mutex::default(),
        }
    }
}

impl Lines for Pm2Lines<'_> {
    type Worker = pm2_core::Engine;

    fn worker(&self) -> Self::Worker {
        let mut engine = pm2_core::Engine::default();
        engine.expect(self.share, self.filters.normalize_mode);
        engine
    }

    fn parse(&self, engine: &mut Self::Worker, index: usize, lines: &[u8]) {
        engine.feed(lines);
        engine.end_log();
        let events = engine.take_events();
        self.events.lock().unwrap().insert(index, events);
    }

    fn finish(self, engines: Vec<Self::Worker>) -> Shards {
        let events = self.events.into_inner().unwrap().into_values().collect();
        Shards::Pm2(pm2::unordered(engines, events, self.filters))
    }
}

/// Nginx lines, parsed by one engine per worker.
#[derive(Default)]
struct NginxLines {
    /// Samples of the lines that could not be read, by part.
    unread: Mutex<BTreeMap<usize, Vec<String>>>,
}

impl Lines for NginxLines {
    type Worker = nginx_core::Engine;

    fn worker(&self) -> Self::Worker {
        Default::default()
    }

    fn parse(&self, engine: &mut Self::Worker, index: usize, lines: &[u8]) {
        engine.feed(lines);
        engine.end_log();
        let unread = engine.take_unread();
        if !unread.is_empty() {
            self.unread.lock().unwrap().insert(index, unread);
        }
    }

    fn finish(self, engines: Vec<Self::Worker>) -> Shards {
        let unread = self.unread.into_inner().unwrap().into_values().flatten();
        Shards::Nginx(nginx::Data {
            engines,
            unread: unread.collect(),
        })
    }
}

/// MongoDB lines. Their order matters, so each part gets an engine of its own.
#[derive(Default)]
struct MongoLines {
    merge: Mutex<Merge>,
    records: Arc<Records>,
}

impl MongoLines {
    fn parse_all<'l>(&self, index: usize, lines: impl IntoIterator<Item = &'l [u8]>) {
        let mut engine = Engine::for_part(self.records.clone());
        for lines in lines {
            engine.feed(lines);
        }
        engine.end_log();
        Merge::add(&self.merge, index, engine);
    }
}

impl Lines for MongoLines {
    type Worker = ();

    fn worker(&self) {}

    fn parse(&self, (): &mut (), index: usize, lines: &[u8]) {
        self.parse_all(index, [lines]);
    }

    fn finish(self, _: Vec<()>) -> Shards {
        Shards::Mongo(Merge::finish(self.merge).into_iter().collect())
    }
}

/// The chunks of a deflated MongoDB log. An engine should get more than one has, so it parses a
/// few in a row.
struct MongoChunks<'a> {
    lines: MongoLines,
    progress: &'a Progress<'a>,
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
    kind: LogKind,
    import: &Import,
) -> Option<Shards> {
    let progress = &import.progress;
    fn run<'a, L: Lines>(
        lines: L,
        progress: &'a Progress<'a>,
        inflate: impl FnOnce(&Chunks<'a, L>) -> Option<Vec<(Vec<u8>, L::Worker)>>,
    ) -> Option<Shards> {
        let output = Chunks { lines, progress };
        let workers = inflate(&output)?.into_iter().map(|(_, worker)| worker);
        Some(output.lines.finish(workers.collect()))
    }
    match kind {
        LogKind::Pm2 => run(
            Pm2Lines::new(&import.filters.pm2, size),
            progress,
            |output| inflate_into(data, size, crc32, output),
        ),
        LogKind::Nginx => run(NginxLines::default(), progress, |output| {
            inflate_into(data, size, crc32, output)
        }),
        LogKind::Mongo => {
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
    }
}
