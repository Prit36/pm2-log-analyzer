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
use std::sync::Arc;
use std::time::Instant;

use json_core::{from_json, to_json};

pub use content::LogContent;

use crate::archive::EntryInfo;
use crate::kind::LogKind;
use crate::log_bytes::LogBytes;
use crate::payload::PayloadRef;
use crate::shell::AppHandle;
use crate::{allocator, mongo, nginx, pm2, AppState};
use content::{ArchiveFile, ContentClaims, LoadedContent};

/// Which files to import, and what to report on: `ImportRequest` in
/// `src/services/nativeBridge.ts`.
pub struct Request {
    paths: Vec<String>,
    /// Keep what is loaded.
    append: bool,
    pm2: pm2::Filters,
    mongo: mongo::Filters,
    nginx: nginx_core::Filters,
}

from_json!(Request {
    paths,
    append,
    pm2,
    mongo,
    nginx
});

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

impl Report {
    /// Of pasted text.
    pub fn of_nginx(nginx: PayloadRef, started: Instant) -> Self {
        Self {
            pm2: None,
            mongo: None,
            nginx: Some(nginx),
            files: Vec::new(),
            unread: Vec::new(),
            wall_ms: started.elapsed().as_millis() as u64,
        }
    }
}

struct LogFile {
    name: String,
    size: u64,
    kind: LogKind,
}

to_json!(LogFile { name, size, kind });

/// Counts the bytes that were parsed, and tells the window when the percentage changes.
pub struct Progress<'a> {
    app: Option<&'a AppHandle>,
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
    pub fn new(app: Option<&'a AppHandle>, total: u64) -> Self {
        Self {
            app,
            done: AtomicU64::new(0),
            total,
        }
    }

    pub fn add(&self, bytes: u64) {
        let Some(app) = self.app.filter(|_| self.total > 0) else {
            return;
        };
        // The report comes after the last byte.
        let percent = |done: u64| (done * 100 / self.total).min(99);
        let before = self.done.fetch_add(bytes, Ordering::Relaxed);
        let processed = before + bytes;
        // Compressed logs are counted in chunks of 40 KB; an event for each would queue up
        // in the window and delay the result.
        if percent(processed) == percent(before) {
            return;
        }
        app.emit(
            "native-progress",
            ProgressEvent {
                processed,
                total: self.total,
                percent: percent(processed),
            },
        );
    }
}

/// What every step of an import needs.
struct Import<'a> {
    pm2: &'a pm2::Filters,
    nginx: &'a nginx::Import<'a>,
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
            LogKind::Pm2 => Shards::Pm2(pm2::parse(log, self.pm2, &self.progress)),
            LogKind::Mongo => {
                Shards::Mongo(mongo::parse(log, &self.progress).into_iter().collect())
            }
            LogKind::Nginx => Shards::Nginx(nginx::parse(log, self.nginx, &self.progress)),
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

/// Import files, and report on all that is loaded then.
pub fn import_files(
    request: &Request,
    app: Option<&AppHandle>,
    state: &AppState,
) -> Result<Report, String> {
    let report = import(request, app, state);
    // Nothing needs buffers like those of an import soon.
    std::thread::spawn(allocator::trim);
    report
}

/// The command of the page.
pub fn run(request: Request, app: AppHandle) -> Result<Report, String> {
    import_files(&request, Some(&app), app.state())
}

fn import(request: &Request, app: Option<&AppHandle>, state: &AppState) -> Result<Report, String> {
    let started = Instant::now();
    let nginx = nginx::Import::start(&state.nginx, &request.nginx, request.append);
    let loaded = if request.append {
        loaded_logs(state)
    } else {
        Vec::new()
    };
    let (Outcome { logs, failures }, shown) = read_logs(request, &loaded, &nginx, app);
    let read_ms = started.elapsed().as_millis();
    nginx.check()?;
    if logs.is_empty() && shown.is_empty() {
        if failures.is_empty() {
            return Err("No valid log files found".into());
        }
        let errors: Vec<_> = failures
            .iter()
            .map(|failure| format!("Could not read {}: {}", failure.path, failure.error))
            .collect();
        return Err(errors.join("\n"));
    }

    // An append that only holds copies changes nothing, but still shows what has them.
    let shown = |kind| logs.is_empty() && shown.contains(&kind);
    let [mut has_pm2, mut has_mongo, mut has_nginx] =
        [LogKind::Pm2, LogKind::Mongo, LogKind::Nginx].map(shown);
    let mut files = Vec::with_capacity(logs.len());
    let (mut pm2_shards, mut pm2_logs) = (Vec::new(), Vec::new());
    let (mut mongo_shards, mut mongo_logs) = (Vec::new(), Vec::new());
    let (mut nginx_shards, mut nginx_logs) = (Vec::new(), Vec::new());
    for log in logs {
        let kind = match log.shards {
            Shards::Pm2(shards) => {
                has_pm2 = true;
                pm2_shards.extend(shards);
                pm2_logs.push(log.content);
                LogKind::Pm2
            }
            Shards::Mongo(shards) => {
                has_mongo = true;
                mongo_shards.extend(shards);
                mongo_logs.push(log.content);
                LogKind::Mongo
            }
            Shards::Nginx(shards) => {
                has_nginx = true;
                nginx_shards.extend(shards);
                nginx_logs.push(log.content);
                LogKind::Nginx
            }
        };
        files.push(LogFile {
            name: log.name,
            size: log.size,
            kind,
        });
    }

    // First, because a cancelled import must not load the others either.
    let nginx = has_nginx
        .then(|| nginx.load(nginx_shards, nginx_logs))
        .transpose()?;
    let (pm2, mongo) = pool_core::join(
        || {
            has_pm2.then(|| {
                let filters = &request.pm2;
                pm2::load(&state.pm2, pm2_shards, pm2_logs, filters, request.append)
            })
        },
        || {
            has_mongo.then(|| {
                let filters = &request.mongo;
                mongo::load(
                    &state.mongo,
                    mongo_shards,
                    mongo_logs,
                    filters,
                    request.append,
                )
            })
        },
    );
    let report = Report {
        pm2,
        mongo,
        nginx,
        files,
        unread: failures
            .iter()
            .map(|failure| file_name(&failure.path))
            .collect(),
        wall_ms: started.elapsed().as_millis() as u64,
    };
    eprintln!("[timing] read: {read_ms}ms, total: {}ms", report.wall_ms);
    Ok(report)
}

/// The logs that an append is compared with.
fn loaded_logs(state: &AppState) -> Vec<LoadedContent> {
    let logs = [
        (LogKind::Pm2, state.pm2.lock().unwrap().logs.clone()),
        (LogKind::Mongo, state.mongo.lock().unwrap().logs.clone()),
        (LogKind::Nginx, state.nginx.logs()),
    ];
    logs.into_iter()
        .flat_map(|(kind, logs)| logs.into_iter().map(move |log| (kind, log)))
        .collect()
}

/// Parse the logs in every file, each of them once. Also returns which kinds already show a
/// log that is a copy.
fn read_logs(
    request: &Request,
    loaded: &[LoadedContent],
    nginx: &nginx::Import<'_>,
    app: Option<&AppHandle>,
) -> (Outcome, HashSet<LogKind>) {
    let paths = sources::list(&request.paths);
    let mut broken = HashSet::new();
    let mut failures = Vec::new();
    loop {
        let files = sources::open(&paths, &request.paths);
        let claims = ContentClaims::new(loaded);
        let planned = sources::plan(files, &claims, &mut broken);
        failures.extend(planned.failures);
        let import = Import {
            pm2: &request.pm2,
            nginx,
            progress: Progress::new(app, planned.bytes),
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
        if has_new_failure && claims.rejected_any() {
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
