//! Importing files: every log in them is found, parsed once and loaded.
//!
//! `sources` lists the files and leaves out the copies, `unpack` finds the logs inside them,
//! and `stream` and `chunks` parse logs while they are unpacked.

mod chunks;
mod content;
mod sources;
mod stream;
mod unpack;

use std::collections::HashSet;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use json_core::{from_json, to_json};

pub use content::LogContent;

use crate::archive::EntryInfo;
use crate::commands::App;
use crate::kind::LogKind;
use crate::log_bytes::LogBytes;
use crate::payload::PayloadRef;
use crate::{allocator, mongo, nginx, pm2, AppState};
use content::{ArchiveFile, ContentClaims, LoadedContent};

/// What an import that was cancelled fails with. The page knows it: `src/services/nativeBridge.ts`.
const CANCELLED: &str = "The import was cancelled";

/// What to report on.
pub struct Filters {
    pm2: pm2::Filters,
    mongo: mongo::Filters,
    nginx: nginx_core::Filters,
}

from_json!(Filters { pm2, mongo, nginx });

/// The number of imports, cancels and clears so far. Each of them ends the import before.
#[derive(Default)]
pub struct Imports {
    count: AtomicU64,
    /// Held while the parsed logs of an import are loaded, which is not interrupted.
    loading: Mutex<()>,
}

impl Imports {
    /// End the running import, and return the number of a new one.
    fn start(&self) -> u64 {
        let _loading = self.loading.lock().unwrap();
        self.count.fetch_add(1, Ordering::AcqRel) + 1
    }

    fn is_running(&self, import: u64) -> bool {
        self.count.load(Ordering::Acquire) == import
    }

    /// Load what an import parsed, unless the import has ended.
    fn load<T>(&self, import: u64, load: impl FnOnce() -> T) -> Result<T, String> {
        let _loading = self.loading.lock().unwrap();
        self.is_running(import)
            .then(load)
            .ok_or(CANCELLED.to_string())
    }
}

/// What an import loaded: `ImportReport` in `src/services/nativeBridge.ts`.
pub struct Report {
    pm2: Option<PayloadRef>,
    mongo: Option<PayloadRef>,
    nginx: Option<PayloadRef>,
    files: Vec<LogFile>,
    /// Names of the files that could not be read.
    unread: Vec<String>,
    wall_ms: u64,
}

to_json!(Report {
    pm2,
    mongo,
    nginx,
    files,
    unread,
    wall_ms
});

struct LogFile {
    name: String,
    size: u64,
    kind: LogKind,
}

to_json!(LogFile { name, size, kind });

/// Counts the bytes that were parsed, and tells the page when the percentage changes.
pub struct Progress<'a> {
    app: &'a App,
    import: u64,
    done: AtomicU64,
    total: u64,
}

struct ProgressEvent {
    processed: u64,
    total: u64,
    percent: u64,
}

to_json!(ProgressEvent {
    processed,
    total,
    percent
});

impl<'a> Progress<'a> {
    fn new(app: &'a App, import: u64, total: u64) -> Self {
        Self {
            app,
            import,
            done: AtomicU64::new(0),
            total,
        }
    }

    fn is_running(&self) -> bool {
        self.app.state().imports.is_running(self.import)
    }

    /// Count bytes that are parsed next. `false` once the import has ended, when parsing them
    /// is in vain.
    pub fn add(&self, bytes: u64) -> bool {
        if !self.is_running() {
            return false;
        }
        if self.total == 0 {
            return true;
        }
        // The report comes after the last byte.
        let percent = |done: u64| (done * 100 / self.total).min(99);
        let before = self.done.fetch_add(bytes, Ordering::Relaxed);
        let processed = before + bytes;
        // Compressed logs are counted in chunks of 40 KB; an event for each would queue up
        // in the window and delay the result.
        if percent(processed) == percent(before) {
            return true;
        }
        self.app.emit(
            "native-progress",
            ProgressEvent {
                processed,
                total: self.total,
                percent: percent(processed),
            },
        );
        true
    }
}

/// What every step of an import needs.
struct Import<'a> {
    filters: &'a Filters,
    progress: Progress<'a>,
    claims: &'a ContentClaims,
    /// Paths of what could not be read earlier in this import.
    broken: &'a HashSet<String>,
    /// How many archives share the threads, at least 1.
    archives: usize,
}

impl Import<'_> {
    fn parse(&self, kind: LogKind, log: LogBytes) -> Shards {
        match kind {
            LogKind::Pm2 => Shards::Pm2(pm2::parse(log, &self.filters.pm2, &self.progress)),
            LogKind::Mongo => {
                Shards::Mongo(mongo::parse(log, &self.progress).into_iter().collect())
            }
            LogKind::Nginx => Shards::Nginx(nginx::parse(log, &self.progress)),
        }
    }

    /// The identity of one archive entry. Without a stored CRC-32 (TAR), the entry is
    /// checksummed while it decodes only when its size matches another source. A TAR
    /// inside another archive has no `file` to read again, so its entries always are.
    fn entry_content(
        &self,
        file: Option<&Arc<ArchiveFile>>,
        order: usize,
        entry: &EntryInfo<'_>,
    ) -> Arc<LogContent> {
        let Some(size) = entry.size else {
            return LogContent::decoding(0);
        };
        if let Some(crc32) = entry.crc32 {
            return LogContent::known(crc32, size);
        }
        match file {
            Some(file) if !self.claims.has_size(size) => {
                LogContent::archive_entry(file.clone(), order, size)
            }
            _ => LogContent::decoding(size),
        }
    }
}

/// The parsed parts of one log.
enum Shards {
    Pm2(Vec<pm2::Shard>),
    /// At most one.
    Mongo(Vec<mongo_core::MongoEngine>),
    Nginx(Vec<nginx_core::Engine>),
}

struct ParsedLog {
    name: String,
    size: u64,
    content: Arc<LogContent>,
    shards: Shards,
}

struct Failure {
    path: String,
    error: String,
}

/// What some of the files of an import gave.
#[derive(Default)]
struct Outcome {
    logs: Vec<ParsedLog>,
    failures: Vec<Failure>,
}

impl Outcome {
    fn log(name: &str, size: u64, content: Arc<LogContent>, shards: Shards) -> Self {
        Self {
            logs: vec![ParsedLog {
                name: file_name(name),
                size,
                content,
                shards,
            }],
            failures: Vec::new(),
        }
    }

    fn failed(path: &str, error: impl Into<String>) -> Self {
        Self {
            logs: Vec::new(),
            failures: vec![Failure {
                path: path.into(),
                error: error.into(),
            }],
        }
    }

    fn merge(&mut self, mut other: Self) {
        self.logs.append(&mut other.logs);
        self.failures.append(&mut other.failures);
    }
}

impl FromIterator<Outcome> for Outcome {
    fn from_iter<T: IntoIterator<Item = Outcome>>(outcomes: T) -> Self {
        let mut all = Self::default();
        for outcome in outcomes {
            all.merge(outcome);
        }
        all
    }
}

/// The last part of a path, as the file lists show it.
fn file_name(path: &str) -> String {
    path.rsplit(['/', '\\']).next().unwrap_or(path).to_string()
}

/// Import files, and report on the kinds of logs that were in them.
pub fn import_files(
    paths: Vec<String>,
    append: bool,
    filters: Filters,
    app: &App,
) -> Result<Report, String> {
    let started = Instant::now();
    let number = app.state().imports.start();
    let loaded = if append {
        loaded_logs(app.state())
    } else {
        Vec::new()
    };
    let (outcome, shown) = read_logs(&paths, &filters, &loaded, number, app);
    let Outcome { logs, failures } = outcome;
    // An append that only holds copies changes nothing, but still shows what has them.
    let shown = if logs.is_empty() {
        shown
    } else {
        HashSet::new()
    };
    if logs.is_empty() && shown.is_empty() && app.state().imports.is_running(number) {
        if failures.is_empty() {
            return Err("No valid log files found".into());
        }
        let errors: Vec<_> = failures
            .iter()
            .map(|failure| format!("Could not read {}: {}", failure.path, failure.error))
            .collect();
        return Err(errors.join("\n"));
    }
    let load = || load(logs, shown, append, &filters, app.state());
    let mut report = app.state().imports.load(number, load)?;
    let unread = failures.iter().map(|failure| file_name(&failure.path));
    report.unread = unread.collect();
    report.wall_ms = started.elapsed().as_millis() as u64;
    // Nothing needs buffers like those of an import soon.
    std::thread::spawn(allocator::trim);
    Ok(report)
}

/// Import pasted text as one log, in place of the loaded logs of its kind.
pub fn import_text(
    kind: LogKind,
    text: String,
    filters: Filters,
    app: &App,
) -> Result<Report, String> {
    let started = Instant::now();
    let number = app.state().imports.start();
    let claims = ContentClaims::new(&[]);
    let import = Import {
        filters: &filters,
        progress: Progress::new(app, number, text.len() as u64),
        claims: &claims,
        broken: &HashSet::new(),
        archives: 1,
    };
    let log = ParsedLog {
        name: String::new(),
        size: text.len() as u64,
        content: LogContent::known(simd_core::crc32(text.as_bytes(), 0), text.len() as u64),
        shards: import.parse(kind, text.as_bytes().into()),
    };
    let load = || load(vec![log], HashSet::new(), false, &filters, app.state());
    let mut report = app.state().imports.load(number, load)?;
    report.wall_ms = started.elapsed().as_millis() as u64;
    Ok(report)
}

/// Stop the running import, which then changes nothing.
pub fn cancel(app: &App) -> Result<(), String> {
    app.state().imports.start();
    Ok(())
}

/// Forget the logs of one kind. This also stops the running import, which may add some.
pub fn clear(kind: LogKind, app: &App) -> Result<(), String> {
    let state = app.state();
    state.imports.start();
    match kind {
        LogKind::Pm2 => *state.pm2.lock().unwrap() = Default::default(),
        LogKind::Mongo => *state.mongo.lock().unwrap() = Default::default(),
        LogKind::Nginx => *state.nginx.lock().unwrap() = Default::default(),
    }
    Ok(())
}

/// Load parsed logs, and report on their kinds and those in `shown`.
fn load(
    logs: Vec<ParsedLog>,
    shown: HashSet<LogKind>,
    append: bool,
    filters: &Filters,
    state: &AppState,
) -> Report {
    let mut kinds = shown;
    let mut files = Vec::with_capacity(logs.len());
    let (mut pm2_shards, mut pm2_logs) = (Vec::new(), Vec::new());
    let (mut mongo_shards, mut mongo_logs) = (Vec::new(), Vec::new());
    let (mut nginx_shards, mut nginx_logs) = (Vec::new(), Vec::new());
    for log in logs {
        let kind = match log.shards {
            Shards::Pm2(shards) => {
                pm2_shards.extend(shards);
                pm2_logs.push(log.content);
                LogKind::Pm2
            }
            Shards::Mongo(shards) => {
                mongo_shards.extend(shards);
                mongo_logs.push(log.content);
                LogKind::Mongo
            }
            Shards::Nginx(shards) => {
                nginx_shards.extend(shards);
                nginx_logs.push(log.content);
                LogKind::Nginx
            }
        };
        kinds.insert(kind);
        files.push(LogFile {
            name: log.name,
            size: log.size,
            kind,
        });
    }
    let has = |kind| kinds.contains(&kind);
    let pm2 = || {
        has(LogKind::Pm2).then(|| pm2::load(&state.pm2, pm2_shards, pm2_logs, &filters.pm2, append))
    };
    let mongo = || {
        has(LogKind::Mongo).then(|| {
            let filters = &filters.mongo;
            mongo::load(&state.mongo, mongo_shards, mongo_logs, filters, append)
        })
    };
    let nginx = has(LogKind::Nginx).then(|| {
        let filters = &filters.nginx;
        nginx::load(&state.nginx, nginx_shards, nginx_logs, filters, append)
    });
    let (pm2, mongo) = pool_core::join(pm2, mongo);
    Report {
        pm2,
        mongo,
        nginx,
        files,
        unread: Vec::new(),
        wall_ms: 0,
    }
}

/// The logs that an append is compared with.
fn loaded_logs(state: &AppState) -> Vec<LoadedContent> {
    let logs = [
        (LogKind::Pm2, state.pm2.lock().unwrap().logs.clone()),
        (LogKind::Mongo, state.mongo.lock().unwrap().logs.clone()),
        (LogKind::Nginx, state.nginx.lock().unwrap().logs.clone()),
    ];
    logs.into_iter()
        .flat_map(|(kind, logs)| logs.into_iter().map(move |log| (kind, log)))
        .collect()
}

/// Parse the logs in every file, each of them once. Also returns which kinds already show a
/// log that is a copy.
fn read_logs(
    chosen: &[String],
    filters: &Filters,
    loaded: &[LoadedContent],
    number: u64,
    app: &App,
) -> (Outcome, HashSet<LogKind>) {
    let paths = sources::list(chosen);
    let mut broken = HashSet::new();
    let mut failures = Vec::new();
    loop {
        let files = sources::open(&paths, chosen);
        let claims = ContentClaims::new(loaded);
        let planned = sources::plan(files, &claims, &mut broken);
        failures.extend(planned.failures);
        let import = Import {
            filters,
            progress: Progress::new(app, number, planned.bytes),
            claims: &claims,
            broken: &broken,
            archives: planned.archives.max(1),
        };
        let outcome = pool_core::map(planned.sources, |source| unpack::read(source, &import));
        let mut outcome: Outcome = outcome.into_iter().collect();

        let mut has_new_failure = false;
        for failure in &outcome.failures {
            has_new_failure |= broken.insert(failure.path.clone());
        }
        failures.append(&mut outcome.failures);
        if has_new_failure && claims.rejected_any() && app.state().imports.is_running(number) {
            // A log may have been skipped as a copy of one in a source that then failed,
            // so import again without the failed sources.
            continue;
        }

        // TAR entries are only compared here, once their checksums are known.
        let settled = ContentClaims::new(loaded);
        outcome.logs.retain(|log| settled.claim(&log.content));
        outcome.failures = failures;
        let mut shown = claims.into_shown();
        shown.extend(settled.into_shown());
        return (outcome, shown);
    }
}
