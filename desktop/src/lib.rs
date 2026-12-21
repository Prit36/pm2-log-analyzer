mod archive;
mod chunk_logs;
mod cron;
mod classifier;
mod content;
mod extended_archive;
mod archive_stream;
mod finalize;
mod payload;
mod par_inflate;
mod nginx;
mod shell;

use classifier::LogCategory;
use content::{ArchiveFile, Checksum, ContentClaims, FileStamp, LoadedContent, LogContent};
use hashbrown::HashSet;
use memmap2::MmapOptions;
use rayon::prelude::*;
use shell::AppHandle;
use std::borrow::Cow;
use std::fs::File;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;

const LINE_EXTEND: usize = 256 * 1024;
/// Small enough that most shards are merged while others are still parsed.
const MONGO_SHARD_BYTES: usize = 8 * 1024 * 1024;
const MAX_ARCHIVE_DEPTH: usize = 8;
/// Multi-source imports stream deflated ZIP entries at least this large through
/// bounded chunk parsers, so several big entries never sit fully inflated at once.
const STREAM_ENTRY_MIN_BYTES: usize = 32 * 1024 * 1024;

#[derive(serde::Serialize, Clone, Debug)]
pub struct ProgressPayload {
    pub stage: String,
    pub processed: usize,
    pub total: usize,
    pub percent: u32,
}

#[derive(serde::Deserialize, Clone, Debug, Default)]
pub struct Pm2ParseOptions {
    #[serde(rename = "normalizeMode")]
    pub normalize_mode: Option<String>,
    #[serde(rename = "statusFamily")]
    pub status_family: Option<String>,
    #[serde(rename = "minMs")]
    pub min_ms: Option<f32>,
    #[serde(rename = "dateFilter")]
    pub date_filter: Option<String>,
    #[serde(rename = "cronQuery")]
    pub cron_query: Option<String>,
    #[serde(rename = "cronMinMs")]
    pub cron_min_ms: Option<f32>,
    #[serde(rename = "cronShowFailedOnly")]
    pub cron_show_failed_only: Option<bool>,
}

/// A large result payload the webview fetches over the loopback server.
#[derive(serde::Serialize, Clone, Debug)]
pub struct PayloadRef {
    pub url: String,
    pub bytes: usize,
    /// Not part of the IPC payload; lets tests read the bytes back.
    #[serde(skip)]
    pub id: u64,
}

/// The loopback payload server, started once when the app boots.
static PAYLOAD_SERVER: std::sync::OnceLock<std::sync::Arc<payload::PayloadServer>> =
    std::sync::OnceLock::new();

/// Hand a finished JSON result to the loopback server and describe where it is.
fn publish_payload(json: String) -> Option<PayloadRef> {
    let server = ensure_payload_server();
    let (id, url, bytes) = server.publish(json.into_bytes());
    Some(PayloadRef { id, url, bytes })
}

/// The payload server, started on first use (app boot, or a test that needs it).
fn ensure_payload_server() -> &'static std::sync::Arc<payload::PayloadServer> {
    PAYLOAD_SERVER.get_or_init(payload::PayloadServer::start)
}

#[derive(serde::Serialize, Clone, Debug)]
pub struct Pm2ParseResult {
    /// Loopback URL the webview fetches the ready-to-render JSON from
    pub payload: Option<PayloadRef>,
    pub hit_count: u32,
    pub unmatched_count: u32,
    pub methods_mask: u8,
    pub shard_count: usize,
    pub parse_wall_ms: u64,
}

#[derive(serde::Serialize, Clone, Debug)]
pub struct Pm2ReaggResult {
    pub payload: Option<PayloadRef>,
    pub reagg_wall_ms: u64,
}

#[derive(serde::Serialize, Clone, Debug)]
pub struct MongoReaggResult {
    pub payload: Option<PayloadRef>,
    pub reagg_wall_ms: u64,
}

#[derive(serde::Deserialize, Clone, Debug, Default)]
pub struct MongoFilterOptions {
    pub operation: String,
    pub issue: String,
    #[serde(rename = "minDurationMs")]
    pub min_duration_ms: u32,
    pub collection: String,
    pub search: String,
    pub user: String,
    pub client: String,
    pub date: String,
    pub order: String,
}

/// Which page of a user's activity to list.
#[derive(serde::Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
struct MongoLogQuery {
    name: String,
    kind: String,
    oldest_first: bool,
    offset: u32,
    limit: u32,
}

#[derive(serde::Serialize, Clone, Debug)]
pub struct MongoParseResult {
    pub payload: Option<PayloadRef>,
    pub parse_wall_ms: u64,
    pub slow_query_count: u32,
    pub total_lines: u32,
}

#[derive(serde::Serialize, Clone, Debug)]
pub struct NativeFileInfo {
    pub name: String,
    pub path: String,
    pub size: u64,
    pub category: String,
}

#[derive(serde::Serialize, Clone, Debug)]
pub struct NativeIngestResult {
    pub pm2: Option<Pm2ParseResult>,
    pub mongo: Option<MongoParseResult>,
    pub nginx: Option<nginx::ParseResult>,
    pub files: Vec<NativeFileInfo>,
    /// Names of the files that could not be read, or only in part.
    pub unread: Vec<String>,
    pub total_bytes: u64,
    pub parse_wall_ms: u64,
}

/// Engine data with the identity of every log in it, so an append skips their copies.
#[derive(Default)]
pub struct Loaded<Engine> {
    pub engine: Engine,
    pub logs: Vec<Arc<LogContent>>,
}

pub struct AppState {
    pub pm2: Mutex<Loaded<Vec<pm2_core::Pm2Engine>>>,
    pub mongo: Mutex<Loaded<Option<mongo_core::MongoEngine>>>,
    pub nginx: Mutex<nginx::NginxState>,
    pub nginx_generation: AtomicU64,
    pub nginx_active: std::sync::atomic::AtomicBool,
}

pub(crate) fn mode_code(mode: Option<&str>) -> u8 {
    match mode {
        Some("stripQuery") => 1,
        Some("collapseIds") => 2,
        Some("raw") => 0,
        _ => 2,
    }
}

pub(crate) fn status_code(family: Option<&str>) -> u8 {
    match family {
        Some("2xx") => 2,
        Some("3xx") => 3,
        Some("4xx") => 4,
        Some("5xx") => 5,
        _ => 0,
    }
}

enum LogData {
    Mmap(memmap2::Mmap),
    Buffer(Vec<u8>),
}

impl std::ops::Deref for LogData {
    type Target = [u8];
    fn deref(&self) -> &[u8] {
        match self {
            LogData::Mmap(m) => m,
            LogData::Buffer(b) => b,
        }
    }
}

struct LogSourceItem {
    data: LogData,
    size: usize,
    category: LogCategory,
}

fn collect_paths_recursive(path: &Path, out: &mut Vec<PathBuf>) {
    if path.is_file() {
        out.push(path.to_path_buf());
        return;
    }
    let Ok(entries) = std::fs::read_dir(path) else {
        return;
    };
    for entry in entries.flatten() {
        let child = entry.path();
        let file_name = child
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("");
        if file_name.starts_with('.') || file_name.starts_with("__macosx") {
            continue;
        }
        if child.is_file() {
            if is_supported_folder_file(&child) {
                out.push(child);
            }
        } else {
            collect_paths_recursive(&child, out);
        }
    }
}

fn is_supported_folder_file(path: &Path) -> bool {
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    [".log", ".txt", ".json", ".out", ".err", ".zip", ".gz"]
        .iter()
        .any(|extension| name.ends_with(extension))
        || extended_archive::is_archive_name(&name)
        || name.rsplit_once('.').is_some_and(|(_, extension)| {
            !extension.is_empty() && extension.bytes().all(|byte| byte.is_ascii_digit())
        })
}

/// Emit a `native-progress` event, when a window is attached.
fn emit_progress(
    app: Option<&AppHandle>,
    stage: &str,
    processed: usize,
    total: usize,
    percent: u32,
) {
    if let Some(app) = app {
        app.emit(
            "native-progress",
            ProgressPayload {
                stage: stage.to_string(),
                processed,
                total,
                percent,
            },
        );
    }
}

/// Byte counter shared by pipelines that run at the same time (ZIP inflate +
/// PM2 parse + Mongo parse), so the UI bar reflects all of them instead of
/// restarting on each stage.
struct SharedProgress<'a> {
    archive_count: usize,
    app: Option<&'a AppHandle>,
    done: AtomicU64,
    total: u64,
    nginx: Option<&'a nginx::Ingest<'a>>,
    claims: Option<&'a ContentClaims>,
    /// Sources that failed to decode earlier in this import.
    broken: Option<&'a HashSet<String>>,
    /// Names of the ZIP entries that failed to decode.
    unread: Mutex<Vec<String>>,
}

impl<'a> SharedProgress<'a> {
    fn new(app: Option<&'a AppHandle>, total: u64) -> Self {
        Self {
            app,
            done: AtomicU64::new(0),
            archive_count: 1,
            total,
            nginx: None,
            claims: None,
            broken: None,
            unread: Mutex::new(Vec::new()),
        }
    }

    /// Whether `content` should be parsed: no earlier source is known to have its bytes.
    fn claim(&self, content: &Arc<LogContent>) -> bool {
        self.claims.is_none_or(|claims| claims.claim_ready(content))
    }

    fn is_broken(&self, path: &str) -> bool {
        self.broken.is_some_and(|broken| broken.contains(path))
    }

    /// The identity of one archive entry. Without a stored CRC-32 (TAR), the entry is
    /// checksummed while it decodes only when its size matches another source. A TAR
    /// inside another archive has no `file` to read again, so its entries always are.
    fn entry_content(
        &self,
        file: Option<&Arc<ArchiveFile>>,
        order: usize,
        entry: &extended_archive::EntryInfo<'_>,
    ) -> Arc<LogContent> {
        let Some(size) = entry.size else {
            return LogContent::decoding(0);
        };
        if let Some(crc32) = entry.crc32 {
            return LogContent::known(crc32, size);
        }
        match file {
            Some(file) if !self.claims.is_some_and(|claims| claims.has_size(size)) => {
                LogContent::archive_entry(file.clone(), order, size)
            }
            _ => LogContent::decoding(size),
        }
    }

    /// Count `bytes` as processed and report the running percentage when it changes (capped
    /// at 99 so "complete" stays reserved for the caller that owns the whole job).
    fn add(&self, bytes: u64) {
        if self.app.is_none() || self.total == 0 {
            return;
        }
        let percent = |done: u64| ((done * 100) / self.total).min(99) as u32;
        let before = self.done.fetch_add(bytes, Ordering::Relaxed);
        let done = before + bytes;
        // Compressed logs are counted in chunks of 40 KB; an event for each would queue up
        // in the window and delay the result.
        if percent(done) == percent(before) {
            return;
        }
        emit_progress(self.app, "parsing", done as usize, self.total as usize, percent(done));
    }
}

/// A ZIP entry worth decompressing, with the identity its directory row stores.
type ZipLog = (archive::ZipEntryMeta, Arc<LogContent>);

/// The last part of a path, as the file lists show it.
fn file_name_of(path: &str) -> String {
    path.rsplit(['/', '\\']).next().unwrap_or(path).to_string()
}

fn unread_error(unread: &[String]) -> String {
    format!("Could not read {} (damaged, encrypted or unsupported)", unread.join(", "))
}

fn zip_logs(entries: Vec<archive::ZipEntryMeta>) -> impl Iterator<Item = ZipLog> {
    entries.into_iter().filter(is_extractable_entry).map(|entry| {
        let content = LogContent::known(entry.crc32, entry.uncompressed_size as u64);
        (entry, content)
    })
}

/// One top-level file with the identity of its bytes (of its log, for a GZIP).
struct PlannedSource {
    file: CandidateFile,
    content: Arc<LogContent>,
    zip: Option<Vec<ZipLog>>,
}

/// Drop the top-level files and ZIP entries that are copies, keeping the first in
/// input order, and return the rest with the bytes they will parse and the names of the
/// ZIP files that could not be read.
fn plan_sources(
    files: Vec<CandidateFile>,
    claims: &ContentClaims,
    broken: &HashSet<String>,
) -> (Vec<PlannedSource>, u64, Vec<String>) {
    let mut unread = Vec::new();
    let mut sources: Vec<PlannedSource> = files
        .into_iter()
        .filter(|file| !broken.contains(&file.path))
        .map(|file| {
            let data = &file.mmap[..];
            let mut content = LogContent::file(file.stamp.clone());
            let mut zip = None;
            if file.category == LogCategory::Archive {
                // Its entries are claimed as they decode.
            } else if data.starts_with(b"PK\x03\x04") {
                let entries = archive::parse_zip_entries(data).unwrap_or_else(|error| {
                    eprintln!("Failed to parse ZIP archive '{}': {error}", file.path);
                    unread.push(file.name.clone());
                    Vec::new()
                });
                zip = Some(
                    zip_logs(entries)
                        .filter(|(entry, _)| !broken.contains(&format!("{}/{}", file.path, entry.name)))
                        .collect(),
                );
            } else if let Some((crc32, size)) = archive::gzip_trailer(data) {
                content = LogContent::known(crc32, size);
            }
            PlannedSource { file, content, zip }
        })
        .collect();

    claims.checksum_files(sources.iter().flat_map(|source| match &source.zip {
        Some(logs) => logs.iter().map(|(_, content)| content).collect(),
        None => vec![&source.content],
    }));

    let mut total = 0;
    sources.retain_mut(|source| {
        let mut claim = |content: &Arc<LogContent>| {
            let first = claims.claim(content);
            total += if first { content.size() } else { 0 };
            first
        };
        match &mut source.zip {
            Some(logs) => {
                logs.retain(|(_, content)| claim(content));
                !logs.is_empty()
            }
            None => claim(&source.content),
        }
    });
    (sources, total, unread)
}

/// Recursively expands all paths (files, directories, zip, gzip) into classified [`LogSourceItem`]s.
fn expand_log_sources(
    paths: &[String],
    app_handle: Option<&AppHandle>,
) -> Result<Vec<LogSourceItem>, String> {
    let file_paths = collect_candidate_paths(paths);
    if file_paths.is_empty() {
        return Err("No valid log or archive files found".into());
    }
    let total_paths = file_paths.len();
    let progress_count = AtomicUsize::new(0);

    let candidate_items: Vec<Vec<LogSourceItem>> = file_paths
        .into_par_iter()
        .map(|path| {
            let items = open_candidate(&path).map(expand_candidate).unwrap_or_default();
            let done = progress_count.fetch_add(1, Ordering::Relaxed) + 1;
            report_read_progress(app_handle, done, total_paths);
            items
        })
        .collect();

    let items: Vec<LogSourceItem> = candidate_items.into_iter().flatten().collect();
    Ok(items)
}

/// Every existing path under `paths`, with directories walked recursively.
fn collect_candidate_paths(paths: &[String]) -> Vec<PathBuf> {
    let mut file_paths = Vec::new();
    for candidate in paths {
        let path = Path::new(candidate);
        if path.exists() {
            collect_paths_recursive(path, &mut file_paths);
        }
    }
    file_paths
}

/// Report how far the file scan has come.
fn report_read_progress(app_handle: Option<&AppHandle>, done: usize, total: usize) {
    emit_progress(
        app_handle,
        "reading",
        done,
        total,
        ((done * 100) / total).min(99) as u32,
    );
}

/// One open candidate file, ready to be expanded.
struct CandidateFile {
    path: String,
    name: String,
    mmap: memmap2::Mmap,
    stamp: FileStamp,
    size: u64,
    category: LogCategory,
}

/// Open a candidate path and classify it; `None` for empty, unreadable, or skipped files.
fn open_candidate(path: &Path) -> Option<CandidateFile> {
    let path_str = path.to_string_lossy().to_string();
    let name = path
        .file_name()
        .and_then(|file_name| file_name.to_str())
        .unwrap_or(&path_str)
        .to_string();
    let file = File::open(path).ok()?;
    let metadata = file.metadata().ok()?;
    if metadata.len() == 0 {
        return None;
    }
    let mmap = unsafe { MmapOptions::new().map(&file) }.ok()?;
    let category = classifier::classify_file_or_entry(&name, &mmap);
    if category == LogCategory::Skip {
        return None;
    }
    Some(CandidateFile {
        path: path_str,
        name,
        mmap,
        stamp: FileStamp::new(path, &metadata),
        size: metadata.len(),
        category,
    })
}

/// `open_candidate` for an import of `paths`: a log of an unknown type is read as PM2 when
/// it was picked itself, like a single file, and dropped when it only lies in a folder.
fn open_chosen(path: &Path, paths: &[String]) -> Option<CandidateFile> {
    let mut file = open_candidate(path)?;
    if file.category == LogCategory::Unknown && paths.contains(&file.path) {
        file.category = LogCategory::Pm2;
    }
    Some(file)
}

/// Expand one candidate into the log items it carries.
fn expand_candidate(candidate: CandidateFile) -> Vec<LogSourceItem> {
    match candidate.category {
        LogCategory::Archive => expand_extended_archive(
            &candidate.name,
            &candidate.path,
            extended_archive::ArchiveSource::Mmap(candidate.mmap),
            0,
        ),
        LogCategory::Zip | LogCategory::Gzip => expand_archive_bytes(
            &candidate.name,
            &candidate.path,
            Cow::Borrowed(&candidate.mmap[..]),
            0,
        ),
        category => vec![LogSourceItem {
            data: LogData::Mmap(candidate.mmap),
            size: candidate.size as usize,
            category,
        }],
    }
}

/// Expand ZIP/GZIP content recursively while leaving ordinary logs in owned buffers.
fn expand_archive_bytes(
    name: &str,
    path: &str,
    data: Cow<'_, [u8]>,
    depth: usize,
) -> Vec<LogSourceItem> {
    if extended_archive::is_archive_name(name) || extended_archive::is_archive_content(&data) {
        return expand_extended_archive(
            name,
            path,
            extended_archive::ArchiveSource::Buffer(data.into_owned()),
            depth,
        );
    }
    if data.starts_with(b"PK\x03\x04") {
        if depth >= MAX_ARCHIVE_DEPTH {
            eprintln!("Skipping archive nested deeper than {MAX_ARCHIVE_DEPTH}: '{path}'");
            return Vec::new();
        }
        return expand_zip_bytes(data.as_ref(), path, depth);
    }

    if data.starts_with(b"\x1f\x8b") {
        if depth >= MAX_ARCHIVE_DEPTH {
            eprintln!("Skipping archive nested deeper than {MAX_ARCHIVE_DEPTH}: '{path}'");
            return Vec::new();
        }
        let mut output = Vec::new();
        if let Err(error) = archive::decompress_gzip(&data, &mut output) {
            eprintln!("Failed to decompress GZIP '{path}': {error}");
            return Vec::new();
        }
        let clean_name = name.strip_suffix(".gz").unwrap_or(name);
        return expand_archive_bytes(clean_name, path, Cow::Owned(output), depth + 1);
    }

    let category = classifier::classify_file_or_entry(name, &data);
    if matches!(
        category,
        LogCategory::Skip | LogCategory::Zip | LogCategory::Gzip | LogCategory::Archive
    ) {
        return Vec::new();
    }

    let size = data.len();
    vec![LogSourceItem {
        data: LogData::Buffer(data.into_owned()),
        size,
        category,
    }]
}

fn expand_extended_archive(
    name: &str,
    path: &str,
    source: extended_archive::ArchiveSource,
    depth: usize,
) -> Vec<LogSourceItem> {
    if depth >= MAX_ARCHIVE_DEPTH {
        eprintln!("Skipping archive nested deeper than {MAX_ARCHIVE_DEPTH}: '{path}'");
        return Vec::new();
    }
    let mut items = Vec::new();
    if let Err(error) = extended_archive::for_each_entry(name, source, |entry_name, content| {
        let entry_path = format!("{path}/{entry_name}");
        items.extend(expand_archive_bytes(entry_name, &entry_path, content, depth + 1));
    }) {
        eprintln!("Failed to read archive '{path}': {error}");
        return Vec::new();
    }
    items
}

/// Expand a ZIP archive into one item per usable entry, preferring large entries first.
fn expand_zip_bytes(data: &[u8], archive_path: &str, depth: usize) -> Vec<LogSourceItem> {
    let entries = match archive::parse_zip_entries(data) {
        Ok(entries) => entries,
        Err(error) => {
            eprintln!("Failed to parse ZIP archive '{archive_path}': {error}");
            return Vec::new();
        }
    };
    let mut valid_entries: Vec<_> = entries.into_iter().filter(is_extractable_entry).collect();
    valid_entries.sort_by_key(|entry| std::cmp::Reverse(entry.compressed_size));

    valid_entries
        .into_par_iter()
        .flat_map_iter(|entry| extract_zip_item(data, archive_path, entry, depth + 1))
        .collect()
}

/// A ZIP directory row worth decompressing.
fn is_extractable_entry(entry: &archive::ZipEntryMeta) -> bool {
    let clean = entry.name.rsplit('/').next().unwrap_or(&entry.name).to_ascii_lowercase();
    !clean.starts_with('.')
        && !clean.starts_with("__macosx")
        && !entry.name.ends_with('/')
        && !clean.contains("error")
        && entry.uncompressed_size > 0
}

/// Decompress one ZIP entry, recursively expanding nested archives.
fn extract_zip_item(
    data: &[u8],
    archive_path: &str,
    entry: archive::ZipEntryMeta,
    depth: usize,
) -> Vec<LogSourceItem> {
    let name = entry.name.rsplit('/').next().unwrap_or(&entry.name);
    let path = format!("{archive_path}/{}", entry.name);
    let Ok(content) = archive::extract_zip_entry(data, &entry) else {
        return Vec::new();
    };
    expand_archive_bytes(name, &path, content, depth)
}

/// What a shard parser needs to read the lines starting in `start..end`: the byte before
/// `start`, which tells whether a line starts there, and up to `extend` bytes past `end`.
fn shard_bytes(data: &[u8], start: usize, end: usize, extend: usize) -> &[u8] {
    &data[start.saturating_sub(1)..(end + extend).min(data.len())]
}

/// One shard range inside an in-memory log buffer.
struct ShardTaskRef<'a> {
    data: &'a [u8],
    start: usize,
    end: usize,
    file_size: usize,
}

pub fn parse_pm2_files_internal(
    paths: &[String],
    options: &Pm2ParseOptions,
    app_handle: Option<&AppHandle>,
) -> Result<(Vec<pm2_core::Pm2Engine>, Pm2ParseResult), String> {
    if paths.is_empty() {
        return Err("No file paths provided".into());
    }

    // Direct fast-path for single raw file (benchmarked path)
    if paths.len() == 1 {
        let path = &paths[0];
        let file_path = Path::new(path);
        if file_path.is_file() {
            let file = File::open(file_path).map_err(|e| format!("Failed to open '{path}': {e}"))?;
            let mmap = unsafe { MmapOptions::new().map(&file) }
                .map_err(|e| format!("Failed to memory-map '{path}': {e}"))?;
            if !is_compressed_or_archive(path, &mmap) {
                return parse_pm2_raw_mmaps(vec![(path.clone(), mmap)], options, app_handle);
            }
        }
    }

    // Multi-source or archive/directory path
    let items = expand_log_sources(paths, app_handle)?;
    let pm2_items: Vec<_> = items
        .into_iter()
        .filter(|i| i.category == LogCategory::Pm2 || i.category == LogCategory::Unknown)
        .collect();

    if pm2_items.is_empty() {
        return Err("No PM2 API access logs found in provided sources".into());
    }

    parse_pm2_items(pm2_items, options, app_handle)
}

fn parse_pm2_raw_mmaps(
    mmaps_with_paths: Vec<(String, memmap2::Mmap)>,
    options: &Pm2ParseOptions,
    app_handle: Option<&AppHandle>,
) -> Result<(Vec<pm2_core::Pm2Engine>, Pm2ParseResult), String> {
    let started = Instant::now();
    let files = mmaps_with_paths
        .into_iter()
        .map(|(_path, mmap)| mmap)
        .collect();
    let (mmaps, ranges) = plan_shard_ranges(files, available_parallelism(), pm2_shard_plan);
    let total_bytes = total_mapped_bytes(&mmaps);
    let completed_bytes = AtomicU64::new(0);
    let shard_options = Pm2ShardOptions::new(options);

    let (mut shards, partials) = parse_pm2_mmap_shards(
        &mmaps,
        &ranges,
        &shard_options,
        app_handle,
        &completed_bytes,
        total_bytes,
    );
    drop_in_background(mmaps);
    emit_progress(
        app_handle,
        "complete",
        total_bytes as usize,
        total_bytes as usize,
        100,
    );

    let json = finalize::finalize_pm2_with_partials(&mut shards, options, partials)?;
    let result = pm2_result(&shards, json, started.elapsed().as_millis() as u64);
    Ok((shards, result))
}

/// Parse every planned shard slice in parallel, reporting progress as they finish.
fn parse_pm2_mmap_shards(
    mmaps: &[memmap2::Mmap],
    ranges: &[ShardRange],
    options: &Pm2ShardOptions,
    app_handle: Option<&AppHandle>,
    completed_bytes: &AtomicU64,
    total_bytes: u64,
) -> (Vec<pm2_core::Pm2Engine>, Vec<pm2_core::DecodedPartial>) {
    ranges
        .par_iter()
        .map(|&(file_index, start, end, file_size)| {
            let mut engine = pm2_core::Pm2Engine::new();
            engine.parse_shard(
                shard_bytes(&mmaps[file_index], start, end, LINE_EXTEND),
                start as f64,
                end as f64,
                file_size as f64,
            );
            advance_progress(completed_bytes, (end - start) as u64, total_bytes, app_handle);
            let partial = options.reaggregate(&mut engine);
            (engine, partial)
        })
        .unzip()
}

/// `(file index, shard start, shard end, file size)` for one rayon task.
type ShardRange = (usize, usize, usize, usize);

/// The parallelism every shard plan is sized to.
fn available_parallelism() -> usize {
    std::thread::available_parallelism()
        .map(|count| count.get())
        .unwrap_or(4)
}

/// Pair every mapped file with its planned shard ranges.
fn plan_shard_ranges(
    files: Vec<memmap2::Mmap>,
    cpus: usize,
    plan: fn(usize, usize) -> Vec<(usize, usize)>,
) -> (Vec<memmap2::Mmap>, Vec<ShardRange>) {
    let mut mmaps = Vec::with_capacity(files.len());
    let mut ranges = Vec::new();
    for (file_index, mmap) in files.into_iter().enumerate() {
        let file_size = mmap.len();
        for (start, end) in plan(file_size, cpus) {
            ranges.push((file_index, start, end, file_size));
        }
        mmaps.push(mmap);
    }
    (mmaps, ranges)
}

/// Total bytes across the mapped files.
fn total_mapped_bytes(mmaps: &[memmap2::Mmap]) -> u64 {
    mmaps.iter().map(|mmap| mmap.len() as u64).sum()
}

/// Unmapping multi-GB views blocks the caller for a while on Windows, so hand
/// them to a detached thread once parsing is done.
fn drop_in_background<Value: Send + 'static>(value: Value) {
    std::thread::spawn(move || drop(value));
}

/// Count one finished shard and report the running percentage.
fn advance_progress(
    completed: &AtomicU64,
    task_bytes: u64,
    total_bytes: u64,
    app_handle: Option<&AppHandle>,
) {
    let Some(app) = app_handle else {
        return;
    };
    let done = completed.fetch_add(task_bytes, Ordering::Relaxed) + task_bytes;
    let percent = (done * 100)
        .checked_div(total_bytes)
        .map(|percent| percent.min(99) as u32)
        .unwrap_or(99);
    emit_progress(
        Some(app),
        "parsing",
        done as usize,
        total_bytes as usize,
        percent,
    );
}

/// The reaggregation settings every PM2 shard parse shares.
struct Pm2ShardOptions {
    mode: u8,
    status: u8,
    min_ms: f32,
    date_filter: String,
}

impl Pm2ShardOptions {
    fn new(options: &Pm2ParseOptions) -> Self {
        Self {
            mode: mode_code(options.normalize_mode.as_deref()),
            status: status_code(options.status_family.as_deref()),
            min_ms: options.min_ms.unwrap_or(0.0),
            date_filter: options.date_filter.clone().unwrap_or_default(),
        }
    }

    fn reaggregate(&self, engine: &mut pm2_core::Pm2Engine) -> pm2_core::DecodedPartial {
        engine.reaggregate_decoded(self.mode, self.status, self.min_ms, self.date_filter.as_bytes(), true)
    }
}

/// The counters and payload every PM2 parse result carries.
fn pm2_result(shards: &[pm2_core::Pm2Engine], json: String, elapsed_ms: u64) -> Pm2ParseResult {
    Pm2ParseResult {
        payload: publish_payload(json),
        hit_count: shards.iter().map(|shard| shard.hit_count()).sum(),
        unmatched_count: shards.iter().map(|shard| shard.unmatched_count()).sum(),
        methods_mask: shards
            .iter()
            .fold(0u8, |mask, shard| mask | shard.methods_mask()),
        shard_count: shards.len(),
        parse_wall_ms: elapsed_ms,
    }
}

/// The payload every Mongo parse result carries.
fn mongo_result(engine: &mongo_core::MongoEngine, json: String, elapsed_ms: u64) -> MongoParseResult {
    MongoParseResult {
        payload: publish_payload(json),
        parse_wall_ms: elapsed_ms,
        slow_query_count: engine.slow_query_count(),
        total_lines: engine.total_lines(),
    }
}

/// Reaggregate a merged Mongo engine with the current filters.
fn filtered_mongo_json(engine: &mongo_core::MongoEngine, options: &MongoFilterOptions) -> String {
    engine.reaggregate(
        &options.operation,
        &options.issue,
        options.min_duration_ms,
        &options.collection,
        &options.search,
        &options.user,
        &options.client,
        &options.date,
        &options.order,
    )
}

/// Equal-sized shard ranges for one file, in one place so every caller splits a
/// file into identical shards.
fn pm2_shard_plan(file_size: usize, cpus: usize) -> Vec<(usize, usize)> {
    let n_shards = if file_size <= 8 * 1024 * 1024 {
        1
    } else {
        file_size.div_ceil(16 * 1024 * 1024).clamp(1, cpus.min(16))
    };
    let chunk_size = file_size.div_ceil(n_shards);
    let mut plan = Vec::with_capacity(n_shards);
    for i in 0..n_shards {
        let start = i * chunk_size;
        if start >= file_size {
            break;
        }
        plan.push((start, ((i + 1) * chunk_size).min(file_size)));
    }
    plan
}

fn mongo_shard_plan(file_size: usize, cpus: usize) -> Vec<(usize, usize)> {
    let n_shards = if file_size <= 8 * 1024 * 1024 {
        1
    } else {
        file_size.div_ceil(16 * 1024 * 1024).clamp(1, cpus.min(16))
    };
    let chunk_size = file_size.div_ceil(n_shards);
    let mut plan = Vec::with_capacity(n_shards);
    for i in 0..n_shards {
        let start = i * chunk_size;
        if start >= file_size {
            break;
        }
        plan.push((start, ((i + 1) * chunk_size).min(file_size)));
    }
    plan
}

fn parse_mongo_raw_mmaps(
    mmaps_with_paths: Vec<(String, memmap2::Mmap)>,
    options: &MongoFilterOptions,
    app_handle: Option<&AppHandle>,
    existing_engine: Option<mongo_core::MongoEngine>,
) -> Result<(mongo_core::MongoEngine, MongoParseResult), String> {
    let started = Instant::now();
    let mmaps: Vec<_> = mmaps_with_paths
        .into_iter()
        .map(|(_path, mmap)| mmap)
        .collect();
    let total_bytes = total_mapped_bytes(&mmaps);
    let completed_bytes = AtomicU64::new(0);

    let logs: Vec<&[u8]> = mmaps.iter().map(|mmap| &mmap[..]).collect();
    let parsed = parse_mongo_logs(&logs, |bytes| {
        advance_progress(&completed_bytes, bytes, total_bytes, app_handle);
    });
    drop_in_background(mmaps);
    emit_progress(
        app_handle,
        "complete",
        total_bytes as usize,
        total_bytes as usize,
        100,
    );

    let engine = add_to_mongo(existing_engine, parsed);
    let json = filtered_mongo_json(&engine, options);
    let result = mongo_result(&engine, json, started.elapsed().as_millis() as u64);
    Ok((engine, result))
}

/// Parse logs in parallel into one engine; `advance` counts the parsed bytes.
fn parse_mongo_logs(
    logs: &[&[u8]],
    advance: impl Fn(u64) + Sync,
) -> Option<mongo_core::MongoEngine> {
    let mut tasks = Vec::new();
    for data in logs {
        for start in (0..data.len()).step_by(MONGO_SHARD_BYTES) {
            let end = (start + MONGO_SHARD_BYTES).min(data.len());
            tasks.push(ShardTaskRef { data, start, end, file_size: data.len() });
        }
    }
    let records = (tasks.len() > 1).then(Arc::<mongo_core::Records>::default);
    let merge = Mutex::new(chunk_logs::MongoMerge::default());
    // `par_bridge` hands the shards out in order, so that merging keeps up.
    tasks.iter().enumerate().par_bridge().for_each(|(index, task)| {
        let mut engine = mongo_core::MongoEngine::for_shard(records.clone());
        engine.parse_shard(
            shard_bytes(task.data, task.start, task.end, mongo_core::MONGO_LINE_EXTEND),
            task.start as f64,
            task.end as f64,
            task.file_size as f64,
        );
        advance((task.end - task.start) as u64);
        chunk_logs::MongoMerge::add(&merge, index, engine);
    });
    chunk_logs::MongoMerge::finish(merge)
}

/// Add `parsed` engines, in log order, to the ones already loaded.
fn add_to_mongo(
    existing: Option<mongo_core::MongoEngine>,
    parsed: impl IntoIterator<Item = mongo_core::MongoEngine>,
) -> mongo_core::MongoEngine {
    existing
        .into_iter()
        .chain(parsed)
        .reduce(|mut engine, next| {
            engine.merge(next);
            engine
        })
        .unwrap_or_default()
}

fn parse_pm2_items(
    items: Vec<LogSourceItem>,
    options: &Pm2ParseOptions,
    app_handle: Option<&AppHandle>,
) -> Result<(Vec<pm2_core::Pm2Engine>, Pm2ParseResult), String> {
    let started = Instant::now();
    let tasks = plan_pm2_item_ranges(&items, available_parallelism());

    let total_bytes: u64 = items.iter().map(|item| item.size as u64).sum();
    let progress = SharedProgress::new(app_handle, total_bytes);
    let shard_options = Pm2ShardOptions::new(options);

    let task_count = tasks.len();
    let t_shards = Instant::now();
    let (mut shards, partials) = parse_pm2_item_shards(&tasks, &shard_options, &progress);
    let shards_ms = t_shards.elapsed().as_millis();
    drop_in_background(items);
    emit_progress(
        app_handle,
        "complete",
        total_bytes as usize,
        total_bytes as usize,
        100,
    );

    let t_fin = Instant::now();
    let json = finalize::finalize_pm2_with_partials(&mut shards, options, partials)?;
    let fin_ms = t_fin.elapsed().as_millis();
    eprintln!("[pm2-timing] shards ({task_count} tasks): {shards_ms}ms, finalize: {fin_ms}ms");
    let result = pm2_result(&shards, json, started.elapsed().as_millis() as u64);
    Ok((shards, result))
}

/// Every shard range the in-memory items are split into.
fn plan_pm2_item_ranges<'a>(items: &'a [LogSourceItem], cpus: usize) -> Vec<ShardTaskRef<'a>> {
    let mut tasks = Vec::new();
    for item in items {
        for (start, end) in pm2_shard_plan(item.size, cpus) {
            tasks.push(ShardTaskRef {
                data: &item.data,
                start,
                end,
                file_size: item.size,
            });
        }
    }
    tasks
}

/// Parse every planned item slice in parallel; `progress` counts finished bytes.
fn parse_pm2_item_shards(
    tasks: &[ShardTaskRef],
    options: &Pm2ShardOptions,
    progress: &SharedProgress<'_>,
) -> (Vec<pm2_core::Pm2Engine>, Vec<pm2_core::DecodedPartial>) {
    tasks
        .par_iter()
        .map(|task| {
            let mut engine = pm2_core::Pm2Engine::new();
            engine.parse_shard(
                shard_bytes(task.data, task.start, task.end, LINE_EXTEND),
                task.start as f64,
                task.end as f64,
                task.file_size as f64,
            );
            progress.add((task.end - task.start) as u64);
            let partial = options.reaggregate(&mut engine);
            (engine, partial)
        })
        .unzip()
}

pub fn parse_mongo_files_internal(
    paths: &[String],
    options: &MongoFilterOptions,
    app_handle: Option<&AppHandle>,
) -> Result<(mongo_core::MongoEngine, MongoParseResult), String> {
    if paths.is_empty() {
        return Err("No file paths provided".into());
    }

    // Direct fast-path for single raw file (benchmarked path)
    if paths.len() == 1 {
        let path = &paths[0];
        let file_path = Path::new(path);
        if file_path.is_file() {
            let file = File::open(file_path).map_err(|e| format!("Failed to open '{path}': {e}"))?;
            let mmap = unsafe { MmapOptions::new().map(&file) }
                .map_err(|e| format!("Failed to memory-map '{path}': {e}"))?;
            if !is_compressed_or_archive(path, &mmap) {
                return parse_mongo_raw_mmaps(vec![(path.clone(), mmap)], options, app_handle, None);
            }
        }
    }

    let items = expand_log_sources(paths, app_handle)?;
    let mongo_items: Vec<_> = items
        .into_iter()
        .filter(|i| i.category == LogCategory::Mongo || i.category == LogCategory::Unknown)
        .collect();

    if mongo_items.is_empty() {
        return Err("No MongoDB logs found in provided sources".into());
    }

    parse_mongo_items(mongo_items, options, app_handle)
}

fn parse_mongo_items(
    items: Vec<LogSourceItem>,
    options: &MongoFilterOptions,
    app_handle: Option<&AppHandle>,
) -> Result<(mongo_core::MongoEngine, MongoParseResult), String> {
    let started = Instant::now();
    let total_bytes: u64 = items.iter().map(|item| item.size as u64).sum();
    let progress = SharedProgress::new(app_handle, total_bytes);
    let logs: Vec<&[u8]> = items.iter().map(|item| &item.data[..]).collect();
    let engine = parse_mongo_logs(&logs, |bytes| progress.add(bytes)).unwrap_or_default();
    drop_in_background(items);
    emit_progress(
        app_handle,
        "complete",
        total_bytes as usize,
        total_bytes as usize,
        100,
    );
    let json = filtered_mongo_json(&engine, options);
    let result = mongo_result(&engine, json, started.elapsed().as_millis() as u64);
    Ok((engine, result))
}

#[expect(
    clippy::too_many_arguments,
    reason = "the entry points thread the app handle and engine state straight through"
)]
fn ingest_single_zip(
    zip_path: &str,
    mmap: &memmap2::Mmap,
    pm2_options: &Pm2ParseOptions,
    mongo_options: &MongoFilterOptions,
    upload_mode: Option<&str>,
    app_handle: Option<&AppHandle>,
    state: &AppState,
    t0: Instant,
    nginx_context: &nginx::Ingest<'_>,
    loaded: &[LoadedContent],
) -> Result<Option<NativeIngestResult>, String> {
    let claims = ContentClaims::new(loaded);
    let Some(ZipEntryGroups { pm2, mongo, nginx, unread }) =
        classify_zip_entries(mmap, archive::parse_zip_entries(mmap)?, &claims)
    else {
        return Ok(None);
    };
    if pm2.is_empty() && mongo.is_empty() && nginx.is_empty() {
        let shown = claims.into_shown();
        if shown.is_empty() {
            if !unread.is_empty() {
                return Err(unread_error(&unread));
            }
            return Err("No valid log files found in ZIP archive".into());
        }
        return report_loaded(state, &shown, pm2_options, mongo_options, nginx_context, t0).map(Some);
    }

    let progress_bytes = [&pm2, &mongo, &nginx]
        .into_iter()
        .flatten()
        .map(|(_, content)| content.size())
        .sum();
    let mut progress = SharedProgress::new(app_handle, progress_bytes);
    progress.nginx = Some(nginx_context);
    progress.unread = Mutex::new(unread);

    let ((pm2_outcome, mongo_outcome), nginx_outcome) = rayon::join(|| rayon::join(
        || {
            ingest_zip_pm2(mmap, zip_path, pm2, pm2_options, &progress)
        },
        || {
            ingest_zip_mongo(
                mmap,
                zip_path,
                mongo,
                mongo_options,
                upload_mode,
                &progress,
                state,
            )
        },
    ), || {
        if !nginx.is_empty() && !nginx_context.prepare() {
            return Err("Nginx import cancelled".to_string());
        }
        let options = Pm2ShardOptions::new(pm2_options);
        nginx
            .into_par_iter()
            .map(|log| parse_zip_log(mmap, zip_path, log, LogCategory::Nginx, &options, &progress))
            .collect::<Result<Vec<_>, _>>()
            .map(join_logs)
    });

    let (nginx_shards, mut nginx_files, nginx_logs) = nginx_outcome?;
    let nginx_result = nginx_context.finish(nginx_shards.nginx, nginx_logs, t0)?;

    let mut result = finish_zip_ingest(
        state,
        pm2_outcome?,
        mongo_outcome?,
        pm2_options,
        upload_mode,
        app_handle,
        t0,
    )?;
    result.total_bytes += sum_file_sizes(&nginx_files);
    result.files.append(&mut nginx_files);
    result.nginx = nginx_result;
    result.unread = progress.unread.into_inner().unwrap();
    if result.files.is_empty() && !result.unread.is_empty() {
        return Err(unread_error(&result.unread));
    }
    Ok(Some(result))
}

/// Store both halves of a ZIP ingest and assemble the result.
fn finish_zip_ingest(
    state: &AppState,
    pm2_outcome: Option<ZipPm2Outcome>,
    mongo_outcome: Option<ZipMongoOutcome>,
    pm2_options: &Pm2ParseOptions,
    upload_mode: Option<&str>,
    app_handle: Option<&AppHandle>,
    t0: Instant,
) -> Result<NativeIngestResult, String> {
    let mut files = Vec::new();
    let mut total_bytes = 0u64;
    let pm2 = match pm2_outcome {
        Some(mut outcome) => {
            total_bytes += sum_file_sizes(&outcome.files);
            files.append(&mut outcome.files);
            let ZipPm2Outcome { shards, result, logs, .. } = outcome;
            Some(store_pm2_shards(state, shards, logs, result, pm2_options, upload_mode)?)
        }
        None => None,
    };
    let mongo = match mongo_outcome {
        Some(mut outcome) => {
            total_bytes += sum_file_sizes(&outcome.files);
            files.append(&mut outcome.files);
            *state.mongo.lock().unwrap() = outcome.loaded;
            Some(outcome.result)
        }
        None => None,
    };
    emit_progress(app_handle, "complete", 100, 100, 100);
    Ok(NativeIngestResult {
        pm2,
        mongo,
        nginx: None,
        files,
        unread: Vec::new(),
        total_bytes,
        parse_wall_ms: t0.elapsed().as_millis() as u64,
    })
}

/// A ZIP archive's logs, split by category.
#[derive(Default)]
struct ZipEntryGroups {
    pm2: Vec<ZipLog>,
    mongo: Vec<ZipLog>,
    nginx: Vec<ZipLog>,
    /// Names of the entries that cannot be decompressed.
    unread: Vec<String>,
}

/// Split a ZIP's logs by name, or by their first bytes when the name is inconclusive,
/// dropping the copies. `None` when an entry is an archive itself: the general
/// pipeline identifies the logs inside it.
fn classify_zip_entries(
    mmap: &memmap2::Mmap,
    entries: Vec<archive::ZipEntryMeta>,
    claims: &ContentClaims,
) -> Option<ZipEntryGroups> {
    let mut groups = ZipEntryGroups::default();
    for (entry, content) in zip_logs(entries) {
        if !entry.is_readable() {
            groups.unread.push(file_name_of(&entry.name));
            continue;
        }
        let head = archive::zip_entry_head(mmap, &entry);
        if extended_archive::is_archive_name(&entry.name)
            || matches!(
                classifier::classify_content(&head),
                LogCategory::Zip | LogCategory::Gzip | LogCategory::Archive
            )
        {
            return None;
        }
        if !claims.claim(&content) {
            continue;
        }
        let category = match classifier::classify_name(&entry.name) {
            named @ (LogCategory::Pm2 | LogCategory::Mongo | LogCategory::Nginx) => named,
            _ => classifier::classify_file_or_entry(&entry.name, &head),
        };
        match category {
            LogCategory::Pm2 => groups.pm2.push((entry, content)),
            LogCategory::Mongo => groups.mongo.push((entry, content)),
            LogCategory::Nginx => groups.nginx.push((entry, content)),
            _ => {}
        }
    }
    // Longest Processing Time first: the biggest entries start earliest.
    for logs in [&mut groups.pm2, &mut groups.mongo, &mut groups.nginx] {
        logs.sort_by_key(|(entry, _)| std::cmp::Reverse(entry.compressed_size));
    }
    Some(groups)
}

/// Parse one ZIP entry, while it decompresses if it is large.
fn parse_zip_log(
    mmap: &memmap2::Mmap,
    zip_path: &str,
    (entry, content): ZipLog,
    category: LogCategory,
    options: &Pm2ShardOptions,
    progress: &SharedProgress<'_>,
) -> Result<ParsedLog, String> {
    let shards = match parse_deflated_entry(mmap, &entry, category, options, progress) {
        Some(shards) => shards,
        None => {
            let data = archive::extract_zip_entry(mmap, &entry)?;
            parse_log(&data, category, options, progress, available_parallelism())
        }
    };
    let file = NativeFileInfo {
        name: file_name_of(&entry.name),
        path: format!("{zip_path}/{}", entry.name),
        size: entry.uncompressed_size as u64,
        category: category_label(category).to_string(),
    };
    Ok(ParsedLog { file, content, shards })
}

/// Parse a large deflated ZIP entry while it decompresses; `None` when that does not work.
fn parse_deflated_entry(
    zip_bytes: &[u8],
    entry: &archive::ZipEntryMeta,
    category: LogCategory,
    options: &Pm2ShardOptions,
    progress: &SharedProgress<'_>,
) -> Option<LogShards> {
    if entry.encrypted || entry.compression_method != 8 {
        return None;
    }
    let data = &zip_bytes[entry.data_start..entry.data_start + entry.compressed_size];
    chunk_logs::parse_deflated(data, entry.uncompressed_size, entry.crc32, category, options, progress)
}

/// Parse one category's entries in parallel, noting the ones that cannot be read.
fn parse_zip_logs(
    mmap: &memmap2::Mmap,
    zip_path: &str,
    entries: Vec<ZipLog>,
    category: LogCategory,
    options: &Pm2ShardOptions,
    progress: &SharedProgress<'_>,
) -> (LogShards, Vec<NativeFileInfo>, Vec<Arc<LogContent>>) {
    let logs = entries
        .into_par_iter()
        .filter_map(|log| {
            let name = file_name_of(&log.0.name);
            parse_zip_log(mmap, zip_path, log, category, options, progress)
                .inspect_err(|_| progress.unread.lock().unwrap().push(name))
                .ok()
        })
        .collect();
    join_logs(logs)
}

/// The shards, file rows and identities of `logs`, in order.
fn join_logs(logs: Vec<ParsedLog>) -> (LogShards, Vec<NativeFileInfo>, Vec<Arc<LogContent>>) {
    let mut shards = LogShards::default();
    let mut files = Vec::with_capacity(logs.len());
    let mut contents = Vec::with_capacity(logs.len());
    for mut log in logs {
        shards.append(&mut log.shards);
        files.push(log.file);
        contents.push(log.content);
    }
    (shards, files, contents)
}

/// The PM2 half of a ZIP ingest.
struct ZipPm2Outcome {
    shards: Vec<pm2_core::Pm2Engine>,
    result: Pm2ParseResult,
    files: Vec<NativeFileInfo>,
    logs: Vec<Arc<LogContent>>,
}

/// The Mongo half of a ZIP ingest.
struct ZipMongoOutcome {
    loaded: Loaded<Option<mongo_core::MongoEngine>>,
    result: MongoParseResult,
    files: Vec<NativeFileInfo>,
}

/// Parse the PM2 entries of a ZIP archive.
fn ingest_zip_pm2(
    mmap: &memmap2::Mmap,
    zip_path: &str,
    entries: Vec<ZipLog>,
    options: &Pm2ParseOptions,
    progress: &SharedProgress<'_>,
) -> Result<Option<ZipPm2Outcome>, String> {
    let started = Instant::now();
    let shard_options = Pm2ShardOptions::new(options);
    let (parsed, files, logs) =
        parse_zip_logs(mmap, zip_path, entries, LogCategory::Pm2, &shard_options, progress);
    if files.is_empty() {
        return Ok(None);
    }
    let LogShards { pm2: mut shards, pm2_partials, .. } = parsed;
    let json = finalize::finalize_pm2_with_partials(&mut shards, options, pm2_partials)?;
    let result = pm2_result(&shards, json, started.elapsed().as_millis() as u64);
    Ok(Some(ZipPm2Outcome {
        shards,
        result,
        files,
        logs,
    }))
}

/// Parse the Mongo entries of a ZIP archive.
#[expect(
    clippy::too_many_arguments,
    reason = "the ZIP branches thread the archive, its options, and the progress ticker"
)]
fn ingest_zip_mongo(
    mmap: &memmap2::Mmap,
    zip_path: &str,
    entries: Vec<ZipLog>,
    options: &MongoFilterOptions,
    upload_mode: Option<&str>,
    progress: &SharedProgress<'_>,
    state: &AppState,
) -> Result<Option<ZipMongoOutcome>, String> {
    let started = Instant::now();
    let shard_options = Pm2ShardOptions::new(&Pm2ParseOptions::default());
    let (parsed, files, mut logs) =
        parse_zip_logs(mmap, zip_path, entries, LogCategory::Mongo, &shard_options, progress);
    if files.is_empty() {
        return Ok(None);
    }
    let existing = take_loaded_mongo(state, upload_mode);
    let engine = add_to_mongo(existing.engine, parsed.mongo);
    let json = filtered_mongo_json(&engine, options);
    let result = mongo_result(&engine, json, started.elapsed().as_millis() as u64);
    logs.extend(existing.logs);
    Ok(Some(ZipMongoOutcome {
        loaded: Loaded { engine: Some(engine), logs },
        result,
        files,
    }))
}

/// Sum the sizes of the files an ingest reported.
fn sum_file_sizes(files: &[NativeFileInfo]) -> u64 {
    files.iter().map(|file| file.size).sum()
}

/// The shards parsed from one log.
#[derive(Default)]
struct LogShards {
    pm2: Vec<pm2_core::Pm2Engine>,
    pm2_partials: Vec<pm2_core::DecodedPartial>,
    mongo: Vec<mongo_core::MongoEngine>,
    nginx: Vec<nginx_core::Engine>,
}

impl LogShards {
    fn append(&mut self, other: &mut LogShards) {
        self.pm2.append(&mut other.pm2);
        self.pm2_partials.append(&mut other.pm2_partials);
        self.mongo.append(&mut other.mongo);
        self.nginx.append(&mut other.nginx);
    }
}

struct ParsedLog {
    file: NativeFileInfo,
    content: Arc<LogContent>,
    shards: LogShards,
}

#[derive(Default)]
struct IngestPipelineOutcome {
    logs: Vec<ParsedLog>,
    /// Path and error of every source that failed.
    archive_errors: Vec<(String, String)>,
    /// Names of the ZIP files that could not be read.
    unread: Vec<String>,
}

impl IngestPipelineOutcome {
    fn merge(&mut self, mut other: IngestPipelineOutcome) {
        self.logs.append(&mut other.logs);
        self.archive_errors.append(&mut other.archive_errors);
    }
}

fn parse_pm2_slice(
    data: &[u8],
    options: &Pm2ShardOptions,
    progress: &SharedProgress<'_>,
    cpus: usize,
) -> (Vec<pm2_core::Pm2Engine>, Vec<pm2_core::DecodedPartial>) {
    let plan = pm2_shard_plan(data.len(), cpus);
    plan.par_iter()
        .map(|&(start, end)| {
            let mut engine = pm2_core::Pm2Engine::new();
            engine.parse_shard(
                shard_bytes(data, start, end, LINE_EXTEND),
                start as f64,
                end as f64,
                data.len() as f64,
            );
            progress.add((end - start) as u64);
            let partial = options.reaggregate(&mut engine);
            (engine, partial)
        })
        .unzip()
}

/// Parse one decompressed log on all threads.
fn parse_log(
    data: &[u8],
    category: LogCategory,
    options: &Pm2ShardOptions,
    progress: &SharedProgress<'_>,
    cpus: usize,
) -> LogShards {
    let mut shards = LogShards::default();
    match category {
        LogCategory::Pm2 => {
            (shards.pm2, shards.pm2_partials) = parse_pm2_slice(data, options, progress, cpus);
        }
        LogCategory::Mongo => shards.mongo.extend(parse_mongo_logs(&[data], |bytes| progress.add(bytes))),
        LogCategory::Nginx => shards.nginx = nginx::parse_slice(data, progress, cpus),
        _ => {}
    }
    shards
}

/// The category of a log as the file lists name it.
fn category_label(category: LogCategory) -> &'static str {
    match category {
        LogCategory::Mongo => "mongo",
        LogCategory::Nginx => "nginx",
        _ => "pm2",
    }
}

#[expect(
    clippy::too_many_arguments,
    reason = "the pipeline threads the log, its options, and the progress ticker"
)]
fn pipeline_log_slice(
    name: &str,
    path: &str,
    data: &[u8],
    content: &Arc<LogContent>,
    category: LogCategory,
    shard_options: &Pm2ShardOptions,
    progress: &SharedProgress<'_>,
    cpus: usize,
) -> IngestPipelineOutcome {
    let mut outcome = IngestPipelineOutcome::default();
    if data.is_empty() || !matches!(category, LogCategory::Pm2 | LogCategory::Mongo | LogCategory::Nginx) {
        return outcome;
    }
    outcome.logs.push(ParsedLog {
        file: NativeFileInfo {
            name: name.to_string(),
            path: path.to_string(),
            size: data.len() as u64,
            category: category_label(category).to_string(),
        },
        content: content.clone(),
        shards: parse_log(data, category, shard_options, progress, cpus),
    });
    outcome
}

/// Parse `data`, whose bytes the caller claimed as `content`.
#[expect(
    clippy::too_many_arguments,
    reason = "the pipeline threads the source, its options, and the progress ticker"
)]
fn pipeline_archive_bytes(
    name: &str,
    path: &str,
    data: Cow<'_, [u8]>,
    content: &Arc<LogContent>,
    depth: usize,
    shard_options: &Pm2ShardOptions,
    progress: &SharedProgress<'_>,
    cpus: usize,
) -> IngestPipelineOutcome {
    if progress.is_broken(path) {
        return IngestPipelineOutcome::default();
    }
    if extended_archive::is_archive_name(name) || extended_archive::is_archive_content(&data) {
        return pipeline_extended_archive(
            name,
            path,
            extended_archive::ArchiveSource::Buffer(data.into_owned()),
            content,
            depth,
            shard_options,
            progress,
            cpus,
        );
    }
    if data.starts_with(b"PK\x03\x04") {
        if depth >= MAX_ARCHIVE_DEPTH {
            eprintln!("Skipping archive nested deeper than {MAX_ARCHIVE_DEPTH}: '{path}'");
            return IngestPipelineOutcome::default();
        }
        return pipeline_zip_bytes(&data, path, depth, shard_options, progress, cpus);
    }

    if data.starts_with(b"\x1f\x8b") {
        if depth >= MAX_ARCHIVE_DEPTH {
            eprintln!("Skipping archive nested deeper than {MAX_ARCHIVE_DEPTH}: '{path}'");
            return IngestPipelineOutcome::default();
        }
        let trailer = archive::gzip_trailer(&data);
        // The trailer identifies the log inside, which `plan_sources` already claimed
        // for a top-level file. Several members are identified by their compressed bytes.
        let content = &match trailer {
            Some((crc32, size)) if !content.is(crc32, size) => {
                let log = LogContent::known(crc32, size);
                if !progress.claim(&log) {
                    return IngestPipelineOutcome::default();
                }
                log
            }
            _ => content.clone(),
        };
        let clean_name = name.strip_suffix(".gz").unwrap_or(name);
        if let Some(outcome) = pipeline_gzip_chunks(clean_name, path, &data, content, shard_options, progress) {
            return outcome;
        }
        // A member nested in an archive streams into bounded chunk parsers, like large
        // ZIP entries: several whole outputs inflating at once would hold every
        // decompressed byte in memory.
        if trailer.is_some_and(|(_, size)| {
            depth > 0 && (STREAM_ENTRY_MIN_BYTES as u64..2 << 30).contains(&size)
        }) {
            let streamed = archive_stream::pipeline_gzip_entry(
                clean_name, path, &data, content.clone(), depth, shard_options, progress, cpus,
            );
            // A stream that does not match its trailer fails there and is decoded whole below.
            if !streamed.logs.is_empty() || streamed.archive_errors.is_empty() {
                return streamed;
            }
        }
        let mut output = Vec::new();
        if let Err(error) = archive::decompress_gzip(&data, &mut output) {
            eprintln!("Failed to decompress GZIP '{path}': {error}");
            return IngestPipelineOutcome {
                archive_errors: vec![(path.into(), format!("Failed to decompress GZIP '{path}': {error}"))],
                ..IngestPipelineOutcome::default()
            };
        }
        return pipeline_archive_bytes(clean_name, path, Cow::Owned(output), content, depth + 1, shard_options, progress, cpus);
    }

    let category = classifier::classify_file_or_entry(name, &data);
    if matches!(category, LogCategory::Skip | LogCategory::Zip | LogCategory::Gzip | LogCategory::Archive) {
        return IngestPipelineOutcome::default();
    }

    let clean = name.rsplit('/').next().unwrap_or(name);
    pipeline_log_slice(clean, path, &data, content, category, shard_options, progress, cpus)
}

/// Parse a large GZIP file with one log while it decompresses; `None` when that does not work.
fn pipeline_gzip_chunks(
    name: &str,
    path: &str,
    gz_bytes: &[u8],
    content: &Arc<LogContent>,
    options: &Pm2ShardOptions,
    progress: &SharedProgress<'_>,
) -> Option<IngestPipelineOutcome> {
    let (crc32, size) = archive::gzip_trailer(gz_bytes)?;
    let body = archive::gzip_deflate_body(gz_bytes).filter(|body| par_inflate::is_large(body.len()))?;
    let category = classifier::classify_file_or_entry(name, &archive::deflate_head(body));
    let shards = chunk_logs::parse_deflated(body, size as usize, crc32, category, options, progress)?;
    let file = NativeFileInfo {
        name: file_name_of(name),
        path: path.to_string(),
        size,
        category: category_label(category).to_string(),
    };
    Some(IngestPipelineOutcome {
        logs: vec![ParsedLog { file, content: content.clone(), shards }],
        ..IngestPipelineOutcome::default()
    })
}

#[expect(
    clippy::too_many_arguments,
    reason = "the pipeline threads the archive, its options, and the progress ticker"
)]
fn pipeline_extended_archive(
    name: &str,
    path: &str,
    source: extended_archive::ArchiveSource,
    content: &Arc<LogContent>,
    depth: usize,
    shard_options: &Pm2ShardOptions,
    progress: &SharedProgress<'_>,
    cpus: usize,
) -> IngestPipelineOutcome {
    if depth >= MAX_ARCHIVE_DEPTH {
        eprintln!("Skipping archive nested deeper than {MAX_ARCHIVE_DEPTH}: '{path}'");
        return IngestPipelineOutcome::default();
    }
    let file = content.stamp().filter(|_| depth == 0).map(|stamp| ArchiveFile::new(name, stamp.clone()));
    // Plain TAR entries are already borrowed directly from the mmap. Compressed
    // and solid formats instead overlap their decoder with bounded chunk parsing.
    let data = source.as_ref();
    if data.starts_with(b"Rar!\x1a\x07")
        || data.starts_with(b"7z\xbc\xaf\x27\x1c")
        || data.starts_with(b"\x1f\x8b")
        || data.starts_with(b"BZh")
        || data.starts_with(b"\xfd7zXZ\0")
    {
        return archive_stream::pipeline(name, path, source, file.as_ref(), depth, shard_options, progress, cpus);
    }
    let mut outcome = IngestPipelineOutcome::default();
    if let Err(error) = extended_archive::for_each_stream_nested_first(name, source, 1, |order, entry, data| {
        let extended_archive::EntryData::Borrowed(bytes) = data else {
            return Err("Unsupported archive".into());
        };
        let content = progress.entry_content(file.as_ref(), order, &entry);
        if content.needs_checksum() {
            content.set_crc32(libdeflater::crc32(bytes));
        }
        if progress.claim(&content) {
            let entry_path = format!("{path}/{}", entry.name);
            outcome.merge(pipeline_archive_bytes(
                entry.name, &entry_path, Cow::Borrowed(bytes), &content, depth + 1, shard_options, progress, cpus,
            ));
        }
        Ok(())
    }) {
        eprintln!("Failed to read archive '{path}': {error}");
        return IngestPipelineOutcome {
            archive_errors: vec![(path.into(), format!("Failed to read archive '{path}': {error}"))],
            ..IngestPipelineOutcome::default()
        };
    }
    outcome
}

fn pipeline_zip_bytes(
    zip_bytes: &[u8],
    archive_path: &str,
    depth: usize,
    shard_options: &Pm2ShardOptions,
    progress: &SharedProgress<'_>,
    cpus: usize,
) -> IngestPipelineOutcome {
    let entries = match archive::parse_zip_entries(zip_bytes) {
        Ok(entries) => entries,
        Err(error) => {
            eprintln!("Failed to parse ZIP archive '{archive_path}': {error}");
            return IngestPipelineOutcome {
                archive_errors: vec![(archive_path.into(), error)],
                ..IngestPipelineOutcome::default()
            };
        }
    };
    let logs = zip_logs(entries)
        .filter(|(entry, content)| {
            !progress.is_broken(&format!("{archive_path}/{}", entry.name)) && progress.claim(content)
        })
        .collect();
    pipeline_zip_logs(zip_bytes, logs, archive_path, depth, shard_options, progress, cpus)
}

/// Parse the claimed entries of one ZIP.
fn pipeline_zip_logs(
    zip_bytes: &[u8],
    mut logs: Vec<ZipLog>,
    archive_path: &str,
    depth: usize,
    shard_options: &Pm2ShardOptions,
    progress: &SharedProgress<'_>,
    cpus: usize,
) -> IngestPipelineOutcome {
    logs.sort_by_key(|(entry, _)| std::cmp::Reverse(entry.compressed_size));

    let outcomes: Vec<IngestPipelineOutcome> = logs
        .into_par_iter()
        .map(|(entry, content)| {
            let name = entry.name.rsplit('/').next().unwrap_or(&entry.name);
            let path = format!("{archive_path}/{}", entry.name);
            let chunks = par_inflate::is_large(entry.compressed_size).then(|| {
                let head = archive::zip_entry_head(zip_bytes, &entry);
                let category = classifier::classify_file_or_entry(&entry.name, &head);
                let shards = parse_deflated_entry(zip_bytes, &entry, category, shard_options, progress)?;
                Some((category, shards))
            });
            if let Some((category, shards)) = chunks.flatten() {
                let file = NativeFileInfo {
                    name: name.to_string(),
                    path,
                    size: entry.uncompressed_size as u64,
                    category: category_label(category).to_string(),
                };
                return IngestPipelineOutcome {
                    logs: vec![ParsedLog { file, content, shards }],
                    ..IngestPipelineOutcome::default()
                };
            }
            if entry.compression_method == 8 && entry.uncompressed_size >= STREAM_ENTRY_MIN_BYTES {
                let compressed = &zip_bytes[entry.data_start..entry.data_start + entry.compressed_size];
                return archive_stream::pipeline_zip_entry(
                    &path, &entry, content, compressed, depth, shard_options, progress, cpus,
                );
            }
            let data = match archive::extract_zip_entry(zip_bytes, &entry) {
                Ok(data) => data,
                Err(error) => return IngestPipelineOutcome {
                    archive_errors: vec![(path.clone(), format!("Failed to extract ZIP entry '{path}': {error}"))],
                    ..IngestPipelineOutcome::default()
                },
            };
            pipeline_archive_bytes(name, &path, data, &content, depth + 1, shard_options, progress, cpus)
        })
        .collect();

    let mut merged = IngestPipelineOutcome::default();
    for outcome in outcomes {
        merged.merge(outcome);
    }
    merged
}

fn pipeline_source(
    source: PlannedSource,
    shard_options: &Pm2ShardOptions,
    progress: &SharedProgress<'_>,
    cpus: usize,
) -> IngestPipelineOutcome {
    let PlannedSource { file, content, zip } = source;
    if let Some(logs) = zip {
        return pipeline_zip_logs(&file.mmap, logs, &file.path, 0, shard_options, progress, cpus);
    }
    match file.category {
        LogCategory::Archive => pipeline_extended_archive(
            &file.name,
            &file.path,
            extended_archive::ArchiveSource::Mmap(file.mmap),
            &content,
            0,
            shard_options,
            progress,
            cpus,
        ),
        LogCategory::Zip | LogCategory::Gzip => pipeline_archive_bytes(
            &file.name,
            &file.path,
            Cow::Borrowed(&file.mmap[..]),
            &content,
            0,
            shard_options,
            progress,
            cpus,
        ),
        category => pipeline_log_slice(
            &file.name,
            &file.path,
            &file.mmap,
            &content,
            category,
            shard_options,
            progress,
            cpus,
        ),
    }
}

/// Parse every source of one import, counting only the first copy of each log. Also
/// returns the views that already showed a copy.
fn pipeline_paths(
    paths: &[String],
    loaded: &[LoadedContent],
    shard_options: &Pm2ShardOptions,
    nginx_context: &nginx::Ingest<'_>,
    app_handle: Option<&AppHandle>,
) -> Result<(IngestPipelineOutcome, HashSet<LogCategory>), String> {
    let file_paths = collect_candidate_paths(paths);
    if file_paths.is_empty() {
        return Err("No valid log or archive files found".into());
    }
    let cpus = available_parallelism();
    let mut broken = HashSet::new();
    let mut archive_errors = Vec::new();
    loop {
        let files: Vec<CandidateFile> =
            file_paths.par_iter().filter_map(|path| open_chosen(path, paths)).collect();
        if files.is_empty() {
            return Err("No valid log files found in provided sources".into());
        }
        let claims = ContentClaims::new(loaded);
        let (sources, total_bytes, unread) = plan_sources(files, &claims, &broken);

        let mut progress = SharedProgress::new(app_handle, total_bytes);
        progress.nginx = Some(nginx_context);
        progress.claims = Some(&claims);
        progress.broken = Some(&broken);
        progress.archive_count =
            sources.iter().filter(|source| source.file.category == LogCategory::Archive).count().max(1);

        let outcomes: Vec<IngestPipelineOutcome> = sources
            .into_par_iter()
            .map(|source| pipeline_source(source, shard_options, &progress, cpus))
            .collect();
        let mut outcome = IngestPipelineOutcome::default();
        for parsed in outcomes {
            outcome.merge(parsed);
        }

        let mut failed = false;
        for (path, _) in &outcome.archive_errors {
            failed |= broken.insert(path.clone());
        }
        archive_errors.append(&mut outcome.archive_errors);
        if failed && claims.rejected_any() {
            // A log may have been skipped as a copy of one in a source that then failed,
            // so import again without the failed sources.
            continue;
        }

        // TAR entries are only compared here, once their checksums are known.
        let settled = ContentClaims::new(loaded);
        outcome.logs.retain(|log| settled.claim(&log.content));
        outcome.archive_errors = archive_errors;
        outcome.unread = unread;
        let mut shown = claims.into_shown();
        shown.extend(settled.into_shown());
        return Ok((outcome, shown));
    }
}

/// The logs an append is compared with; a replace starts without any.
fn loaded_logs(state: &AppState, upload_mode: Option<&str>) -> Vec<LoadedContent> {
    if upload_mode != Some("append") {
        return Vec::new();
    }
    let tag = |category, logs: &[Arc<LogContent>]| -> Vec<LoadedContent> {
        logs.iter().map(|content| (category, content.clone())).collect()
    };
    let mut loaded = tag(LogCategory::Pm2, &state.pm2.lock().unwrap().logs);
    loaded.extend(tag(LogCategory::Mongo, &state.mongo.lock().unwrap().logs));
    loaded.extend(tag(LogCategory::Nginx, &state.nginx.lock().unwrap().logs));
    loaded
}

/// The result of an append that only held copies: the `shown` views as they are.
fn report_loaded(
    state: &AppState,
    shown: &HashSet<LogCategory>,
    pm2_options: &Pm2ParseOptions,
    mongo_options: &MongoFilterOptions,
    nginx_context: &nginx::Ingest<'_>,
    t0: Instant,
) -> Result<NativeIngestResult, String> {
    let mut pm2 = None;
    if shown.contains(&LogCategory::Pm2) {
        let mut loaded = state.pm2.lock().unwrap();
        let json = finalize::finalize_pm2(&mut loaded.engine, pm2_options)?;
        pm2 = Some(pm2_result(&loaded.engine, json, t0.elapsed().as_millis() as u64));
    }
    let mut mongo = None;
    if shown.contains(&LogCategory::Mongo) {
        if let Some(engine) = &state.mongo.lock().unwrap().engine {
            let json = filtered_mongo_json(engine, mongo_options);
            mongo = Some(mongo_result(engine, json, t0.elapsed().as_millis() as u64));
        }
    }
    let nginx = if shown.contains(&LogCategory::Nginx) {
        Some(nginx_context.commit(Vec::new(), Vec::new(), t0)?)
    } else {
        None
    };
    Ok(NativeIngestResult {
        pm2,
        mongo,
        nginx,
        files: Vec::new(),
        unread: Vec::new(),
        total_bytes: 0,
        parse_wall_ms: t0.elapsed().as_millis() as u64,
    })
}

pub fn ingest_native_internal(
    paths: &[String],
    pm2_options: &Pm2ParseOptions,
    mongo_options: &MongoFilterOptions,
    nginx_options: &nginx_core::Filters,
    nginx_generation: u64,
    upload_mode: Option<&str>,
    app_handle: Option<&AppHandle>,
    state: &AppState,
) -> Result<NativeIngestResult, String> {
    let t0 = Instant::now();
    let nginx_context = nginx::Ingest::new(nginx_options, state, nginx_generation, upload_mode != Some("append"));
    let loaded = loaded_logs(state, upload_mode);
    if let Some(result) = ingest_single_file(
        paths,
        pm2_options,
        mongo_options,
        upload_mode,
        app_handle,
        state,
        t0,
        &nginx_context,
        &loaded,
    )? {
        return Ok(result);
    }

    let t_pipeline = Instant::now();
    let shard_options = Pm2ShardOptions::new(pm2_options);
    let (outcome, shown) = pipeline_paths(paths, &loaded, &shard_options, &nginx_context, app_handle)?;
    let pipeline_ms = t_pipeline.elapsed().as_millis();

    let errors = outcome.archive_errors.iter().map(|(_, error)| error.as_str()).collect::<Vec<_>>().join("\n");
    let mut unread = outcome.unread;
    unread.extend(outcome.archive_errors.iter().map(|(path, _)| file_name_of(path)));
    let mut files = Vec::with_capacity(outcome.logs.len());
    let mut shards = LogShards::default();
    let mut identities = LogIdentities::default();
    for mut log in outcome.logs {
        match log.file.category.as_str() {
            "pm2" => identities.pm2.push(log.content),
            "mongo" => identities.mongo.push(log.content),
            _ => identities.nginx.push(log.content),
        }
        files.push(log.file);
        shards.append(&mut log.shards);
    }
    let LogShards { pm2: mut pm2_shards, pm2_partials, mongo: mongo_shards, nginx: nginx_shards } = shards;
    if !nginx_shards.is_empty() && !errors.is_empty() {
        return Err(errors);
    }

    if pm2_shards.is_empty() && mongo_shards.is_empty() && nginx_shards.is_empty() {
        if !errors.is_empty() {
            return Err(errors);
        }
        if !shown.is_empty() {
            return report_loaded(state, &shown, pm2_options, mongo_options, &nginx_context, t0);
        }
        if !unread.is_empty() {
            return Err(unread_error(&unread));
        }
        return Err("No valid log files found in provided sources".into());
    }

    let t_final = Instant::now();
    let (pm2_outcome, mongo_outcome) = rayon::join(
        || -> Result<Option<(Vec<pm2_core::Pm2Engine>, Pm2ParseResult)>, String> {
            if pm2_shards.is_empty() {
                return Ok(None);
            }
            let json = finalize::finalize_pm2_with_partials(&mut pm2_shards, pm2_options, pm2_partials)?;
            let result = pm2_result(&pm2_shards, json, t0.elapsed().as_millis() as u64);
            Ok(Some((pm2_shards, result)))
        },
        || -> Result<Option<(Loaded<Option<mongo_core::MongoEngine>>, MongoParseResult)>, String> {
            if mongo_shards.is_empty() {
                return Ok(None);
            }
            let existing = take_loaded_mongo(state, upload_mode);
            let engine = add_to_mongo(existing.engine, mongo_shards);
            let json = filtered_mongo_json(&engine, mongo_options);
            let result = mongo_result(&engine, json, t0.elapsed().as_millis() as u64);
            let mut logs = identities.mongo;
            logs.extend(existing.logs);
            Ok(Some((Loaded { engine: Some(engine), logs }, result)))
        },
    );
    let final_ms = t_final.elapsed().as_millis();

    let files_total_bytes: u64 = files.iter().map(|f| f.size).sum();

    let mut res = finish_native_ingest(
        state,
        pm2_outcome?,
        identities.pm2,
        mongo_outcome?,
        files,
        files_total_bytes,
        pm2_options,
        upload_mode,
        t0,
        &nginx_context,
        nginx_shards,
        identities.nginx,
    )?;
    res.unread = unread;
    eprintln!("[timing] pipeline: {pipeline_ms}ms, finalize: {final_ms}ms, total: {}ms", t0.elapsed().as_millis());
    Ok(res)
}

/// The identities of the logs one import adds to each engine.
#[derive(Default)]
struct LogIdentities {
    pm2: Vec<Arc<LogContent>>,
    mongo: Vec<Arc<LogContent>>,
    nginx: Vec<Arc<LogContent>>,
}

/// The Mongo engine an import adds to, with its logs: the loaded one when appending.
fn take_loaded_mongo(
    state: &AppState,
    upload_mode: Option<&str>,
) -> Loaded<Option<mongo_core::MongoEngine>> {
    if upload_mode == Some("append") {
        std::mem::take(&mut *state.mongo.lock().unwrap())
    } else {
        Loaded::default()
    }
}

/// Store both halves of a multi-source ingest and assemble the result.
#[expect(
    clippy::too_many_arguments,
    reason = "the ingest entry point threads the app handle and engine state through"
)]
fn finish_native_ingest(
    state: &AppState,
    pm2_outcome: Option<(Vec<pm2_core::Pm2Engine>, Pm2ParseResult)>,
    pm2_logs: Vec<Arc<LogContent>>,
    mongo_outcome: Option<(Loaded<Option<mongo_core::MongoEngine>>, MongoParseResult)>,
    files: Vec<NativeFileInfo>,
    total_bytes: u64,
    pm2_options: &Pm2ParseOptions,
    upload_mode: Option<&str>,
    t0: Instant,
    nginx_context: &nginx::Ingest<'_>,
    nginx_shards: Vec<nginx_core::Engine>,
    nginx_logs: Vec<Arc<LogContent>>,
) -> Result<NativeIngestResult, String> {
    let nginx = nginx_context.finish(nginx_shards, nginx_logs, t0)?;
    let pm2 = match pm2_outcome {
        Some((shards, result)) => {
            Some(store_pm2_shards(state, shards, pm2_logs, result, pm2_options, upload_mode)?)
        }
        None => None,
    };
    let mongo = match mongo_outcome {
        Some((loaded, result)) => {
            *state.mongo.lock().unwrap() = loaded;
            Some(result)
        }
        None => None,
    };
    Ok(NativeIngestResult {
        pm2,
        mongo,
        nginx,
        files,
        unread: Vec::new(),
        total_bytes,
        parse_wall_ms: t0.elapsed().as_millis() as u64,
    })
}

/// The fast path for one file: `None` when the caller should fall back to the
/// general directory/archive expansion.
fn ingest_single_file(
    paths: &[String],
    pm2_options: &Pm2ParseOptions,
    mongo_options: &MongoFilterOptions,
    upload_mode: Option<&str>,
    app_handle: Option<&AppHandle>,
    state: &AppState,
    t0: Instant,
    nginx_context: &nginx::Ingest<'_>,
    loaded: &[LoadedContent],
) -> Result<Option<NativeIngestResult>, String> {
    if paths.len() != 1 {
        return Ok(None);
    }
    let path = &paths[0];
    let file_path = Path::new(path);
    if !file_path.is_file() {
        return Ok(None);
    }
    let file =
        File::open(file_path).map_err(|error| format!("Failed to open '{path}': {error}"))?;
    let mmap = unsafe { MmapOptions::new().map(&file) }
        .map_err(|error| format!("Failed to memory-map '{path}': {error}"))?;

    if mmap.len() >= 4 && &mmap[..4] == b"PK\x03\x04" {
        return ingest_single_zip(
            path,
            &mmap,
            pm2_options,
            mongo_options,
            upload_mode,
            app_handle,
            state,
            t0,
            nginx_context,
            loaded,
        );
    }
    if is_compressed_or_archive(path, &mmap) {
        return Ok(None);
    }
    let metadata = file.metadata().map_err(|error| format!("Failed to read '{path}': {error}"))?;
    let content = LogContent::file(FileStamp::new(file_path, &metadata));
    let claims = ContentClaims::new(loaded);
    if !claims.claim(&content) {
        let shown = claims.into_shown();
        return report_loaded(state, &shown, pm2_options, mongo_options, nginx_context, t0).map(Some);
    }
    ingest_raw_file(
        path,
        file_path,
        mmap,
        content,
        pm2_options,
        mongo_options,
        upload_mode,
        app_handle,
        state,
        t0,
        nginx_context,
    )
}

/// Whether the general expansion, rather than the raw-file fast path, owns this file.
fn is_compressed_or_archive(path: &str, mmap: &memmap2::Mmap) -> bool {
    let lower = path.to_ascii_lowercase();
    lower.ends_with(".zip")
        || lower.ends_with(".gz")
        || extended_archive::is_archive_name(&lower)
        || mmap.starts_with(b"PK\x03\x04")
        || mmap.starts_with(b"\x1f\x8b")
        || extended_archive::is_archive_content(mmap)
}

/// Classify one raw file and hand it to its pipeline.
#[expect(
    clippy::too_many_arguments,
    reason = "the single-file entry point threads the app handle and engine state through"
)]
fn ingest_raw_file(
    path: &str,
    file_path: &Path,
    mmap: memmap2::Mmap,
    content: Arc<LogContent>,
    pm2_options: &Pm2ParseOptions,
    mongo_options: &MongoFilterOptions,
    upload_mode: Option<&str>,
    app_handle: Option<&AppHandle>,
    state: &AppState,
    t0: Instant,
    nginx_context: &nginx::Ingest<'_>,
) -> Result<Option<NativeIngestResult>, String> {
    let file_name = file_path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or(path)
        .to_string();
    let category = classifier::classify_file_or_entry(&file_name, &mmap);
    let size = mmap.len() as u64;
    match category {
        LogCategory::Nginx => {
            let mut progress = SharedProgress::new(app_handle, size);
            progress.nginx = Some(nginx_context);
            let shards = nginx::parse_slice(&mmap, &progress, available_parallelism());
            drop_in_background(mmap);
            let nginx = nginx_context.finish(shards, vec![content], t0)?;
            Ok(Some(NativeIngestResult {
                pm2: None,
                mongo: None,
                nginx,
                files: vec![NativeFileInfo { name: file_name, path: path.to_string(), size, category: "nginx".into() }],
                unread: Vec::new(),
                total_bytes: size,
                parse_wall_ms: t0.elapsed().as_millis() as u64,
            }))
        }
        LogCategory::Mongo => ingest_single_mongo_file(
            path.to_string(),
            file_name,
            size,
            mmap,
            content,
            mongo_options,
            upload_mode,
            app_handle,
            state,
            t0,
        )
        .map(Some),
        LogCategory::Pm2 | LogCategory::Unknown => ingest_single_pm2_file(
            path.to_string(),
            file_name,
            size,
            mmap,
            content,
            pm2_options,
            upload_mode,
            app_handle,
            state,
            t0,
        )
        .map(Some),
        _ => Ok(None),
    }
}

/// Ingest one raw MongoDB log file.
#[expect(
    clippy::too_many_arguments,
    reason = "the single-file entry point threads the app handle and engine state through"
)]
fn ingest_single_mongo_file(
    path: String,
    file_name: String,
    size: u64,
    mmap: memmap2::Mmap,
    content: Arc<LogContent>,
    options: &MongoFilterOptions,
    upload_mode: Option<&str>,
    app_handle: Option<&AppHandle>,
    state: &AppState,
    t0: Instant,
) -> Result<NativeIngestResult, String> {
    let existing = take_loaded_mongo(state, upload_mode);
    let (engine, result) = parse_mongo_raw_mmaps(
        vec![(path.clone(), mmap)],
        options,
        app_handle,
        existing.engine,
    )?;
    let mut logs = existing.logs;
    logs.push(content);
    *state.mongo.lock().unwrap() = Loaded { engine: Some(engine), logs };
    Ok(single_file_result(
        "mongo".to_string(),
        file_name,
        path,
        size,
        Some(result),
        None,
        t0,
    ))
}

/// Ingest one raw PM2 (or unclassified) log file.
#[expect(
    clippy::too_many_arguments,
    reason = "the single-file entry point threads the app handle and engine state through"
)]
fn ingest_single_pm2_file(
    path: String,
    file_name: String,
    size: u64,
    mmap: memmap2::Mmap,
    content: Arc<LogContent>,
    options: &Pm2ParseOptions,
    upload_mode: Option<&str>,
    app_handle: Option<&AppHandle>,
    state: &AppState,
    t0: Instant,
) -> Result<NativeIngestResult, String> {
    let (shards, result) = parse_pm2_raw_mmaps(vec![(path.clone(), mmap)], options, app_handle)?;
    let result = store_pm2_shards(state, shards, vec![content], result, options, upload_mode)?;
    Ok(single_file_result(
        "pm2".to_string(),
        file_name,
        path,
        size,
        None,
        Some(result),
        t0,
    ))
}

/// The result of a single-file ingest.
fn single_file_result(
    category: String,
    file_name: String,
    path: String,
    size: u64,
    mongo: Option<MongoParseResult>,
    pm2: Option<Pm2ParseResult>,
    t0: Instant,
) -> NativeIngestResult {
    NativeIngestResult {
        pm2,
        mongo,
        nginx: None,
        files: vec![NativeFileInfo {
            name: file_name,
            path,
            size,
            category,
        }],
        unread: Vec::new(),
        total_bytes: size,
        parse_wall_ms: t0.elapsed().as_millis() as u64,
    }
}


/// Store parsed PM2 shards, merging into the existing set when appending.
fn store_pm2_shards(
    state: &AppState,
    shards: Vec<pm2_core::Pm2Engine>,
    logs: Vec<Arc<LogContent>>,
    result: Pm2ParseResult,
    options: &Pm2ParseOptions,
    upload_mode: Option<&str>,
) -> Result<Pm2ParseResult, String> {
    let mut loaded = state.pm2.lock().unwrap();
    if upload_mode != Some("append") {
        *loaded = Loaded { engine: shards, logs };
        return Ok(result);
    }
    loaded.engine.extend(shards);
    loaded.logs.extend(logs);
    let json = finalize::finalize_pm2(&mut loaded.engine, options)?;
    Ok(pm2_result(&loaded.engine, json, result.parse_wall_ms))
}

fn clear_engine(app: AppHandle) -> Result<(), String> {
    let state = app.state();
    *state.pm2.lock().unwrap() = Loaded::default();
    *state.mongo.lock().unwrap() = Loaded::default();
    Ok(())
}

/// Worker stacks must survive rayon's nested-wait execution: a worker that
/// waits on a job runs other jobs on the same stack, so deep pipelines
/// (`rayon::join` into `scope`/`par_iter` pipelines) can outgrow the 2MB
/// default. Reserve address space, not committed memory.
const RAYON_STACK_BYTES: usize = 16 * 1024 * 1024;

fn configure_rayon_pool() {
    let _ = rayon::ThreadPoolBuilder::new()
        .thread_name(|index| format!("log-analyzer-{index}"))
        .stack_size(RAYON_STACK_BYTES)
        .build_global();
}

fn parse_pm2_files(
    paths: Vec<String>,
    options: Pm2ParseOptions,
    app: AppHandle,
) -> Result<Pm2ParseResult, String> {
    let (shards, res) = parse_pm2_files_internal(&paths, &options, Some(&app))?;
    let state = app.state();
    *state.pm2.lock().unwrap() = Loaded { engine: shards, logs: Vec::new() };
    Ok(res)
}

fn reaggregate_pm2(
    options: Pm2ParseOptions,
    app: AppHandle,
) -> Result<Pm2ReaggResult, String> {
    let t0 = Instant::now();
    let state = app.state();
    let shards = &mut state.pm2.lock().unwrap().engine;
    if shards.is_empty() {
        return Err("PM2 engine is not initialized".into());
    }
    let json = finalize::finalize_pm2(shards, &options)?;
    Ok(Pm2ReaggResult {
        payload: publish_payload(json),
        reagg_wall_ms: t0.elapsed().as_millis() as u64,
    })
}

fn pm2_endpoint_timeline(
    options: Pm2ParseOptions,
    method: String,
    path: String,
    app: AppHandle,
) -> Result<finalize::EndpointTimeline, String> {
    let state = app.state();
    let shards = &mut state.pm2.lock().unwrap().engine;
    if shards.is_empty() {
        return Err("PM2 engine is not initialized".into());
    }
    finalize::endpoint_timeline(shards, &options, &method, &path)
}

fn pm2_endpoint_detail(
    options: Pm2ParseOptions,
    method: String,
    path: String,
    app: AppHandle,
) -> Result<Option<PayloadRef>, String> {
    let json = {
        let state = app.state();
        let shards = &mut state.pm2.lock().unwrap().engine;
        if shards.is_empty() {
            return Err("PM2 engine is not initialized".into());
        }
        finalize::endpoint_detail(shards, &options, &method, &path)?
    };
    Ok(publish_payload(json))
}

fn parse_mongo_files(
    paths: Vec<String>,
    options: MongoFilterOptions,
    app: AppHandle,
) -> Result<MongoParseResult, String> {
    let (engine, res) = parse_mongo_files_internal(&paths, &options, Some(&app))?;
    let state = app.state();
    *state.mongo.lock().unwrap() = Loaded { engine: Some(engine), logs: Vec::new() };
    Ok(res)
}

fn reaggregate_mongo(
    options: MongoFilterOptions,
    app: AppHandle,
) -> Result<MongoReaggResult, String> {
    let t0 = Instant::now();
    let state = app.state();
    let lock = state.mongo.lock().unwrap();
    let engine = lock.engine.as_ref().ok_or("MongoDB engine is not initialized")?;

    let json = filtered_mongo_json(engine, &options);
    Ok(MongoReaggResult {
        payload: publish_payload(json),
        reagg_wall_ms: t0.elapsed().as_millis() as u64,
    })
}

/// One shape, collection, client, user or index within the filters, as JSON.
fn mongo_detail(
    options: MongoFilterOptions,
    kind: String,
    key: String,
    app: AppHandle,
) -> Result<String, String> {
    let lock = app.state().mongo.lock().unwrap();
    let engine = lock.engine.as_ref().ok_or("MongoDB engine is not initialized")?;
    Ok(engine.detail(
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
    ))
}

/// A page of what one user did within the filters, as JSON.
fn mongo_user_log(
    options: MongoFilterOptions,
    query: MongoLogQuery,
    app: AppHandle,
) -> Result<String, String> {
    let lock = app.state().mongo.lock().unwrap();
    let engine = lock.engine.as_ref().ok_or("MongoDB engine is not initialized")?;
    Ok(engine.user_log(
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
    ))
}

/// The raw log line of a slow query or event, as JSON.
fn mongo_log_line(kind: String, index: u32, app: AppHandle) -> Result<String, String> {
    let lock = app.state().mongo.lock().unwrap();
    let engine = lock.engine.as_ref().ok_or("MongoDB engine is not initialized")?;
    Ok(engine.log_line(&kind, index))
}

fn ingest_native_files(
    paths: Vec<String>,
    pm2_options: Pm2ParseOptions,
    mongo_options: MongoFilterOptions,
    nginx_options: Option<nginx_core::Filters>,
    upload_mode: Option<String>,
    app: AppHandle,
) -> Result<NativeIngestResult, String> {
    let state = app.state();
    let generation = state.nginx_generation.fetch_add(1, Ordering::AcqRel).wrapping_add(1);
    ingest_native_internal(
        &paths,
        &pm2_options,
        &mongo_options,
        &nginx_options.unwrap_or_default(),
        generation,
        upload_mode.as_deref(),
        Some(&app),
        state,
    )
}

pub fn run() {
    configure_rayon_pool();
    ensure_payload_server();
    shell::run(AppState {
        pm2: Mutex::default(),
        mongo: Mutex::default(),
        nginx: Mutex::new(nginx::NginxState::default()),
        nginx_generation: AtomicU64::new(0),
        nginx_active: std::sync::atomic::AtomicBool::new(false),
    });
}
