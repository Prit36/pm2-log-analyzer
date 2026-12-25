//! Nginx access logs: parsing them, keeping them, and what the page asks about them. An import
//! of them can be cancelled.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use nginx_core::{merge_partials, Engine, Filters};

use crate::import::{LogContent, Progress, Report};
use crate::log_bytes::LogBytes;
use crate::payload::{publish, PayloadRef};
use crate::shell::AppHandle;
use crate::Loaded;

/// How much is parsed before the next look at whether the import goes on.
const STEP_BYTES: usize = 16 * 1024 * 1024;
const CANCELLED: &str = "Nginx import cancelled";

#[derive(Default)]
pub struct State {
    loaded: Mutex<Loaded<Vec<Engine>>>,
    /// Twice the number of imports, cancels and clears so far, plus 1 while anything is loaded.
    /// Being one number, it tells a cancel whether the import before it still loaded its logs.
    status: AtomicU64,
}

impl State {
    /// End the imports before, and return the number of the new one.
    fn next_generation(&self) -> u64 {
        self.status.fetch_add(2, Ordering::AcqRel) / 2 + 1
    }

    fn is_active(&self) -> bool {
        self.status.load(Ordering::Acquire) % 2 == 1
    }

    /// Set whether anything is loaded, unless `generation` has ended. Only for who holds the
    /// lock of `loaded`.
    fn set_active(&self, generation: u64, is_active: bool) -> bool {
        let status = |is_active| generation * 2 + u64::from(is_active);
        [false, true].into_iter().any(|before| {
            self.status
                .compare_exchange(
                    status(before),
                    status(is_active),
                    Ordering::AcqRel,
                    Ordering::Acquire,
                )
                .is_ok()
        })
    }

    /// Which logs are loaded.
    pub fn logs(&self) -> Vec<Arc<LogContent>> {
        self.loaded.lock().unwrap().logs.clone()
    }
}

/// One import, until a later one starts or it is cancelled.
pub struct Import<'a> {
    state: &'a State,
    filters: &'a Filters,
    append: bool,
    generation: u64,
    is_prepared: AtomicBool,
}

impl<'a> Import<'a> {
    pub fn start(state: &'a State, filters: &'a Filters, append: bool) -> Self {
        Self {
            state,
            filters,
            append,
            generation: state.next_generation(),
            is_prepared: AtomicBool::new(false),
        }
    }

    pub fn is_current(&self) -> bool {
        self.state.status.load(Ordering::Acquire) / 2 == self.generation
    }

    pub fn check(&self) -> Result<(), String> {
        self.is_current().then_some(()).ok_or(CANCELLED.into())
    }

    /// Free what the import replaces before its first log is parsed. `false` once it is
    /// cancelled.
    pub fn prepare(&self) -> bool {
        let mut loaded = self.state.loaded.lock().unwrap();
        if self.append || self.is_prepared.load(Ordering::Relaxed) {
            return self.is_current();
        }
        let is_current = self.state.set_active(self.generation, false);
        if is_current {
            *loaded = Loaded::default();
            self.is_prepared.store(true, Ordering::Relaxed);
        }
        is_current
    }

    /// Load parsed logs, next to the loaded ones or in place of them, and report on all. A
    /// cancelled import changes nothing.
    pub fn load(
        &self,
        mut parsed: Vec<Engine>,
        logs: Vec<Arc<LogContent>>,
    ) -> Result<PayloadRef, String> {
        let mut loaded = self.state.loaded.lock().unwrap();
        self.check()?;
        let kept: &mut [_] = if self.append {
            &mut loaded.data
        } else {
            &mut []
        };
        let is_active = !parsed.is_empty() || !kept.is_empty();
        let json = report(parsed.iter_mut().chain(kept), self.filters);
        if !self.state.set_active(self.generation, is_active) {
            return Err(CANCELLED.into());
        }
        if !self.append {
            *loaded = Loaded::default();
        }
        loaded.data.append(&mut parsed);
        loaded.logs.extend(logs);
        Ok(publish(json))
    }
}

fn report<'e>(engines: impl IntoIterator<Item = &'e mut Engine>, filters: &Filters) -> String {
    let engines: Vec<_> = engines.into_iter().collect();
    let partials = pool_core::map(engines, |engine| engine.aggregate(filters));
    json_core::to_string(&merge_partials(partials, filters))
}

/// Parse a log on all threads. A cancelled import parses no more of it.
pub fn parse(log: LogBytes, import: &Import, progress: &Progress) -> Vec<Engine> {
    if !import.prepare() {
        return Vec::new();
    }
    pool_core::map(log.shards(), |range| {
        let mut engine = Engine::new();
        log.read(range, |bytes| {
            for bytes in bytes.chunks(STEP_BYTES) {
                if import.is_current() {
                    engine.feed_slice(bytes);
                    progress.add(bytes.len() as u64);
                }
            }
        });
        engine.end_source();
        engine
    })
}

pub fn reaggregate(options: Filters, app: AppHandle) -> Result<PayloadRef, String> {
    let engines = &mut app.state().nginx.loaded.lock().unwrap().data;
    if engines.is_empty() {
        return Err("No Nginx logs are loaded".into());
    }
    Ok(publish(report(engines, &options)))
}

pub fn import_text(text: String, options: Filters, app: AppHandle) -> Result<Report, String> {
    let started = Instant::now();
    if text.trim().is_empty() {
        return Err("No Nginx log text provided".into());
    }
    let import = Import::start(&app.state().nginx, &options, false);
    let progress = Progress::new(Some(&app), text.len() as u64);
    let parsed = parse(text.as_bytes().into(), &import, &progress);
    let report = import.load(parsed, Vec::new())?;
    Ok(Report::of_nginx(report, started))
}

/// Tells whether anything is still loaded.
pub fn cancel(app: AppHandle) -> Result<bool, String> {
    app.state().nginx.next_generation();
    is_active(app)
}

pub fn is_active(app: AppHandle) -> Result<bool, String> {
    Ok(app.state().nginx.is_active())
}

pub fn clear(app: AppHandle) -> Result<(), String> {
    let state = &app.state().nginx;
    let generation = state.next_generation();
    let mut loaded = state.loaded.lock().unwrap();
    if state.set_active(generation, false) {
        *loaded = Loaded::default();
    }
    Ok(())
}
