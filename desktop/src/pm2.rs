//! PM2 logs: parsing them, keeping them, and what the page asks about them.

mod cron;
mod report;

use std::sync::{Arc, Mutex};

use json_core::from_json;
use pm2_core::{DecodedPartial, NormalizeMode, Pm2Engine};

use crate::import::{LogContent, Progress};
use crate::log_bytes::LogBytes;
use crate::payload::{publish, PayloadRef};
use crate::shell::AppHandle;
use crate::Loaded;

pub type State = Mutex<Loaded<Vec<Pm2Engine>>>;

/// Which requests and cron runs to report on: `ParseOptions` in `src/parser/types.ts`.
pub struct Filters {
    normalize_mode: String,
    status_family: String,
    min_ms: f32,
    /// One day, or `None` for all.
    date_filter: Option<String>,
    cron_query: String,
    cron_min_ms: f32,
    cron_show_failed_only: bool,
}

from_json!(Filters {
    normalize_mode,
    status_family,
    min_ms,
    date_filter,
    cron_query,
    cron_min_ms,
    cron_show_failed_only,
});

impl Filters {
    pub fn mode(&self) -> u8 {
        NormalizeMode::from_name(&self.normalize_mode) as u8
    }

    /// The first digit of the statuses to count, or 0 for all.
    fn status(&self) -> u8 {
        match self.status_family.as_str() {
            "2xx" => 2,
            "3xx" => 3,
            "4xx" => 4,
            "5xx" => 5,
            _ => 0,
        }
    }

    fn date(&self) -> &str {
        self.date_filter.as_deref().unwrap_or_default()
    }

    fn totals(&self, engine: &mut Pm2Engine) -> DecodedPartial {
        let date = self.date().as_bytes();
        engine.reaggregate_decoded(self.mode(), self.status(), self.min_ms, date, true)
    }
}

/// The parsed lines of a part of a log, and what they add to the report.
pub struct Shard {
    pub engine: Pm2Engine,
    totals: DecodedPartial,
}

impl Shard {
    pub fn new(mut engine: Pm2Engine, filters: &Filters) -> Self {
        let totals = filters.totals(&mut engine);
        Self { engine, totals }
    }
}

/// Parse a log on all threads.
pub fn parse(log: LogBytes, filters: &Filters, progress: &Progress) -> Vec<Shard> {
    pool_core::map(log.shards(), |range| {
        let mut engine = Pm2Engine::new();
        let len = range.len() as f64;
        engine.begin_shard(0.0, len, len);
        let mut offset = 0;
        log.read(range, |bytes| {
            engine.feed_slice(bytes, offset);
            offset += bytes.len() as u64;
            progress.add(bytes.len() as u64);
        });
        engine.end_shard();
        Shard::new(engine, filters)
    })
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
    let mut totals = pool_core::map(loaded.data.iter_mut(), |engine| filters.totals(engine));
    for shard in parsed {
        loaded.data.push(shard.engine);
        totals.push(shard.totals);
    }
    loaded.logs.extend(logs);
    publish(report::report(&loaded.data, totals, filters))
}

pub fn clear(state: &State) {
    *state.lock().unwrap() = Loaded::default();
}

/// Answer a question about the loaded logs.
fn ask<T>(
    app: &AppHandle,
    answer: impl FnOnce(&mut [Pm2Engine]) -> Result<T, String>,
) -> Result<T, String> {
    let engines = &mut app.state().pm2.lock().unwrap().data;
    if engines.is_empty() {
        return Err("No PM2 logs are loaded".into());
    }
    answer(engines)
}

pub fn reaggregate(options: Filters, app: AppHandle) -> Result<PayloadRef, String> {
    ask(&app, |engines| {
        let totals = pool_core::map(engines.iter_mut(), |engine| options.totals(engine));
        Ok(publish(report::report(engines, totals, &options)))
    })
}

pub fn endpoint_timeline(
    options: Filters,
    method: String,
    path: String,
    app: AppHandle,
) -> Result<report::EndpointTimeline, String> {
    ask(&app, |engines| {
        report::endpoint_timeline(engines, &options, &method, &path)
    })
}

pub fn endpoint_detail(
    options: Filters,
    method: String,
    path: String,
    app: AppHandle,
) -> Result<PayloadRef, String> {
    ask(&app, |engines| {
        report::endpoint_detail(engines, &options, &method, &path).map(publish)
    })
}
