//! Nginx access logs: parsing them, keeping them, and what the page asks about them.

use std::sync::{Arc, Mutex};

use nginx_core::{Engine, Filters};

use crate::commands::App;
use crate::import::{LogContent, Progress};
use crate::log_bytes::LogBytes;
use crate::payload::{publish, PayloadRef};
use crate::Loaded;

pub type State = Mutex<Loaded<Data>>;

/// Parsed logs.
#[derive(Default)]
pub struct Data {
    pub engines: Vec<Engine>,
    /// Samples of the lines that could not be read, in the order of the logs.
    pub unread: Vec<String>,
}

impl Data {
    fn report(&mut self, filters: &Filters) -> PayloadRef {
        let partials = pool_core::map(self.engines.iter_mut(), |engine| engine.aggregate(filters));
        let report = nginx_core::report(partials, &self.unread, filters);
        publish(json_core::to_string(&report))
    }
}

/// Parse a log on all threads.
pub fn parse(log: LogBytes, progress: &Progress) -> Data {
    let mut engines = pool_core::map(log.shards(), |range| {
        let mut engine = Engine::default();
        log.read(range, |bytes| {
            if progress.add(bytes.len() as u64) {
                engine.feed(bytes);
            }
        });
        engine.end_log();
        engine
    });
    let unread = engines.iter_mut().flat_map(Engine::take_unread).collect();
    Data { engines, unread }
}

/// Load parsed logs, next to the loaded ones or in place of them, and report on all.
pub fn load(
    state: &State,
    parsed: Vec<Data>,
    logs: Vec<Arc<LogContent>>,
    filters: &Filters,
    append: bool,
) -> PayloadRef {
    let mut loaded = state.lock().unwrap();
    if !append {
        *loaded = Loaded::default();
    }
    for log in parsed {
        loaded.data.engines.extend(log.engines);
        loaded.data.unread.extend(log.unread);
    }
    loaded.logs.extend(logs);
    loaded.data.report(filters)
}

pub fn report(filters: Filters, app: &App) -> Result<PayloadRef, String> {
    let data = &mut app.state().nginx.lock().unwrap().data;
    if data.engines.is_empty() {
        return Err("No Nginx logs are loaded".into());
    }
    Ok(data.report(&filters))
}
