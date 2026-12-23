use std::cmp::Ordering;

use json_core::{from_json, to_json};
use pm2_core::{LATENCY_BIN_EDGES_MS, LATENCY_BINS, NormalizeMode, normalize_into};
use simd_core::{HashMap, HashSet, hash_bytes};

use crate::time::{SLOT_MINUTES, SLOTS_PER_DAY, SLOTS_PER_HOUR, date_label, parse_date, slot_ms};
use crate::{Chunk, Engine, Intern, LARGE_BYTES, Normalized, Row, Timing};

#[derive(Clone)]
pub struct Filters {
    pub normalize_mode: String,
    pub status_family: String,
    /// Exact HTTP status; 0 matches every status.
    pub status_code: u16,
    pub min_ms: f64,
    pub methods: Vec<String>,
    pub query: String,
    pub date_filter: String,
    pub metric: String,
    /// Exact values a request must have; every entry has to match.
    pub focus: Vec<Focus>,
    pub sort_key: String,
    pub sort_dir: String,
    pub top_n: usize,
    /// What the client, referrer and user agent lists are ranked by.
    pub source_sort: String,
    /// How many single requests to list, the latest or the slowest.
    pub requests: usize,
    pub request_sort: String,
    /// Minutes per fine time bucket; 0 picks it from the time span.
    pub fine_minutes: u32,
}

from_json!(default Filters {
    normalize_mode, status_family, status_code, min_ms, methods, query, date_filter, metric,
    focus, sort_key, sort_dir, top_n, source_sort, requests, request_sort, fine_minutes,
});

#[derive(Clone)]
pub struct Focus {
    /// "endpoint" (`METHOD path`, as grouped), "client", "referrer", "site" (a
    /// referrer's host) or "agent".
    pub field: String,
    /// Any of these.
    pub values: Vec<String>,
}

from_json!(Focus { field, values });

impl Default for Filters {
    fn default() -> Self {
        Self {
            normalize_mode: "collapseIds".into(),
            status_family: "all".into(),
            status_code: 0,
            min_ms: 0.0,
            methods: Vec::new(),
            query: String::new(),
            date_filter: "all".into(),
            metric: "request".into(),
            focus: Vec::new(),
            sort_key: "count".into(),
            sort_dir: "desc".into(),
            top_n: 50,
            source_sort: "count".into(),
            requests: 0,
            request_sort: "time".into(),
            fine_minutes: 0,
        }
    }
}

impl Filters {
    fn by_status(&self) -> bool {
        self.status_code != 0 || self.status_family != "all"
    }

    fn by_date(&self) -> bool {
        self.date_filter != "all" && !self.date_filter.is_empty()
    }

    /// Whether time is kept in slots rather than hours; `dates` is how many days were logged.
    fn in_slots(&self, dates: usize) -> bool {
        dates <= SLOT_DAYS || self.by_date()
    }
}

/// Longer logs are charted by the hour or day, so their slots would only cost memory.
const SLOT_DAYS: usize = 3;
/// The most points the fine timeline may have.
const FINE_POINTS: i64 = 200;

#[derive(Clone, Default)]
pub struct Diagnostics {
    pub total_lines: u64,
    pub matched_lines: u64,
    pub unmatched_count: u64,
    pub invalid_timing_count: u64,
    pub unmatched_sample: Vec<String>,
}

to_json!(Diagnostics {
    total_lines,
    matched_lines,
    unmatched_count,
    invalid_timing_count,
    unmatched_sample,
});

#[derive(Default)]
pub struct Latency {
    pub count: u64,
    pub total_ms: f64,
    pub avg_ms: Option<f64>,
    pub min_ms: Option<f64>,
    pub max_ms: Option<f64>,
    pub p50_ms: Option<f64>,
    pub p90_ms: Option<f64>,
    pub p95_ms: Option<f64>,
    pub p99_ms: Option<f64>,
}

to_json!(Latency {
    count,
    total_ms,
    avg_ms,
    min_ms,
    max_ms,
    p50_ms,
    p90_ms,
    p95_ms,
    p99_ms
});

#[derive(Default)]
pub struct Summary {
    pub count: u64,
    pub error_count: u64,
    pub server_error_count: u64,
    pub body_bytes: u64,
    pub unique_clients: usize,
    pub request_time: Latency,
    pub upstream_time: Latency,
    /// Timed requests per latency bin (`pm2_core::LATENCY_BIN_EDGES_MS`); empty if untimed.
    pub request_bins: Vec<u64>,
    pub upstream_bins: Vec<u64>,
}

to_json!(Summary {
    count,
    error_count,
    server_error_count,
    body_bytes,
    unique_clients,
    request_time,
    upstream_time,
    request_bins,
    upstream_bins,
});

pub struct Endpoint {
    pub method: String,
    pub path: String,
    pub count: u64,
    pub error_count: u64,
    pub server_error_count: u64,
    pub body_bytes: u64,
    pub request_time: Latency,
    pub upstream_time: Latency,
}

to_json!(Endpoint {
    method,
    path,
    count,
    error_count,
    server_error_count,
    body_bytes,
    request_time,
    upstream_time,
});

/// One error status on one endpoint.
pub struct ErrorGroup {
    pub status: u16,
    pub method: String,
    pub path: String,
    pub count: u64,
    /// The endpoint's requests with any status, under the other filters.
    pub endpoint_count: u64,
    pub clients: usize,
    /// Epoch milliseconds of the first and the last one.
    pub first: i64,
    pub last: i64,
}

to_json!(ErrorGroup {
    status,
    method,
    path,
    count,
    endpoint_count,
    clients,
    first,
    last
});

/// Error groups listed for 4xx and for 5xx; a few common 4xx must not push out every 5xx.
const ERROR_GROUP_LIMIT: usize = 300;

pub struct TimeBucket {
    /// Epoch milliseconds of the start, reading the log-local time as UTC.
    pub t: i64,
    pub count: u64,
    pub error_count: u64,
    pub server_error_count: u64,
    pub body_bytes: u64,
    pub request_time: Latency,
    pub upstream_time: Latency,
}

to_json!(TimeBucket {
    t,
    count,
    error_count,
    server_error_count,
    body_bytes,
    request_time,
    upstream_time,
});

pub struct Breakdown {
    pub value: String,
    pub count: u64,
    pub error_count: u64,
    pub server_error_count: u64,
    pub body_bytes: u64,
}

to_json!(Breakdown {
    value,
    count,
    error_count,
    server_error_count,
    body_bytes
});

/// A referring site, which is the host of its pages' addresses.
pub struct Site {
    pub total: Breakdown,
    /// Distinct referrers on the site.
    pub pages: usize,
}

to_json!(snake_case Site { pages } flat { total });

const BREAKDOWN_LIMIT: usize = 100;

pub struct StatusCount {
    pub status: u16,
    pub count: u64,
}

to_json!(snake_case StatusCount { status, count });

/// A single request, as logged.
pub struct Request {
    /// Orders the list: the time or the duration.
    pub(crate) rank: u64,
    pub t: i64,
    pub method: String,
    pub path: String,
    pub status: u16,
    pub body_bytes: u64,
    pub request_ms: Option<f64>,
    pub upstream_ms: Option<f64>,
    pub client: String,
    pub referrer: String,
    pub agent: String,
}

to_json!(Request {
    t, method, path, status, body_bytes, request_ms, upstream_ms, client, referrer, agent,
} skipped { rank });

pub struct Report {
    pub summary: Summary,
    pub endpoints: Vec<Endpoint>,
    pub endpoint_count: usize,
    pub errors: Vec<ErrorGroup>,
    /// Distinct 4xx and 5xx error groups, listed or not.
    pub error_group_counts: [usize; 2],
    /// Minutes per `fine_stats` bucket; 0 when the log is too long for them.
    pub fine_minutes: u32,
    pub fine_stats: Vec<TimeBucket>,
    pub hourly_stats: Vec<TimeBucket>,
    pub daily_stats: Vec<TimeBucket>,
    pub clients: Vec<Breakdown>,
    pub referrers: Vec<Breakdown>,
    pub sites: Vec<Site>,
    pub user_agents: Vec<Breakdown>,
    pub client_count: usize,
    pub referrer_count: usize,
    pub site_count: usize,
    pub user_agent_count: usize,
    pub status_counts: Vec<StatusCount>,
    /// Requests per status family (index 2 is 2xx) whatever status is filtered on.
    pub family_counts: [u64; 6],
    pub requests: Vec<Request>,
    pub dates: Vec<String>,
    pub methods: Vec<String>,
    pub diagnostics: Diagnostics,
}

to_json!(Report {
    summary,
    endpoints,
    endpoint_count,
    errors,
    error_group_counts,
    fine_minutes,
    fine_stats,
    hourly_stats,
    daily_stats,
    clients,
    referrers,
    sites,
    user_agents,
    client_count,
    referrer_count,
    site_count,
    user_agent_count,
    status_counts,
    family_counts,
    requests,
    dates,
    methods,
    diagnostics,
});

/// Most endpoint groups have only one observed bucket; they allocate no hash map.
/// Busy histograms switch to a dense key range, which every row of the summary and
/// time buckets reaches without hashing.
#[derive(Default)]
pub(crate) enum Histogram {
    #[default]
    Empty,
    Single(i16, u64),
    Multiple(HashMap<i16, u64>),
    Dense(Box<Dense>),
}

/// The bucket compact timing keys use for an exact 0 ms.
const ZERO_KEY: i16 = i16::MIN + 1;
/// Distinct keys before a map becomes dense.
const DENSE_AFTER: usize = 32;
/// The dense range spans at most this many slots per populated key, so it never
/// outgrows the map it replaces by more than a constant factor.
const DENSE_SPREAD: usize = 8;
/// Extra slots added on the side a range grows, so neighbouring keys do not reallocate.
const DENSE_PAD: usize = 16;

pub(crate) struct Dense {
    low: i32,
    counts: Vec<u64>,
    populated: usize,
    /// Keys the range cannot cover within its budget (for example exact zeros).
    rest: HashMap<i16, u64>,
}

impl Dense {
    /// Covers every key but the exact-zero bucket, if that range is dense enough.
    fn from_map(map: &mut HashMap<i16, u64>) -> Option<Self> {
        let keys = map.keys().copied().filter(|&key| key != ZERO_KEY);
        let low = i32::from(keys.clone().min()?);
        let high = i32::from(keys.max()?);
        if (high - low + 1) as usize > DENSE_SPREAD * map.len() {
            return None;
        }
        let mut dense = Self {
            low,
            counts: vec![0; (high - low + 1) as usize],
            populated: 0,
            rest: HashMap::default(),
        };
        for (key, count) in map.drain() {
            dense.add(key, count);
        }
        Some(dense)
    }

    fn add(&mut self, key: i16, count: u64) {
        let wide = i32::from(key);
        let offset = wide - self.low;
        if offset >= 0 && (offset as usize) < self.counts.len() {
            let slot = &mut self.counts[offset as usize];
            self.populated += usize::from(*slot == 0);
            *slot += count;
            return;
        }
        let budget = DENSE_SPREAD * (self.populated + 1);
        let high = self.low + self.counts.len() as i32 - 1;
        let (mut low, mut new_high) = (self.low.min(wide), high.max(wide));
        if (new_high - low + 1) as usize > budget {
            *self.rest.entry(key).or_default() += count;
            return;
        }
        let pad = DENSE_PAD.min(budget - (new_high - low + 1) as usize) as i32;
        if wide < self.low {
            low = (low - pad).max(i32::from(i16::MIN));
        } else {
            new_high = (new_high + pad).min(i32::from(i16::MAX));
        }
        let mut counts = vec![0; (new_high - low + 1) as usize];
        let shift = (self.low - low) as usize;
        counts[shift..shift + self.counts.len()].copy_from_slice(&self.counts);
        counts[(wide - low) as usize] = count;
        self.counts = counts;
        self.low = low;
        self.populated += 1;
    }
}

impl Histogram {
    pub(crate) fn add(&mut self, key: i16, count: u64) {
        match self {
            Self::Empty => *self = Self::Single(key, count),
            Self::Single(old_key, old_count) if *old_key == key => *old_count += count,
            Self::Single(old_key, old_count) => {
                let mut map = HashMap::with_capacity_and_hasher(2, Default::default());
                map.insert(*old_key, *old_count);
                map.insert(key, count);
                *self = Self::Multiple(map);
            }
            Self::Multiple(map) => {
                *map.entry(key).or_default() += count;
                // Retry at each power of two while the keys are too sparse for a range.
                if map.len() >= DENSE_AFTER
                    && map.len().is_power_of_two()
                    && let Some(dense) = Dense::from_map(map)
                {
                    *self = Self::Dense(Box::new(dense));
                }
            }
            Self::Dense(dense) => dense.add(key, count),
        }
    }

    pub(crate) fn buckets(&self) -> Vec<(i16, u64)> {
        match self {
            Self::Empty => Vec::new(),
            Self::Single(key, count) => vec![(*key, *count)],
            Self::Multiple(map) => map.iter().map(|(&key, &count)| (key, count)).collect(),
            Self::Dense(dense) => (dense.low..)
                .zip(&dense.counts)
                .filter(|&(_, &count)| count > 0)
                .map(|(key, &count)| (key as i16, count))
                .chain(dense.rest.iter().map(|(&key, &count)| (key, count)))
                .collect(),
        }
    }

    fn merge(&mut self, other: &Self) {
        for (key, count) in other.buckets() {
            self.add(key, count);
        }
    }
}

#[derive(Default)]
pub(crate) struct TimingAcc {
    pub(crate) count: u64,
    pub(crate) sum: f64,
    pub(crate) min: f32,
    pub(crate) max: f32,
    pub(crate) hist: Histogram,
}

impl TimingAcc {
    fn add(&mut self, value: f32, key: i16) {
        if key == i16::MIN {
            return;
        }
        if self.count == 0 {
            self.min = value;
            self.max = value;
        } else {
            self.min = self.min.min(value);
            self.max = self.max.max(value);
        }
        self.count += 1;
        self.sum += f64::from(value);
        self.hist.add(key, 1);
    }

    fn merge(&mut self, other: Self) {
        if other.count == 0 {
            return;
        }
        if self.count == 0 {
            *self = other;
            return;
        }
        self.add_timing(&other);
    }

    fn add_timing(&mut self, other: &Self) {
        if other.count == 0 {
            return;
        }
        if self.count == 0 {
            self.min = other.min;
            self.max = other.max;
        }
        self.count += other.count;
        self.sum += other.sum;
        self.min = self.min.min(other.min);
        self.max = self.max.max(other.max);
        self.hist.merge(&other.hist);
    }

    fn quantiles(&self) -> [f64; 4] {
        let mut buckets = self.hist.buckets();
        buckets.sort_unstable_by_key(|entry| entry.0);
        // Nearest-rank quantiles include valid zeros in the sample count. A pair
        // [0, 845] therefore reports p95/p99 near 845, rather than flooring to zero.
        let targets = [0.5, 0.9, 0.95, 0.99].map(|q| (q * self.count as f64).ceil() - 1.0);
        let mut quantiles = [f64::from(self.max); 4];
        let mut rank = 0u64;
        let mut next = 0;
        for (key, count) in buckets {
            let value = if key == i16::MIN + 1 {
                0.0
            } else {
                bucket_value(key).clamp(f64::from(self.min), f64::from(self.max))
            };
            rank += count;
            while next < targets.len() && rank as f64 > targets[next] {
                quantiles[next] = value;
                next += 1;
            }
        }
        quantiles
    }

    /// Counts per latency histogram bin; empty when nothing was timed.
    fn bins(&self) -> Vec<u64> {
        if self.count == 0 {
            return Vec::new();
        }
        let mut bins = vec![0; LATENCY_BINS];
        for (key, count) in self.hist.buckets() {
            let value = if key == ZERO_KEY {
                0.0
            } else {
                bucket_value(key)
            };
            bins[LATENCY_BIN_EDGES_MS.partition_point(|&edge| edge <= value)] += count;
        }
        bins
    }

    fn sort_value(&self, key: &str) -> Option<f64> {
        if self.count == 0 {
            return None;
        }
        match key {
            "avgMs" => Some(round(self.sum / self.count as f64)),
            "totalMs" => Some(round(self.sum)),
            "p95Ms" => Some(round(self.quantiles()[2])),
            "p99Ms" => Some(round(self.quantiles()[3])),
            _ => None,
        }
    }

    fn finish(&self) -> Latency {
        if self.count == 0 {
            return Latency::default();
        }
        let quantiles = self.quantiles();
        Latency {
            count: self.count,
            total_ms: round(self.sum),
            avg_ms: Some(round(self.sum / self.count as f64)),
            min_ms: Some(round(f64::from(self.min))),
            max_ms: Some(round(f64::from(self.max))),
            p50_ms: Some(round(quantiles[0])),
            p90_ms: Some(round(quantiles[1])),
            p95_ms: Some(round(quantiles[2])),
            p99_ms: Some(round(quantiles[3])),
        }
    }
}

fn round(value: f64) -> f64 {
    (value * 100.0).round() / 100.0
}

fn bucket_value(key: i16) -> f64 {
    static VALUES: std::sync::OnceLock<[f64; 512]> = std::sync::OnceLock::new();
    if (0..512).contains(&key) {
        VALUES.get_or_init(|| std::array::from_fn(|k| (1.01f64 / 0.99).powf(k as f64 - 0.5)))
            [key as usize]
    } else {
        (1.01f64 / 0.99).powf(f64::from(key) - 0.5)
    }
}

#[derive(Default)]
pub(crate) struct Counts {
    pub(crate) count: u64,
    pub(crate) errors: u64,
    pub(crate) server_errors: u64,
    pub(crate) bytes: u64,
}

impl Counts {
    fn add(&mut self, status: u16, bytes: u64) {
        self.count += 1;
        self.errors += u64::from(status >= 400);
        self.server_errors += u64::from(status >= 500);
        self.bytes += bytes;
    }
    fn merge(&mut self, other: Self) {
        self.add_counts(&other);
    }
    fn add_counts(&mut self, other: &Self) {
        self.count += other.count;
        self.errors += other.errors;
        self.server_errors += other.server_errors;
        self.bytes += other.bytes;
    }
    /// The number a list is ranked by.
    fn rank(&self, key: &str) -> u64 {
        match key {
            "clientErrors" => self.errors - self.server_errors,
            "serverErrors" => self.server_errors,
            "bytes" => self.bytes,
            _ => self.count,
        }
    }
}

#[derive(Default)]
pub(crate) struct Metrics {
    pub(crate) counts: Counts,
    pub(crate) request: TimingAcc,
    pub(crate) upstream: TimingAcc,
}

impl Metrics {
    fn add(&mut self, status: u16, bytes: u64, timing: Option<&Timing>) {
        self.counts.add(status, bytes);
        if let Some(timing) = timing {
            self.request.add(timing.request_ms, timing.request_key);
            self.upstream.add(timing.upstream_ms, timing.upstream_key);
        }
    }
    fn merge(&mut self, other: Self) {
        self.counts.merge(other.counts);
        self.request.merge(other.request);
        self.upstream.merge(other.upstream);
    }
    fn add_metrics(&mut self, other: &Self) {
        self.counts.add_counts(&other.counts);
        self.request.add_timing(&other.request);
        self.upstream.add_timing(&other.upstream);
    }
}

/// One error status on one endpoint; `first` and `last` are `moment`s.
#[derive(Default)]
pub(crate) struct ErrorAcc {
    pub(crate) count: u64,
    pub(crate) first: u64,
    pub(crate) last: u64,
    /// A hash per distinct client, which shards can compare without sharing ids.
    pub(crate) clients: Vec<u64>,
}

impl ErrorAcc {
    fn merge(&mut self, other: Self) {
        if self.count == 0 {
            *self = other;
            return;
        }
        self.count += other.count;
        self.first = self.first.min(other.first);
        self.last = self.last.max(other.last);
        self.clients.extend(other.clients);
    }
}

/// Values by name, with every name in one arena instead of a string each.
#[derive(Default)]
pub(crate) struct Table<V> {
    names: Intern,
    values: Vec<V>,
}

impl<V: Default> Table<V> {
    /// The id of `name`, which must be text.
    pub(crate) fn id(&mut self, name: &[u8]) -> u32 {
        let (id, new) = self.names.intern(name);
        if new {
            self.values.push(V::default());
        }
        id
    }

    pub(crate) fn value(&mut self, name: &[u8]) -> &mut V {
        let id = self.id(name);
        &mut self.values[id as usize]
    }

    fn name(&self, id: u32) -> &str {
        std::str::from_utf8(self.names.get(id)).expect("names are text")
    }

    pub(crate) fn len(&self) -> usize {
        self.values.len()
    }

    pub(crate) fn iter(&self) -> impl Iterator<Item = (&str, &V)> {
        (0..)
            .zip(&self.values)
            .map(|(id, value)| (self.name(id), value))
    }

    /// Adds every value of `other`; returns the ids its names have here.
    fn merge(&mut self, other: Self, add: fn(&mut V, V)) -> Vec<u32> {
        (0..)
            .zip(other.values)
            .map(|(id, value)| {
                let id = self.id(other.names.get(id));
                add(&mut self.values[id as usize], value);
                id
            })
            .collect()
    }
}

#[derive(Default)]
pub struct Partial {
    pub(crate) summary: Metrics,
    /// By `METHOD path`.
    pub(crate) endpoints: Table<Metrics>,
    /// Keyed by slot, or by the hour's first slot (see `Filters::in_slots`).
    pub(crate) times: HashMap<u32, Metrics>,
    pub(crate) clients: Table<Counts>,
    pub(crate) referrers: Table<Counts>,
    pub(crate) agents: Table<Counts>,
    pub(crate) statuses: HashMap<u16, u64>,
    pub(crate) families: [u64; 6],
    /// By status and id in `endpoints`.
    pub(crate) errors: HashMap<(u16, u32), ErrorAcc>,
    /// Requests of any status per endpoint hash, only while a status filter is set.
    pub(crate) any_status: HashMap<u64, u64>,
    pub(crate) requests: Vec<Request>,
    /// Date keys.
    pub(crate) dates: HashSet<u32>,
    pub(crate) methods: HashSet<String>,
    pub(crate) diagnostics: Diagnostics,
}

/// Splits a canonical `METHOD path` endpoint key at the space after the method.
fn split_endpoint(endpoint: &str) -> (&str, &str) {
    endpoint.split_once(' ').unwrap_or((endpoint, ""))
}

/// Dense per-id values become the shard's table by name. Distinct raw values can share one
/// canonical text, so entries merge rather than overwrite.
fn counts_table(intern: &Intern, counts: Vec<Counts>) -> Table<Counts> {
    let mut table: Table<Counts> = Table::default();
    for (id, counts) in (0..).zip(counts) {
        if counts.count > 0 {
            table.value(intern.text(id).as_bytes()).merge(counts);
        }
    }
    table
}

fn dense<T: Default>(len: usize) -> Vec<T> {
    let mut values = Vec::with_capacity(len);
    values.resize_with(len, T::default);
    values
}

const SLOT_SECONDS: u64 = SLOT_MINUTES as u64 * 60;

/// A second on the slot keys' scale, so moments order by time.
fn moment(slot: u32, second: u16) -> u64 {
    u64::from(slot) * SLOT_SECONDS + u64::from(second)
}

fn moment_ms(moment: u64) -> i64 {
    slot_ms((moment / SLOT_SECONDS) as u32) + (moment % SLOT_SECONDS) as i64 * 1000
}

/// The endpoint matches the text query.
const TEXT_OK: u8 = 1;
/// The endpoint matches the method filter and the focus.
const EXACT_OK: u8 = 2;

/// Row selection resolved once per aggregate into per-id tables.
struct RowFilter<'a> {
    group_ids: Option<&'a [u32]>,
    group_flags: Option<Vec<u8>>,
    /// (text query matches, exact client queries and focus match) per visitor.
    visitor_allowed: Option<Vec<(bool, bool)>>,
    time_allowed: Option<Vec<bool>>,
    by_status: bool,
    family: u16,
    status_code: u16,
    min_ms: f64,
    upstream: bool,
    /// Index into `Totals::times` per time id.
    time_groups: Vec<u32>,
}

impl Timing {
    fn value(&self, upstream: bool) -> f32 {
        if upstream {
            self.upstream_ms
        } else {
            self.request_ms
        }
    }
}

/// A row kept for the request list.
struct Pick {
    rank: u64,
    at: u64,
    row: Row,
    bytes: u64,
    timing: Option<Timing>,
}

/// The highest ranked rows so far.
struct Picks {
    limit: usize,
    slowest: bool,
    floor: u64,
    rows: Vec<Pick>,
}

impl Picks {
    fn add(&mut self, at: u64, row: Row, bytes: u64, timing: Option<&Timing>, upstream: bool) {
        let rank = if self.slowest {
            match timing.map(|timing| timing.value(upstream)) {
                // Positive floats order by their bits.
                Some(millis) if millis.is_finite() => u64::from(millis.to_bits()),
                _ => return,
            }
        } else {
            at
        };
        if rank < self.floor {
            return;
        }
        self.rows.push(Pick {
            rank,
            at,
            row,
            bytes,
            timing: timing.copied(),
        });
        if self.rows.len() >= self.limit * 4 + 64 {
            self.trim();
        }
    }

    fn trim(&mut self) {
        if self.rows.len() > self.limit {
            let (_, last, _) = self
                .rows
                .select_nth_unstable_by(self.limit - 1, |a, b| b.rank.cmp(&a.rank));
            self.floor = last.rank;
            self.rows.truncate(self.limit);
        }
    }
}

#[derive(Default)]
struct ErrorTotals {
    /// Index into `groups` per (status, endpoint group).
    ids: HashMap<u64, u32>,
    groups: Vec<(u16, u32, ErrorAcc)>,
    /// (error group, client) pairs counted already.
    seen: HashSet<u64>,
}

impl ErrorTotals {
    fn add(&mut self, status: u16, group: u32, client: u32, at: u64) {
        let next = self.groups.len() as u32;
        let id = *self
            .ids
            .entry((u64::from(status) << 32) | u64::from(group))
            .or_insert(next);
        if id == next {
            let acc = ErrorAcc {
                first: at,
                ..ErrorAcc::default()
            };
            self.groups.push((status, group, acc));
        }
        let acc = &mut self.groups[id as usize].2;
        acc.count += 1;
        acc.first = acc.first.min(at);
        acc.last = acc.last.max(at);
        self.seen.insert((u64::from(id) << 32) | u64::from(client));
    }
}

/// Dense accumulators indexed by engine ids.
struct Totals {
    summary: Metrics,
    endpoints: Vec<Metrics>,
    any_status: Vec<u64>,
    times: Vec<Metrics>,
    visitors: Vec<Counts>,
    // Parsed statuses are always 100..=599.
    statuses: [u64; 600],
    families: [u64; 6],
    errors: ErrorTotals,
    picks: Picks,
}

impl Totals {
    /// One call per chunk lets the Wasm runtime switch to optimized code between
    /// chunks; a single call over every row stays in the baseline tier throughout.
    #[inline(never)]
    fn add_chunk(&mut self, engine: &Engine, chunk: &Chunk, first_row: usize, filter: &RowFilter) {
        let mut timings = chunk.timings.iter();
        let mut runs = chunk.runs.iter().peekable();
        let (mut slot, mut time_group, mut time_allowed) = (0, 0, true);
        for (offset, row) in chunk.rows.iter().enumerate() {
            if let Some(&(_, time)) = runs.next_if(|run| run.0 as usize == offset) {
                slot = engine.times[time as usize];
                time_group = filter.time_groups[time as usize] as usize;
                time_allowed = filter
                    .time_allowed
                    .as_ref()
                    .is_none_or(|allowed| allowed[time as usize]);
            }
            // Advance the sparse timing cursor before any filter skips the row.
            let timing = if row.timed() { timings.next() } else { None };
            let group = filter
                .group_ids
                .map_or(row.endpoint, |ids| ids[row.endpoint as usize]);
            let flags = filter
                .group_flags
                .as_ref()
                .map_or(TEXT_OK | EXACT_OK, |flags| flags[group as usize]);
            let (client_matches, exact_visitor) = filter
                .visitor_allowed
                .as_ref()
                .map_or((true, true), |allowed| allowed[row.visitor as usize]);
            if (flags & TEXT_OK == 0 && !client_matches)
                || !exact_visitor
                || flags & EXACT_OK == 0
                || !time_allowed
            {
                continue;
            }
            if filter.min_ms > 0.0 {
                let millis = timing.map_or(f32::NAN, |timing| timing.value(filter.upstream));
                if !millis.is_finite() || f64::from(millis) < filter.min_ms {
                    continue;
                }
            }
            let status = row.status;
            self.families[status as usize / 100] += 1;
            if filter.by_status {
                self.any_status[group as usize] += 1;
                let family = filter.family;
                if (family != 0 && status / 100 != family)
                    || (filter.status_code != 0 && status != filter.status_code)
                {
                    continue;
                }
            }
            let bytes = if row.bytes == LARGE_BYTES {
                engine.large_bytes[&(first_row + offset)]
            } else {
                u64::from(row.bytes)
            };
            self.summary.add(status, bytes, timing);
            self.endpoints[group as usize].add(status, bytes, timing);
            self.times[time_group].add(status, bytes, timing);
            self.visitors[row.visitor as usize].add(status, bytes);
            self.statuses[status as usize] += 1;
            if status >= 400 || self.picks.limit > 0 {
                let at = moment(slot, row.second());
                if status >= 400 {
                    let client = engine.visitor_fields[row.visitor as usize][0];
                    self.errors.add(status, group, client, at);
                }
                if self.picks.limit > 0 {
                    self.picks.add(at, *row, bytes, timing, filter.upstream);
                }
            }
        }
    }
}

/// Whether each id's text is one of `values`.
fn one_of(intern: &Intern, values: &[String], part: fn(&str) -> &str) -> Vec<bool> {
    (0..intern.len() as u32)
        .map(|id| {
            let text = intern.text(id);
            values.iter().any(|value| value == part(&text))
        })
        .collect()
}

fn whole(text: &str) -> &str {
    text
}

/// A referrer's host, or all of it when it is not an address.
fn site(referrer: &str) -> &str {
    let Some((_, rest)) = referrer.split_once("://") else {
        return referrer;
    };
    let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    if end == 0 { referrer } else { &rest[..end] }
}

/// A query's free text and its exact clients: `ip:` terms, and addresses beside other words.
fn split_query(query: &str) -> (String, Vec<&str>) {
    let parts: Vec<&str> = query.split_whitespace().collect();
    let mut clients = Vec::new();
    let mut text = Vec::new();
    for &part in &parts {
        if let Some(ip) = part.strip_prefix("ip:") {
            clients.push(ip);
        } else if parts.len() > 1 && part.parse::<std::net::IpAddr>().is_ok() {
            clients.push(part);
        } else {
            text.push(part);
        }
    }
    (text.join(" "), clients)
}

impl Engine {
    /// Groups every endpoint not yet seen by `mode`'s cache.
    pub(crate) fn normalize_pending(&mut self, mode: NormalizeMode) {
        let cache = self.normalized[mode as usize - 1].get_or_insert_with(Normalized::default);
        for id in cache.ids.len()..self.endpoints.len() {
            let endpoint = self.endpoints.text(id as u32);
            let (method, path) = split_endpoint(&endpoint);
            cache.key.clear();
            cache.key.extend_from_slice(method.as_bytes());
            cache.key.push(b' ');
            cache
                .key
                .extend_from_slice(normalize_into(path.as_bytes(), mode, &mut cache.scratch));
            cache.ids.push(cache.groups.intern(&cache.key).0);
        }
    }

    /// Flags per endpoint group, built only when a filter can reject one.
    fn group_flags(&self, filters: &Filters, groups: &Intern, text: &str) -> Option<Vec<u8>> {
        let focus: Vec<Vec<bool>> = filters
            .focus
            .iter()
            .filter(|focus| focus.field == "endpoint")
            .map(|focus| one_of(groups, &focus.values, whole))
            .collect();
        if text.is_empty() && filters.methods.is_empty() && focus.is_empty() {
            return None;
        }
        let flags = (0..groups.len() as u32).map(|id| {
            let endpoint = groups.text(id);
            let (method, path) = split_endpoint(&endpoint);
            let text_ok = text.is_empty() || path.to_lowercase().contains(text);
            let exact_ok = (filters.methods.is_empty()
                || filters.methods.iter().any(|allowed| allowed == method))
                && focus.iter().all(|allowed| allowed[id as usize]);
            (u8::from(text_ok) * TEXT_OK) | (u8::from(exact_ok) * EXACT_OK)
        });
        Some(flags.collect())
    }

    /// See `RowFilter::visitor_allowed`; built only when a filter can reject a visitor.
    fn visitors_allowed(
        &self,
        filters: &Filters,
        text: &str,
        client_queries: &[&str],
    ) -> Option<Vec<(bool, bool)>> {
        // Each focus as a table of its field's values, with the field's place in a visitor.
        let focus: Vec<(usize, Vec<bool>)> = filters
            .focus
            .iter()
            .filter_map(|focus| {
                let (at, intern, part): (_, _, fn(&str) -> &str) = match focus.field.as_str() {
                    "client" => (0, &self.clients, whole),
                    "referrer" => (1, &self.referrers, whole),
                    "site" => (1, &self.referrers, site),
                    "agent" => (2, &self.agents, whole),
                    _ => return None,
                };
                Some((at, one_of(intern, &focus.values, part)))
            })
            .collect();
        if text.is_empty() && client_queries.is_empty() && focus.is_empty() {
            return None;
        }
        let clients: Vec<(bool, bool)> = (0..self.clients.len() as u32)
            .map(|id| {
                let client = self.clients.text(id).to_lowercase();
                (
                    text.is_empty() || client.contains(text),
                    client_queries.iter().all(|query| client == *query),
                )
            })
            .collect();
        let visitors = self.visitor_fields.iter().map(|fields| {
            let (text_ok, exact_ok) = clients[fields[0] as usize];
            let focused = focus
                .iter()
                .all(|(at, allowed)| allowed[fields[*at] as usize]);
            (text_ok, exact_ok && focused)
        });
        Some(visitors.collect())
    }

    pub fn aggregate(&mut self, filters: &Filters) -> Partial {
        let mode = match filters.normalize_mode.as_str() {
            "stripQuery" => NormalizeMode::StripQuery,
            "collapseIds" => NormalizeMode::CollapseIds,
            _ => NormalizeMode::Exact,
        };
        if mode != NormalizeMode::Exact {
            self.normalize_pending(mode);
        }
        let (groups, group_ids) = match (mode, &self.normalized) {
            (NormalizeMode::StripQuery, [Some(cache), _])
            | (NormalizeMode::CollapseIds, [_, Some(cache)]) => {
                (&cache.groups, Some(cache.ids.as_slice()))
            }
            _ => (&self.endpoints, None),
        };
        let query = filters.query.to_lowercase();
        let (text, client_queries) = split_query(&query);
        let time_allowed = filters.by_date().then(|| {
            let date = parse_date(&filters.date_filter);
            self.times
                .iter()
                .map(|slot| Some(slot / SLOTS_PER_DAY) == date)
                .collect()
        });
        let family = match filters.status_family.as_str() {
            "2xx" => 2,
            "3xx" => 3,
            "4xx" => 4,
            "5xx" => 5,
            _ => 0,
        };
        let dates: HashSet<u32> = self.times.iter().map(|slot| slot / SLOTS_PER_DAY).collect();
        let width = if filters.in_slots(dates.len()) {
            1
        } else {
            SLOTS_PER_HOUR
        };
        let mut time_keys: Vec<u32> = Vec::new();
        let mut time_ids: HashMap<u32, u32> = HashMap::default();
        let time_groups = self
            .times
            .iter()
            .map(|slot| {
                let key = slot / width * width;
                *time_ids.entry(key).or_insert_with(|| {
                    time_keys.push(key);
                    time_keys.len() as u32 - 1
                })
            })
            .collect();
        let filter = RowFilter {
            group_ids,
            group_flags: self.group_flags(filters, groups, &text),
            visitor_allowed: self.visitors_allowed(filters, &text, &client_queries),
            time_allowed,
            by_status: filters.by_status(),
            family,
            status_code: filters.status_code,
            min_ms: filters.min_ms,
            upstream: filters.metric == "upstream",
            time_groups,
        };
        let mut totals = Totals {
            summary: Metrics::default(),
            endpoints: dense(groups.len()),
            any_status: dense(if filter.by_status { groups.len() } else { 0 }),
            times: dense(time_keys.len()),
            visitors: dense(self.visitor_fields.len()),
            statuses: [0; 600],
            families: [0; 6],
            errors: ErrorTotals::default(),
            picks: Picks {
                limit: filters.requests,
                slowest: filters.request_sort == "duration",
                floor: 0,
                rows: Vec::new(),
            },
        };
        let mut first_row = 0;
        for chunk in &self.chunks {
            totals.add_chunk(self, chunk, first_row, &filter);
            first_row += chunk.rows.len();
        }
        let mut clients: Vec<Counts> = dense(self.clients.len());
        let mut referrers: Vec<Counts> = dense(self.referrers.len());
        let mut agents: Vec<Counts> = dense(self.agents.len());
        for (counts, &[client, referrer, agent]) in totals.visitors.iter().zip(&self.visitor_fields)
        {
            if counts.count > 0 {
                clients[client as usize].add_counts(counts);
                referrers[referrer as usize].add_counts(counts);
                agents[agent as usize].add_counts(counts);
            }
        }
        let mut endpoints: Table<Metrics> = Table::default();
        for (id, metrics) in (0..).zip(totals.endpoints) {
            if metrics.counts.count > 0 {
                endpoints.value(groups.text(id).as_bytes()).merge(metrics);
            }
        }
        let errors = self.error_map(totals.errors, groups, &mut endpoints);
        let mut any_status = HashMap::default();
        for (id, count) in totals.any_status.into_iter().enumerate() {
            if count > 0 {
                let endpoint = hash_bytes(groups.text(id as u32).as_bytes());
                *any_status.entry(endpoint).or_default() += count;
            }
        }
        totals.picks.trim();
        Partial {
            summary: totals.summary,
            endpoints,
            times: time_keys
                .into_iter()
                .zip(totals.times)
                .filter(|(_, metrics)| metrics.counts.count > 0)
                .collect(),
            clients: counts_table(&self.clients, clients),
            referrers: counts_table(&self.referrers, referrers),
            agents: counts_table(&self.agents, agents),
            statuses: (0u16..)
                .zip(totals.statuses)
                .filter(|&(_, count)| count > 0)
                .collect(),
            families: totals.families,
            errors,
            any_status,
            requests: totals
                .picks
                .rows
                .into_iter()
                .map(|pick| self.request(pick))
                .collect(),
            dates,
            methods: (0..self.methods.len() as u32)
                .map(|id| self.methods.text(id).into_owned())
                .collect(),
            diagnostics: self.diagnostics.clone(),
        }
    }

    fn error_map(
        &self,
        errors: ErrorTotals,
        groups: &Intern,
        endpoints: &mut Table<Metrics>,
    ) -> HashMap<(u16, u32), ErrorAcc> {
        let mut accs = errors.groups;
        for pair in errors.seen {
            let client = self.clients.text(pair as u32);
            accs[(pair >> 32) as usize]
                .2
                .clients
                .push(hash_bytes(client.as_bytes()));
        }
        let mut map: HashMap<_, ErrorAcc> = HashMap::default();
        for (status, group, acc) in accs {
            let endpoint = endpoints.id(groups.text(group).as_bytes());
            map.entry((status, endpoint)).or_default().merge(acc);
        }
        map
    }

    fn request(&self, pick: Pick) -> Request {
        let row = pick.row;
        let endpoint = self.endpoints.text(row.endpoint);
        let (method, path) = split_endpoint(&endpoint);
        let [client, referrer, agent] = self.visitor_fields[row.visitor as usize];
        let millis = |upstream| {
            pick.timing
                .map(|timing| f64::from(timing.value(upstream)))
                .filter(|millis| millis.is_finite())
                .map(round)
        };
        Request {
            rank: pick.rank,
            t: moment_ms(pick.at),
            method: method.to_owned(),
            path: path.to_owned(),
            status: row.status,
            body_bytes: pick.bytes,
            request_ms: millis(false),
            upstream_ms: millis(true),
            client: self.clients.text(client).into_owned(),
            referrer: self.referrers.text(referrer).into_owned(),
            agent: self.agents.text(agent).into_owned(),
        }
    }
}

impl Partial {
    pub(crate) fn merge(&mut self, other: Self) {
        self.summary.merge(other.summary);
        let endpoints = self.endpoints.merge(other.endpoints, Metrics::merge);
        for (key, value) in other.times {
            self.times.entry(key).or_default().merge(value);
        }
        self.clients.merge(other.clients, Counts::merge);
        self.referrers.merge(other.referrers, Counts::merge);
        self.agents.merge(other.agents, Counts::merge);
        for (status, count) in other.statuses {
            *self.statuses.entry(status).or_default() += count;
        }
        for (total, count) in self.families.iter_mut().zip(other.families) {
            *total += count;
        }
        for ((status, endpoint), value) in other.errors {
            let key = (status, endpoints[endpoint as usize]);
            self.errors.entry(key).or_default().merge(value);
        }
        for (key, count) in other.any_status {
            *self.any_status.entry(key).or_default() += count;
        }
        self.requests.extend(other.requests);
        self.dates.extend(other.dates);
        self.methods.extend(other.methods);
        self.diagnostics.total_lines += other.diagnostics.total_lines;
        self.diagnostics.matched_lines += other.diagnostics.matched_lines;
        self.diagnostics.unmatched_count += other.diagnostics.unmatched_count;
        self.diagnostics.invalid_timing_count += other.diagnostics.invalid_timing_count;
        let available = 40usize.saturating_sub(self.diagnostics.unmatched_sample.len());
        self.diagnostics.unmatched_sample.extend(
            other
                .diagnostics
                .unmatched_sample
                .into_iter()
                .take(available),
        );
    }

    pub(crate) fn finish(self, filters: &Filters) -> Report {
        let endpoint_count = self.endpoints.len();
        let client_count = self.clients.len();
        let referrer_count = self.referrers.len();
        let user_agent_count = self.agents.len();
        let (errors, error_group_counts) =
            error_groups(self.errors, &self.endpoints, &self.any_status, filters);
        let summary = Summary {
            count: self.summary.counts.count,
            error_count: self.summary.counts.errors,
            server_error_count: self.summary.counts.server_errors,
            body_bytes: self.summary.counts.bytes,
            unique_clients: client_count,
            request_bins: self.summary.request.bins(),
            upstream_bins: self.summary.upstream.bins(),
            request_time: self.summary.request.finish(),
            upstream_time: self.summary.upstream.finish(),
        };
        let mut status_counts: Vec<_> = self
            .statuses
            .into_iter()
            .map(|(status, count)| StatusCount { status, count })
            .collect();
        status_counts.sort_unstable_by_key(|entry| entry.status);
        let mut requests = self.requests;
        requests.sort_unstable_by(|a, b| {
            b.rank
                .cmp(&a.rank)
                .then_with(|| b.t.cmp(&a.t))
                .then_with(|| a.client.cmp(&b.client))
                .then_with(|| a.path.cmp(&b.path))
        });
        requests.truncate(filters.requests);
        let (fine_slots, fine, hourly) = if filters.in_slots(self.dates.len()) {
            let step = match filters.fine_minutes / SLOT_MINUTES {
                0 => fine_step(&self.times).unwrap_or(0),
                step => step,
            };
            let fine = if step > 0 {
                coarser(&self.times, step)
            } else {
                HashMap::default()
            };
            (step, fine, coarser(&self.times, SLOTS_PER_HOUR))
        } else {
            // A shard with only a few of the days still kept them in slots.
            (0, HashMap::default(), coarser(&self.times, SLOTS_PER_HOUR))
        };
        let daily = coarser(&hourly, SLOTS_PER_DAY);
        let (sites, site_count) = sites(&self.referrers, &filters.source_sort);
        let mut dates: Vec<_> = self.dates.into_iter().collect();
        dates.sort_unstable();
        let mut methods: Vec<_> = self.methods.into_iter().collect();
        methods.sort_unstable();
        Report {
            summary,
            endpoints: top_endpoints(&self.endpoints, filters),
            endpoint_count,
            errors,
            error_group_counts,
            fine_minutes: fine_slots * SLOT_MINUTES,
            fine_stats: time_buckets(fine),
            hourly_stats: time_buckets(hourly),
            daily_stats: time_buckets(daily),
            clients: breakdown(self.clients.iter(), &filters.source_sort),
            referrers: breakdown(self.referrers.iter(), &filters.source_sort),
            sites,
            user_agents: breakdown(self.agents.iter(), &filters.source_sort),
            client_count,
            referrer_count,
            site_count,
            user_agent_count,
            status_counts,
            family_counts: self.families,
            requests,
            dates: dates.into_iter().map(date_label).collect(),
            methods,
            diagnostics: self.diagnostics,
        }
    }
}

fn top_endpoints(endpoints: &Table<Metrics>, filters: &Filters) -> Vec<Endpoint> {
    struct Row<'a> {
        method: &'a str,
        path: &'a str,
        metrics: &'a Metrics,
        rank: u64,
        time: Option<f64>,
    }
    let key = filters.sort_key.as_str();
    let mut rows: Vec<Row> = endpoints
        .iter()
        .map(|(name, metrics)| {
            let (method, path) = split_endpoint(name);
            let time = if filters.metric == "upstream" {
                &metrics.upstream
            } else {
                &metrics.request
            };
            Row {
                method,
                path,
                metrics,
                rank: metrics.counts.rank(key),
                time: time.sort_value(key),
            }
        })
        .collect();
    let compare = |a: &Row, b: &Row| {
        let order = match key {
            "path" => a.path.cmp(b.path),
            "avgMs" | "p95Ms" | "p99Ms" | "totalMs" => {
                optional_cmp(a.time, b.time, &filters.sort_dir)
            }
            _ => a.rank.cmp(&b.rank),
        };
        let order = if filters.sort_dir == "asc" {
            order
        } else {
            order.reverse()
        };
        order
            .then_with(|| a.path.cmp(b.path))
            .then_with(|| a.method.cmp(b.method))
    };
    if filters.top_n > 0 && filters.top_n < rows.len() {
        rows.select_nth_unstable_by(filters.top_n, compare);
        rows.truncate(filters.top_n);
    }
    rows.sort_unstable_by(compare);
    rows.into_iter()
        .map(|row| Endpoint {
            method: row.method.to_owned(),
            path: row.path.to_owned(),
            count: row.metrics.counts.count,
            error_count: row.metrics.counts.errors,
            server_error_count: row.metrics.counts.server_errors,
            body_bytes: row.metrics.counts.bytes,
            request_time: row.metrics.request.finish(),
            upstream_time: row.metrics.upstream.finish(),
        })
        .collect()
}

/// The most frequent 4xx and 5xx groups, and how many of each exist.
fn error_groups(
    errors: HashMap<(u16, u32), ErrorAcc>,
    endpoints: &Table<Metrics>,
    any_status: &HashMap<u64, u64>,
    filters: &Filters,
) -> (Vec<ErrorGroup>, [usize; 2]) {
    type Row = ((u16, u32), ErrorAcc);
    let (mut server, mut client): (Vec<Row>, Vec<Row>) =
        errors.into_iter().partition(|(key, _)| key.0 >= 500);
    let counts = [client.len(), server.len()];
    let key = |&((status, id), _): &Row| (status, split_endpoint(endpoints.name(id)));
    let compare = |a: &Row, b: &Row| b.1.count.cmp(&a.1.count).then_with(|| key(a).cmp(&key(b)));
    for rows in [&mut client, &mut server] {
        if rows.len() > ERROR_GROUP_LIMIT {
            rows.select_nth_unstable_by(ERROR_GROUP_LIMIT, compare);
            rows.truncate(ERROR_GROUP_LIMIT);
        }
    }
    client.append(&mut server);
    client.sort_unstable_by(compare);
    let groups = client
        .into_iter()
        .map(|((status, id), mut acc)| {
            acc.clients.sort_unstable();
            acc.clients.dedup();
            let name = endpoints.name(id);
            let endpoint_count = if filters.by_status() {
                any_status[&hash_bytes(name.as_bytes())]
            } else {
                endpoints.values[id as usize].counts.count
            };
            let (method, path) = split_endpoint(name);
            ErrorGroup {
                status,
                method: method.to_owned(),
                path: path.to_owned(),
                count: acc.count,
                endpoint_count,
                clients: acc.clients.len(),
                first: moment_ms(acc.first),
                last: moment_ms(acc.last),
            }
        })
        .collect();
    (groups, counts)
}

fn optional_cmp(a: Option<f64>, b: Option<f64>, direction: &str) -> Ordering {
    match (a, b) {
        (Some(a), Some(b)) => a.total_cmp(&b),
        (None, None) => Ordering::Equal,
        (None, Some(_)) => {
            if direction == "asc" {
                Ordering::Greater
            } else {
                Ordering::Less
            }
        }
        (Some(_), None) => {
            if direction == "asc" {
                Ordering::Less
            } else {
                Ordering::Greater
            }
        }
    }
}

/// Slots per fine bucket, so the range fits in `FINE_POINTS`; `None` when only hours would.
fn fine_step(times: &HashMap<u32, Metrics>) -> Option<u32> {
    let first = slot_ms(*times.keys().min()?);
    let last = slot_ms(*times.keys().max()?);
    let slots = (last - first) / (i64::from(SLOT_MINUTES) * 60_000) + 1;
    [1, 2, 3, 6]
        .into_iter()
        .find(|&step| slots <= FINE_POINTS * i64::from(step))
}

/// Merges time keys into steps of `width` slots.
fn coarser(times: &HashMap<u32, Metrics>, width: u32) -> HashMap<u32, Metrics> {
    let mut out: HashMap<u32, Metrics> = HashMap::default();
    for (key, metrics) in times {
        out.entry(key / width * width)
            .or_default()
            .add_metrics(metrics);
    }
    out
}

fn time_buckets(map: HashMap<u32, Metrics>) -> Vec<TimeBucket> {
    let mut buckets: Vec<_> = map
        .into_iter()
        .map(|(slot, metrics)| TimeBucket {
            t: slot_ms(slot),
            count: metrics.counts.count,
            error_count: metrics.counts.errors,
            server_error_count: metrics.counts.server_errors,
            body_bytes: metrics.counts.bytes,
            request_time: metrics.request.finish(),
            upstream_time: metrics.upstream.finish(),
        })
        .collect();
    buckets.sort_unstable_by_key(|bucket| bucket.t);
    buckets
}

fn breakdown<'a>(
    counts: impl Iterator<Item = (&'a str, &'a Counts)>,
    sort: &str,
) -> Vec<Breakdown> {
    type Row<'a> = (&'a str, &'a Counts);
    let mut rows: Vec<Row> = counts.collect();
    let compare = |a: &Row, b: &Row| {
        b.1.rank(sort)
            .cmp(&a.1.rank(sort))
            .then_with(|| b.1.count.cmp(&a.1.count))
            .then_with(|| a.0.cmp(b.0))
    };
    if rows.len() > BREAKDOWN_LIMIT {
        rows.select_nth_unstable_by(BREAKDOWN_LIMIT, compare);
        rows.truncate(BREAKDOWN_LIMIT);
    }
    rows.sort_unstable_by(compare);
    rows.into_iter()
        .map(|(value, counts)| Breakdown {
            value: value.to_owned(),
            count: counts.count,
            error_count: counts.errors,
            server_error_count: counts.server_errors,
            body_bytes: counts.bytes,
        })
        .collect()
}

/// The highest ranked sites, and how many there are.
fn sites(referrers: &Table<Counts>, sort: &str) -> (Vec<Site>, usize) {
    let mut totals: HashMap<&str, (Counts, usize)> = HashMap::default();
    for (referrer, counts) in referrers.iter() {
        let (total, pages) = totals.entry(site(referrer)).or_default();
        total.add_counts(counts);
        *pages += 1;
    }
    let counts = totals.iter().map(|(host, (counts, _))| (*host, counts));
    let rows = breakdown(counts, sort).into_iter().map(|total| Site {
        pages: totals[total.value.as_str()].1,
        total,
    });
    (rows.collect(), totals.len())
}

pub fn merge_partials(partials: Vec<Partial>, filters: &Filters) -> Report {
    let mut partials = partials.into_iter();
    let mut total = partials.next().unwrap_or_default();
    for partial in partials {
        total.merge(partial);
    }
    total.finish(filters)
}
