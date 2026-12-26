//! PM2 logs: parsing them, keeping them, and what the page asks about them.

use std::sync::{Arc, Mutex};

use pm2_core::{
    EndpointQuery, EndpointTimeline, Endpoints, Engine, Events, Filters, Overview, Reporter,
};

use crate::commands::App;
use crate::import::{LogContent, Progress};
use crate::log_bytes::LogBytes;
use crate::payload::{publish, PayloadRef};
use crate::Loaded;

pub type State = Mutex<Loaded<Data>>;

#[derive(Default)]
pub struct Data {
    engines: Vec<Engine>,
    reporter: Reporter,
}

/// The parsed lines of a part of a log, and what they add to the report.
pub struct Shard {
    engine: Engine,
    events: Vec<Events>,
    overview: Overview,
    endpoints: Endpoints,
}

impl Shard {
    pub fn new(mut engine: Engine, filters: &Filters) -> Self {
        Self {
            events: vec![engine.take_events()],
            overview: engine.overview(),
            endpoints: engine.endpoints(filters),
            engine,
        }
    }
}

/// Parse a log on all threads.
pub fn parse(log: LogBytes, filters: &Filters, progress: &Progress) -> Vec<Shard> {
    pool_core::map(log.shards(), |range| {
        let mut engine = Engine::default();
        engine.expect(range.len(), filters.normalize_mode);
        log.read(range, |bytes| {
            if progress.add(bytes.len() as u64) {
                engine.feed(bytes);
            }
        });
        engine.end_log();
        Shard::new(engine, filters)
    })
}

/// The shards of a log whose lines the engines got in no order, but its `events` are in that of
/// the log.
pub fn unordered(engines: Vec<Engine>, events: Vec<Events>, filters: &Filters) -> Vec<Shard> {
    let mut shards = pool_core::map(engines, |engine| Shard::new(engine, filters));
    if let Some(first) = shards.first_mut() {
        first.events = events;
    }
    shards
}

/// Load parsed logs, next to the loaded ones or in place of them, and report on all.
pub fn load(
    state: &State,
    parsed: Vec<Shard>,
    logs: Vec<Arc<LogContent>>,
    filters: &Filters,
    append: bool,
) -> PayloadRef {
    let mut loaded = state.lock().unwrap();
    if !append {
        *loaded = Loaded::default();
    }
    loaded.logs.extend(logs);
    let Data { engines, reporter } = &mut loaded.data;
    let mut endpoints = pool_core::map(engines.iter_mut(), |engine| engine.endpoints(filters));
    for shard in parsed {
        reporter.add(vec![shard.overview], shard.events);
        endpoints.push(shard.endpoints);
        engines.push(shard.engine);
    }
    publish(reporter.report(&endpoints, filters))
}

/// Answer a question about the loaded logs with what each engine says to it.
fn ask<A: Send, T>(
    app: &App,
    question: impl Fn(&mut Engine) -> A + Sync,
    answer: impl FnOnce(Vec<A>, &Reporter) -> T,
) -> Result<T, String> {
    let Data { engines, reporter } = &mut app.state().pm2.lock().unwrap().data;
    if engines.is_empty() {
        return Err("No PM2 logs are loaded".into());
    }
    Ok(answer(
        pool_core::map(engines.iter_mut(), question),
        reporter,
    ))
}

pub fn report(filters: Filters, app: &App) -> Result<PayloadRef, String> {
    ask(
        app,
        |engine| engine.endpoints(&filters),
        |endpoints, reporter| publish(reporter.report(&endpoints, &filters)),
    )
}

pub fn endpoint_timeline(query: EndpointQuery, app: &App) -> Result<EndpointTimeline, String> {
    ask(
        app,
        |engine| engine.endpoint_hours(&query),
        |hours, _| pm2_core::endpoint_timeline(hours),
    )
}

pub fn endpoint_detail(query: EndpointQuery, app: &App) -> Result<PayloadRef, String> {
    ask(
        app,
        |engine| engine.endpoint_detail(&query),
        |details, _| publish(pm2_core::endpoint_detail(&details)),
    )
}
