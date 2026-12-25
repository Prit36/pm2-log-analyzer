//! MongoDB logs: parsing them, keeping them, and what the page asks about them.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use json_core::from_json;
use mongo_core::{MongoEngine, Records};

use crate::import::{LogContent, Progress};
use crate::log_bytes::LogBytes;
use crate::payload::{publish, PayloadRef};
use crate::shell::AppHandle;
use crate::Loaded;

/// Small enough that most shards are merged while others are still parsed.
const SHARD_BYTES: usize = 8 * 1024 * 1024;

pub type State = Mutex<Loaded<Option<MongoEngine>>>;

/// Which queries to report on: `MongoFilters` in `src/mongo/types.ts`.
pub struct Filters {
    operation: String,
    issue: String,
    min_duration_ms: u32,
    collection: String,
    search: String,
    user: String,
    client: String,
    date: String,
    order: String,
}

from_json!(Filters {
    operation,
    issue,
    min_duration_ms,
    collection,
    search,
    user,
    client,
    date,
    order,
});

/// Which page of a user's activity to list.
pub struct LogQuery {
    name: String,
    kind: String,
    oldest_first: bool,
    offset: u32,
    limit: u32,
}

from_json!(LogQuery {
    name,
    kind,
    oldest_first,
    offset,
    limit
});

fn report(engine: &MongoEngine, filters: &Filters) -> PayloadRef {
    publish(engine.reaggregate(
        &filters.operation,
        &filters.issue,
        filters.min_duration_ms,
        &filters.collection,
        &filters.search,
        &filters.user,
        &filters.client,
        &filters.date,
        &filters.order,
    ))
}

/// Engines of the parts of one log, merged in log order while later parts are still parsed.
#[derive(Default)]
pub struct Merge {
    /// The part whose turn it is.
    next: usize,
    waiting: BTreeMap<usize, MongoEngine>,
    merged: Option<MongoEngine>,
    merging: bool,
}

impl Merge {
    /// Add the engine of the part at `index`, and merge every one whose turn it is.
    pub fn add(merge: &Mutex<Self>, index: usize, engine: MongoEngine) {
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
    pub fn finish(merge: Mutex<Self>) -> Option<MongoEngine> {
        merge.into_inner().unwrap().merged
    }
}

fn merge_into(earlier: Option<MongoEngine>, later: MongoEngine) -> MongoEngine {
    match earlier {
        Some(mut engine) => {
            engine.merge(later);
            engine
        }
        None => later,
    }
}

/// Parse a log on all threads.
pub fn parse(log: LogBytes, progress: &Progress) -> Option<MongoEngine> {
    let shards = log.parts(SHARD_BYTES);
    let records = (shards.len() > 1).then(Arc::<Records>::default);
    let merge = Mutex::new(Merge::default());
    // The shards are handed out in order, so merging keeps up.
    pool_core::map(shards.into_iter().enumerate(), |(index, range)| {
        let mut engine = MongoEngine::for_shard(records.clone());
        log.read(range, |bytes| {
            engine.feed_slice(bytes);
            progress.add(bytes.len() as u64);
        });
        engine.end_shard();
        Merge::add(&merge, index, engine);
    });
    Merge::finish(merge)
}

/// Load parsed logs, next to the loaded ones or in place of them, and report on all.
pub fn load(
    state: &State,
    parsed: Vec<MongoEngine>,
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
    report(loaded.data.get_or_insert_default(), filters)
}

pub fn clear(state: &State) {
    *state.lock().unwrap() = Loaded::default();
}

/// Answer a question about the loaded logs.
fn ask<T>(app: &AppHandle, answer: impl FnOnce(&MongoEngine) -> T) -> Result<T, String> {
    let loaded = app.state().mongo.lock().unwrap();
    let engine = loaded.data.as_ref().ok_or("No MongoDB logs are loaded")?;
    Ok(answer(engine))
}

pub fn reaggregate(options: Filters, app: AppHandle) -> Result<PayloadRef, String> {
    ask(&app, |engine| report(engine, &options))
}

/// One shape, collection, client, user or index within the filters, as JSON.
pub fn detail(
    options: Filters,
    kind: String,
    key: String,
    app: AppHandle,
) -> Result<String, String> {
    ask(&app, |engine| {
        engine.detail(
            &options.operation,
            &options.issue,
            options.min_duration_ms,
            &options.collection,
            &options.search,
            &options.user,
            &options.client,
            &options.date,
            &kind,
            &key,
        )
    })
}

/// A page of what one user did within the filters, as JSON.
pub fn user_log(options: Filters, query: LogQuery, app: AppHandle) -> Result<String, String> {
    ask(&app, |engine| {
        engine.user_log(
            &options.operation,
            &options.issue,
            options.min_duration_ms,
            &options.collection,
            &options.search,
            &options.user,
            &options.client,
            &options.date,
            &query.name,
            &query.kind,
            query.oldest_first,
            query.offset,
            query.limit,
        )
    })
}

/// The raw log line of a slow query or event, as JSON.
pub fn log_line(kind: String, index: u32, app: AppHandle) -> Result<String, String> {
    ask(&app, |engine| engine.log_line(&kind, index))
}
