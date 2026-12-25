//! Nginx access logs: parsing them, keeping them, and what the page asks about them.

use std::sync::{Arc, Mutex};

use nginx_core::{merge_partials, Engine, Filters};

use crate::commands::App;
use crate::import::{LogContent, Progress};
use crate::log_bytes::LogBytes;
use crate::payload::{publish, PayloadRef};
use crate::Loaded;

pub type State = Mutex<Loaded<Vec<Engine>>>;

fn report<'e>(engines: impl IntoIterator<Item = &'e mut Engine>, filters: &Filters) -> String {
    let engines: Vec<_> = engines.into_iter().collect();
    let partials = pool_core::map(engines, |engine| engine.aggregate(filters));
    json_core::to_string(&merge_partials(partials, filters))
}

/// Parse a log on all threads.
pub fn parse(log: LogBytes, progress: &Progress) -> Vec<Engine> {
    pool_core::map(log.shards(), |range| {
        let mut engine = Engine::new();
        log.read(range, |bytes| {
            if progress.add(bytes.len() as u64) {
                engine.feed_slice(bytes);
            }
        });
        engine.end_source();
        engine
    })
}

/// Load parsed logs, next to the loaded ones or in place of them, and report on all.
pub fn load(
    state: &State,
    mut parsed: Vec<Engine>,
    logs: Vec<Arc<LogContent>>,
    filters: &Filters,
    append: bool,
) -> PayloadRef {
    let mut loaded = state.lock().unwrap();
    if !append {
        *loaded = Loaded::default();
    }
    // The large new logs first, because the threads take them in this order.
    let json = report(parsed.iter_mut().chain(&mut loaded.data), filters);
    loaded.data.append(&mut parsed);
    loaded.logs.extend(logs);
    publish(json)
}

pub fn reaggregate(options: Filters, app: &App) -> Result<PayloadRef, String> {
    let engines = &mut app.state().nginx.lock().unwrap().data;
    if engines.is_empty() {
        return Err("No Nginx logs are loaded".into());
    }
    Ok(publish(report(engines, &options)))
}
