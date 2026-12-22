//! Parsing one large compressed log while it decodes.
//!
//! Every worker parses the lines of a chunk right after decoding it, while the bytes are
//! still in its cache, so the decompressed log never exists as a whole.

use std::collections::BTreeMap;

use super::*;
use crate::par_inflate::{Chunk, Output, chunk_count, inflate_into};

/// Unread lines kept as samples per log, like one engine keeps.
const SAMPLES: usize = 40;
/// Chunks one MongoDB engine parses in a row.
const MONGO_CHUNKS: usize = 4;

/// Write a chunk behind the line it finishes; `buffer` then holds whole lines.
fn whole_lines(buffer: &mut Vec<u8>, chunk: &Chunk, fill: &mut dyn FnMut(&mut [u8])) {
    let unfinished = chunk.unfinished.len();
    // Only what the last chunk did not reach is zeroed.
    buffer.resize(unfinished + chunk.len, 0);
    buffer[..unfinished].copy_from_slice(chunk.unfinished);
    fill(&mut buffer[unfinished..]);
    if !chunk.last {
        let end = memchr::memrchr(b'\n', &buffer[unfinished..]);
        buffer.truncate(end.map_or(0, |at| unfinished + at + 1));
    }
}

/// What a chunk of PM2 lines gives that must stay in log order: cron events and samples of
/// unread lines.
type Ordered = (Vec<pm2_core::CronEv>, Vec<Vec<u8>>);

/// PM2 lines, parsed by one engine per worker.
struct Pm2Lines<'a> {
    options: &'a Pm2ShardOptions,
    progress: &'a SharedProgress<'a>,
    /// Expected bytes per worker.
    share: usize,
    ordered: Mutex<BTreeMap<usize, Ordered>>,
}

impl Output for Pm2Lines<'_> {
    type Worker = (Vec<u8>, pm2_core::Pm2Engine);
    const LINES: bool = true;

    fn worker(&self) -> Self::Worker {
        let mut engine = pm2_core::Pm2Engine::new();
        engine.begin_lines(self.share);
        (Vec::new(), engine)
    }

    fn take(&self, (buffer, engine): &mut Self::Worker, chunk: Chunk, fill: &mut dyn FnMut(&mut [u8])) {
        whole_lines(buffer, &chunk, fill);
        let ordered = engine.parse_lines(buffer);
        engine.settle_streams(self.options.mode);
        if !ordered.0.is_empty() || !ordered.1.is_empty() {
            self.ordered.lock().unwrap().insert(chunk.index, ordered);
        }
        self.progress.add(chunk.len as u64);
    }
}

/// Nginx lines, parsed by one engine per worker.
struct NginxLines<'a> {
    progress: &'a SharedProgress<'a>,
    /// Samples of unread lines by chunk.
    samples: Mutex<BTreeMap<usize, Vec<String>>>,
}

impl Output for NginxLines<'_> {
    type Worker = (Vec<u8>, nginx_core::Engine);
    const LINES: bool = true;

    fn worker(&self) -> Self::Worker {
        Default::default()
    }

    fn take(&self, (buffer, engine): &mut Self::Worker, chunk: Chunk, fill: &mut dyn FnMut(&mut [u8])) {
        // A cancelled import drops what was parsed.
        if self.progress.nginx.is_some_and(|context| !context.current()) {
            return;
        }
        whole_lines(buffer, &chunk, fill);
        engine.feed_slice(buffer);
        engine.end_source();
        let samples = std::mem::take(engine.unread_samples());
        if !samples.is_empty() {
            self.samples.lock().unwrap().insert(chunk.index, samples);
        }
        self.progress.add(chunk.len as u64);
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

/// MongoDB lines. Their order matters, so an engine parses a few chunks in a row.
struct MongoLines<'a> {
    progress: &'a SharedProgress<'a>,
    chunks: usize,
    /// The lines of chunks whose neighbours are still missing, by chunk.
    waiting: Mutex<BTreeMap<usize, Vec<u8>>>,
    free: Mutex<Vec<Vec<u8>>>,
    merge: Mutex<MongoMerge>,
    records: Arc<mongo_core::Records>,
}

impl Output for MongoLines<'_> {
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

        let mut engine = mongo_core::MongoEngine::for_shard(Some(self.records.clone()));
        for lines in &lines {
            engine.feed_slice(lines);
        }
        engine.end_shard();
        let mut free = self.free.lock().unwrap();
        free.extend(lines);
        *buffer = free.pop().unwrap_or_default();
        drop(free);
        MongoMerge::add(&self.merge, group, engine);
    }
}

/// Decode and parse the raw deflate stream of one log on all rayon threads. `None` when the
/// stream is too small for that or does not decode to `size` bytes with checksum `crc32`.
pub fn parse_deflated(
    data: &[u8],
    size: usize,
    crc32: u32,
    category: LogCategory,
    options: &Pm2ShardOptions,
    progress: &SharedProgress<'_>,
) -> Option<LogShards> {
    let mut shards = LogShards::default();
    match category {
        LogCategory::Pm2 => {
            let share = size / rayon::current_num_threads();
            let output = Pm2Lines { options, progress, share, ordered: Mutex::default() };
            let workers = inflate_into(data, size, crc32, &output)?;
            let mut cron = Vec::new();
            let mut samples = Vec::new();
            for (events, unread) in output.ordered.into_inner().unwrap().into_values() {
                cron.extend(events);
                samples.extend(unread);
            }
            samples.truncate(SAMPLES);
            (shards.pm2, shards.pm2_partials) = workers
                .into_par_iter()
                .map(|(_, mut engine)| {
                    engine.finish_streams();
                    let partial = options.reaggregate(&mut engine);
                    (engine, partial)
                })
                .unzip();
            shards.pm2.first_mut()?.set_ordered(cron, samples);
        }
        LogCategory::Nginx => {
            if progress.nginx.is_some_and(|context| !context.prepare()) {
                return None;
            }
            let output = NginxLines { progress, samples: Mutex::default() };
            let workers = inflate_into(data, size, crc32, &output)?;
            shards.nginx = workers.into_iter().map(|(_, engine)| engine).collect();
            let samples = output.samples.into_inner().unwrap().into_values().flatten();
            *shards.nginx.first_mut()?.unread_samples() = samples.take(SAMPLES).collect();
        }
        LogCategory::Mongo => {
            let output = MongoLines {
                progress,
                chunks: chunk_count(data),
                waiting: Mutex::default(),
                free: Mutex::default(),
                merge: Mutex::default(),
                records: Arc::default(),
            };
            inflate_into(data, size, crc32, &output)?;
            shards.mongo.extend(MongoMerge::finish(output.merge));
        }
        _ => return None,
    }
    Some(shards)
}
