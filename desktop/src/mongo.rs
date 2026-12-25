//! MongoDB logs: parsing them, keeping them, and what the page asks about them.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use mongo_core::{Engine, Filters, LogQuery, Records};

use crate::commands::App;
use crate::import::{LogContent, Progress};
use crate::log_bytes::LogBytes;
use crate::payload::{publish, PayloadRef};
use crate::Loaded;

/// Small enough that most shards are merged while others are still parsed.
const SHARD_BYTES: usize = 8 * 1024 * 1024;

pub type State = Mutex<Loaded<Option<Engine>>>;

/// Engines of the parts of one log, merged in log order while later parts are still parsed.
#[derive(Default)]
pub struct Merge {
    /// The part whose turn it is.
    next: usize,
    waiting: BTreeMap<usize, Engine>,
    merged: Option<Engine>,
    merging: bool,
}

impl Merge {
    /// Add the engine of the part at `index`, and merge every one whose turn it is.
    pub fn add(merge: &Mutex<Self>, index: usize, engine: Engine) {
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
            let merged = merge_into(merged, engine);
            state = merge.lock().unwrap();
            state.merged = Some(merged);
        }
        state.merging = false;
    }

    /// The merged engine, once every part was added.
    pub fn finish(merge: Mutex<Self>) -> Option<Engine> {
        merge.into_inner().unwrap().merged
    }
}

fn merge_into(earlier: Option<Engine>, later: Engine) -> Engine {
    match earlier {
        Some(mut engine) => {
            engine.merge(later);
            engine
        }
        None => later,
    }
}

/// Parse a log on all threads.
pub fn parse(log: LogBytes, progress: &Progress) -> Option<Engine> {
    let shards = log.parts(SHARD_BYTES);
    let records = Arc::<Records>::default();
    let merge = Mutex::new(Merge::default());
    // The shards are handed out in order, so merging keeps up.
    pool_core::map(shards.into_iter().enumerate(), |(index, range)| {
        let mut engine = Engine::for_part(records.clone());
        log.read(range, |bytes| {
            if progress.add(bytes.len() as u64) {
                engine.feed(bytes);
            }
        });
        engine.end_log();
        Merge::add(&merge, index, engine);
    });
    Merge::finish(merge)
}

/// Load parsed logs, next to the loaded ones or in place of them, and report on all.
pub fn load(
    state: &State,
    parsed: Vec<Engine>,
    logs: Vec<Arc<LogContent>>,
    filters: &Filters,
    append: bool,
) -> PayloadRef {
    let mut loaded = state.lock().unwrap();
    if !append {
        *loaded = Loaded::default();
    }
    for engine in parsed {
        loaded.data = Some(merge_into(loaded.data.take(), engine));
    }
    loaded.logs.extend(logs);
    publish(mongo_core::report(
        loaded.data.get_or_insert_default(),
        filters,
    ))
}

/// Answer a question about the loaded logs.
fn ask<T>(app: &App, answer: impl FnOnce(&Engine) -> T) -> Result<T, String> {
    let loaded = app.state().mongo.lock().unwrap();
    let engine = loaded.data.as_ref().ok_or("No MongoDB logs are loaded")?;
    Ok(answer(engine))
}

pub fn report(filters: Filters, app: &App) -> Result<PayloadRef, String> {
    ask(app, |engine| publish(mongo_core::report(engine, &filters)))
}

/// One shape, collection, client, user or index within the filters, as JSON.
pub fn detail(filters: Filters, kind: String, key: String, app: &App) -> Result<String, String> {
    ask(app, |engine| {
        mongo_core::detail(engine, &filters, &kind, &key)
    })
}

/// A page of what one user did within the filters, as JSON.
pub fn user_log(filters: Filters, query: LogQuery, app: &App) -> Result<String, String> {
    ask(app, |engine| mongo_core::user_log(engine, &filters, &query))
}

/// The raw log line of a slow query or event, as JSON.
pub fn log_line(kind: String, index: u32, app: &App) -> Result<String, String> {
    ask(app, |engine| mongo_core::log_line(engine, &kind, index))
}
