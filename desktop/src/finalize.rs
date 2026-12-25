//! Native PM2 finalization: shard engines -> ready-to-render [`AggregatedResult`] JSON.
//!
//! Everything the UI needs (api rows with percentiles, summary, hourly/daily buckets,
//! cron aggregation, dates, unmatched sample) is computed here. JS only parses this
//! JSON and hands it to the store.

use json_core::to_json;
use pm2_core::{CronEv, DailyAcc, EndpointHist, HourlyAcc, Pm2Engine};
use simd_core::{HashMap, HashSet};

use crate::cron::{aggregate_cron, build_cron_summary, CronRow, CronSummary};
use crate::{mode_code, status_code, Pm2ParseOptions};

const METHODS: [&str; 6] = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"];
const UNMATCHED_SAMPLE_CAP: usize = 40;

struct ApiRow {
    method: &'static str,
    path: String,
    count: u32,
    avg_ms: f64,
    p50_ms: f32,
    p90_ms: f32,
    p95_ms: f32,
    p99_ms: f32,
    max_ms: f32,
    min_ms: f32,
    error_count: u32,
    /// Latency histogram as `[first bin, counts…]` up to the last non-empty bin; empty
    /// when the endpoint has no timings. `nativeBridge` expands it to every bin.
    latency_bins: Vec<u32>,
}

to_json!(ApiRow {
    method,
    path,
    count,
    avg_ms,
    p50_ms,
    p90_ms,
    p95_ms,
    p99_ms,
    max_ms,
    min_ms,
    error_count,
    latency_bins,
});

struct LogSummary {
    matched: u32,
    unmatched: u32,
    max: f32,
    avg: f64,
    p95_ms: f32,
    errors: u32,
    slow: u32,
}

to_json!(LogSummary {
    matched,
    unmatched,
    max,
    avg,
    p95_ms,
    errors,
    slow
});

#[derive(Clone)]
struct HourlyBucket {
    hour: u8,
    label: String,
    count: u32,
    error_count: u32,
    avg_ms: i64,
    p95_ms: i64,
    p99_ms: i64,
    max_ms: i64,
}

to_json!(HourlyBucket {
    hour,
    label,
    count,
    error_count,
    avg_ms,
    p95_ms,
    p99_ms,
    max_ms
});

struct DaySummary {
    date: String,
    count: u32,
    error_count: u32,
    avg_ms: i64,
    p95_ms: i64,
    p99_ms: i64,
    max_ms: i64,
    slow_count: u32,
    hourly_stats: Vec<HourlyBucket>,
}

to_json!(DaySummary {
    date,
    count,
    error_count,
    avg_ms,
    p95_ms,
    p99_ms,
    max_ms,
    slow_count,
    hourly_stats,
});

/// The UI's result without its `api` rows, which the merge buckets write themselves.
struct AggregatedResult {
    cron: Vec<CronRow>,
    summary: LogSummary,
    cron_summary: CronSummary,
    hourly_stats: Vec<HourlyBucket>,
    methods: Vec<&'static str>,
    unmatched_sample: Vec<String>,
    unmatched_count: u32,
    dates: Vec<String>,
    daily_stats: Vec<DaySummary>,
}

to_json!(AggregatedResult {
    cron,
    summary,
    cron_summary,
    hourly_stats,
    methods,
    unmatched_sample,
    unmatched_count,
    dates,
    daily_stats,
});

/// Endpoint merge partitions. Sized well above the thread count so that one large bucket
/// does not keep the others waiting.
const NUM_MERGE_BUCKETS: usize = 64;

struct MergedEndpoint {
    count: u32,
    sum: f64,
    min: f32,
    max: f32,
    error_count: u32,
    sketch: EndpointHist,
}

impl MergedEndpoint {
    /// Fold one more endpoint in, preserving the smallest non-zero minimum.
    fn absorb(&mut self, endpoint: pm2_core::DecodedEndpoint) {
        self.count += endpoint.count;
        self.sum += endpoint.sum;
        if endpoint.count > 0 && (self.count == endpoint.count || endpoint.min < self.min) {
            self.min = endpoint.min;
        }
        if endpoint.max > self.max {
            self.max = endpoint.max;
        }
        self.error_count += endpoint.error_count;
        self.sketch.merge(endpoint.sketch);
    }
}

/// Finalize the stored shard engines into the exact [`AggregatedResult`] JSON the UI renders.
pub fn finalize_pm2(shards: &mut [Pm2Engine], options: &Pm2ParseOptions) -> Result<String, String> {
    let mode = mode_code(options.normalize_mode.as_deref());
    let status = status_code(options.status_family.as_deref());
    let min_ms = options.min_ms.unwrap_or(0.0);
    let date_filter = options.date_filter.clone().unwrap_or_default();

    let partials = pool_core::map(shards.iter_mut(), |e| {
        e.reaggregate_decoded(mode, status, min_ms, date_filter.as_bytes(), true)
    });

    finalize_pm2_with_partials(shards, options, partials)
}

/// Finalize using precomputed shard partials (skips redundant re-aggregation pass).
pub fn finalize_pm2_with_partials(
    shards: &mut [Pm2Engine],
    options: &Pm2ParseOptions,
    partials: Vec<pm2_core::DecodedPartial>,
) -> Result<String, String> {
    let t0 = std::time::Instant::now();
    let date_filter = options.date_filter.clone().unwrap_or_default();
    let MergedPartials {
        summary,
        partitioned,
    } = merge_partials(partials);
    let t_part = t0.elapsed().as_millis();

    let t1 = std::time::Instant::now();
    let (api, diagnostics) = pool_core::join(
        || merge_api_endpoints(partitioned),
        || collect_shard_diagnostics(shards, &date_filter, options),
    );
    let t_join = t1.elapsed().as_millis();

    let t2 = std::time::Instant::now();
    let result = AggregatedResult {
        cron: diagnostics.cron,
        summary,
        cron_summary: diagnostics.cron_summary,
        hourly_stats: diagnostics.hourly,
        methods: methods_from_mask(diagnostics.methods_mask),
        unmatched_sample: diagnostics.unmatched_sample,
        unmatched_count: diagnostics.total_unmatched,
        dates: diagnostics
            .dates
            .iter()
            .map(|bytes| String::from_utf8_lossy(bytes).into_owned())
            .collect(),
        daily_stats: diagnostics.daily,
    };

    let json = with_api_rows(&api, &json_core::to_string(&result));
    let t_json = t2.elapsed().as_millis();
    eprintln!("[finalize-pm2] partition: {t_part}ms, join: {t_join}ms, json: {t_json}ms");
    Ok(json)
}

/// The result JSON object `rest` with the buckets' rows as its `api` array.
fn with_api_rows(buckets: &[String], rest: &str) -> String {
    let rows: usize = buckets.iter().map(|rows| rows.len() + 1).sum();
    let mut json = String::with_capacity(rows + rest.len() + 16);
    json.push_str("{\"api\":[");
    for rows in buckets.iter().filter(|rows| !rows.is_empty()) {
        if !json.ends_with('[') {
            json.push(',');
        }
        json.push_str(rows);
    }
    json.push_str("],");
    json.push_str(&rest[1..]);
    json
}

/// The merged summary plus every endpoint, hash-partitioned for the parallel pass.
struct MergedPartials {
    summary: LogSummary,
    partitioned: [Vec<pm2_core::DecodedEndpoint>; NUM_MERGE_BUCKETS],
}

/// Totals accumulated across the shard partials before they become a [`LogSummary`].
struct PartialTotals {
    matched: u32,
    unmatched: u32,
    sum: f64,
    max: f32,
    errors: u32,
    slow: u32,
    sketch: pm2_core::RelHist,
    has_summary: bool,
}

impl PartialTotals {
    fn new() -> Self {
        Self {
            matched: 0,
            unmatched: 0,
            sum: 0.0,
            max: 0.0,
            errors: 0,
            slow: 0,
            sketch: pm2_core::RelHist::new(),
            has_summary: false,
        }
    }

    fn absorb(&mut self, partial: &pm2_core::DecodedPartial) {
        self.matched += partial.matched;
        self.unmatched += partial.unmatched;
        if let Some(summary) = &partial.summary {
            self.has_summary = true;
            self.sum += summary.sum;
            if summary.max > self.max {
                self.max = summary.max;
            }
            self.errors += summary.errors;
            self.slow += summary.slow;
            self.sketch.merge(&summary.sketch);
        }
    }

    fn into_summary(self) -> LogSummary {
        if !self.has_summary {
            return LogSummary {
                matched: self.matched,
                unmatched: self.unmatched,
                max: 0.0,
                avg: 0.0,
                p95_ms: 0.0,
                errors: 0,
                slow: 0,
            };
        }
        LogSummary {
            matched: self.matched,
            unmatched: self.unmatched,
            max: self.max,
            avg: if self.matched > 0 {
                self.sum / self.matched as f64
            } else {
                0.0
            },
            p95_ms: self.sketch.quantiles4_ms()[2],
            errors: self.errors,
            slow: self.slow,
        }
    }
}

/// Merge every shard partial into one bucket set plus its summary.
fn merge_partials(partials: Vec<pm2_core::DecodedPartial>) -> MergedPartials {
    let mut totals = PartialTotals::new();
    let mut partitioned: [Vec<pm2_core::DecodedEndpoint>; NUM_MERGE_BUCKETS] =
        std::array::from_fn(|_| Vec::with_capacity(512));
    for partial in partials {
        totals.absorb(&partial);
        for endpoint in partial.endpoints {
            let bucket = (endpoint.hash as usize) & (NUM_MERGE_BUCKETS - 1);
            partitioned[bucket].push(endpoint);
        }
    }
    MergedPartials {
        summary: totals.into_summary(),
        partitioned,
    }
}

/// Merge the partitioned endpoints into one row per `(method, path)`, as JSON per bucket.
fn merge_api_endpoints(
    partitioned: [Vec<pm2_core::DecodedEndpoint>; NUM_MERGE_BUCKETS],
) -> Vec<String> {
    pool_core::map(partitioned, merge_api_bucket)
}

/// One hash bucket's rows as comma-separated JSON objects.
fn merge_api_bucket(bucket_endpoints: Vec<pm2_core::DecodedEndpoint>) -> String {
    let mut maps: ApiMethodMaps = ApiMethodMaps::new();
    for endpoint in bucket_endpoints {
        maps.absorb(endpoint);
    }
    maps.into_json()
}

/// Per-method endpoint accumulators for one bucket.
struct ApiMethodMaps {
    maps: [HashMap<Vec<u8>, MergedEndpoint>; 6],
}

impl ApiMethodMaps {
    fn new() -> Self {
        Self {
            maps: [
                HashMap::with_capacity_and_hasher(256, Default::default()),
                HashMap::with_capacity_and_hasher(64, Default::default()),
                HashMap::with_capacity_and_hasher(32, Default::default()),
                HashMap::with_capacity_and_hasher(16, Default::default()),
                HashMap::with_capacity_and_hasher(16, Default::default()),
                HashMap::with_capacity_and_hasher(16, Default::default()),
            ],
        }
    }

    fn absorb(&mut self, endpoint: pm2_core::DecodedEndpoint) {
        let method = (endpoint.method as usize).min(5);
        let map = &mut self.maps[method];
        match map.get_mut(&endpoint.path) {
            Some(acc) => acc.absorb(endpoint),
            None => {
                let pm2_core::DecodedEndpoint {
                    count,
                    sum,
                    min,
                    max,
                    error_count,
                    sketch,
                    path,
                    ..
                } = endpoint;
                map.insert(
                    path,
                    MergedEndpoint {
                        count,
                        sum,
                        min,
                        max,
                        error_count,
                        sketch,
                    },
                );
            }
        }
    }

    fn into_json(self) -> String {
        let mut rows = String::new();
        for (index, map) in self.maps.into_iter().enumerate() {
            let method = METHODS[index % METHODS.len()];
            for (path, merged) in map {
                if !rows.is_empty() {
                    rows.push(',');
                }
                rows.push_str(&json_core::to_string(&api_row(method, path, &merged)));
            }
        }
        rows
    }
}

/// One API row from a merged endpoint.
fn api_row(method: &'static str, path: Vec<u8>, merged: &MergedEndpoint) -> ApiRow {
    let [p50_ms, p90_ms, p95_ms, p99_ms] = merged.sketch.quantiles4_ms();
    let avg = if merged.count > 0 {
        merged.sum / merged.count as f64
    } else {
        0.0
    };
    let path_str = String::from_utf8(path)
        .unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned());
    ApiRow {
        method,
        path: path_str,
        count: merged.count,
        avg_ms: round2(avg),
        p50_ms: round2(p50_ms as f64) as f32,
        p90_ms: round2(p90_ms as f64) as f32,
        p95_ms: round2(p95_ms as f64) as f32,
        p99_ms: round2(p99_ms as f64) as f32,
        max_ms: round2(if merged.count > 0 { merged.max } else { 0.0 } as f64) as f32,
        min_ms: round2(if merged.count > 0 { merged.min } else { 0.0 } as f64) as f32,
        error_count: merged.error_count,
        latency_bins: trimmed_bins(&merged.sketch.latency_bins()),
    }
}

/// `[first non-empty bin, counts…]` through the last non-empty bin; empty if all are 0.
fn trimmed_bins(bins: &[u32]) -> Vec<u32> {
    let Some(first) = bins.iter().position(|&count| count > 0) else {
        return Vec::new();
    };
    let last = bins.iter().rposition(|&count| count > 0).unwrap_or(first);
    let mut out = Vec::with_capacity(last - first + 2);
    out.push(first as u32);
    out.extend_from_slice(&bins[first..=last]);
    out
}

/// Everything the result needs from the shard engines themselves.
struct ShardDiagnostics {
    total_unmatched: u32,
    methods_mask: u8,
    hourly: Vec<HourlyBucket>,
    daily: Vec<DaySummary>,
    dates: Vec<[u8; 10]>,
    cron: Vec<CronRow>,
    cron_summary: CronSummary,
    unmatched_sample: Vec<String>,
}

/// Roll the shard columns up into the hourly, daily, cron, and diagnostic sections.
fn collect_shard_diagnostics(
    shards: &[Pm2Engine],
    date_filter: &str,
    options: &Pm2ParseOptions,
) -> ShardDiagnostics {
    let (hourly, daily) = merge_hours(shards);
    let hourly_stats = finalize_hourly(&hourly);
    let daily_stats: Vec<DaySummary> = daily.iter().map(finalize_day).collect();
    let active_hourly = if date_filter.is_empty() {
        hourly_stats
    } else {
        daily_stats
            .iter()
            .find(|day| day.date == date_filter)
            .map(|day| day.hourly_stats.clone())
            .unwrap_or(hourly_stats)
    };

    let cron_events = collect_cron_events(shards);
    let cron = aggregate_cron(&cron_events, options);
    let cron_summary = build_cron_summary(&cron_events, date_filter, &cron);

    ShardDiagnostics {
        total_unmatched: shards.iter().map(|shard| shard.unmatched_count()).sum(),
        methods_mask: shards
            .iter()
            .fold(0u8, |mask, shard| mask | shard.methods_mask()),
        hourly: active_hourly,
        daily: daily_stats,
        dates: collect_dates(shards),
        cron,
        cron_summary,
        unmatched_sample: collect_unmatched_samples(shards),
    }
}

/// The 24 hour-of-day buckets and the days in date order, merged across shards.
fn merge_hours(shards: &[Pm2Engine]) -> ([HourlyAcc; 24], Vec<DailyAcc>) {
    let mut hourly: [HourlyAcc; 24] = std::array::from_fn(|_| HourlyAcc::new());
    let mut days: HashMap<[u8; 10], DailyAcc> =
        HashMap::with_capacity_and_hasher(32, Default::default());
    for engine in shards.iter().map(Pm2Engine::inner) {
        for cell in engine.hours() {
            if let Some(hour) = hourly.get_mut(cell.hour as usize) {
                hour.merge(&cell.acc);
            }
            if cell.date_id > 0 {
                let date = engine.dates()[cell.date_id as usize - 1];
                days.entry(date)
                    .or_insert_with(|| DailyAcc::new(date))
                    .absorb(cell);
            }
        }
    }
    let mut daily: Vec<DailyAcc> = days.into_values().collect();
    daily.sort_unstable_by_key(|acc| acc.date);
    (hourly, daily)
}

/// One endpoint's filtered hits over time, in the dashboard's day / hour shapes.
pub struct EndpointTimeline {
    daily_stats: Vec<DaySummary>,
    hourly_stats: Vec<HourlyBucket>,
}

to_json!(EndpointTimeline {
    daily_stats,
    hourly_stats
});

/// [`pm2_core::Engine::endpoint_timeline`] on every shard, merged. Buckets are folded in
/// (date, hour) order, so only one day, one hour and the 24-hour profile are open at once.
pub fn endpoint_timeline(
    shards: &mut [Pm2Engine],
    options: &Pm2ParseOptions,
    method: &str,
    path: &str,
) -> Result<EndpointTimeline, String> {
    let (method, mode, status, min_ms, date_filter) = endpoint_query(options, method)?;
    let parts = pool_core::map(shards.iter_mut(), |e| {
        e.endpoint_timeline_buckets(
            mode,
            status,
            min_ms,
            date_filter.as_bytes(),
            method,
            path.as_bytes(),
        )
    });
    Ok(merge_timeline(&parts))
}

/// The method index and filter codes the engines take for one endpoint query.
fn endpoint_query(
    options: &Pm2ParseOptions,
    method: &str,
) -> Result<(u8, u8, u8, f32, String), String> {
    let method = METHODS
        .iter()
        .position(|&m| m == method)
        .ok_or_else(|| format!("unknown method {method}"))? as u8;
    Ok((
        method,
        mode_code(options.normalize_mode.as_deref()),
        status_code(options.status_family.as_deref()),
        options.min_ms.unwrap_or(0.0),
        options.date_filter.clone().unwrap_or_default(),
    ))
}

/// One endpoint's requests by status code and exact path: `EndpointDetail` in
/// `src/parser/types.ts`.
struct EndpointDetail {
    statuses: Vec<EndpointStatus>,
    paths: EndpointPaths,
}

to_json!(EndpointDetail { statuses, paths });

struct EndpointStatus {
    status: u16,
    count: u32,
    avg_ms: f64,
    min_ms: f64,
    p50_ms: f64,
    p95_ms: f64,
    p99_ms: f64,
    max_ms: f64,
}

to_json!(EndpointStatus {
    status,
    count,
    avg_ms,
    min_ms,
    p50_ms,
    p95_ms,
    p99_ms,
    max_ms
});

/// One entry per exact path in each column, busiest first.
#[derive(Default)]
struct EndpointPaths {
    path: Vec<String>,
    count: Vec<u32>,
    client_errors: Vec<u32>,
    server_errors: Vec<u32>,
    avg_ms: Vec<f64>,
    min_ms: Vec<f64>,
    max_ms: Vec<f64>,
    first_seen: Vec<u32>,
    last_seen: Vec<u32>,
}

to_json!(EndpointPaths {
    path,
    count,
    client_errors,
    server_errors,
    avg_ms,
    min_ms,
    max_ms,
    first_seen,
    last_seen,
});

/// [`pm2_core::Engine::endpoint_detail`] on every shard, merged into [`EndpointDetail`] JSON.
pub fn endpoint_detail(
    shards: &mut [Pm2Engine],
    options: &Pm2ParseOptions,
    method: &str,
    path: &str,
) -> Result<String, String> {
    let (method, mode, status, min_ms, date_filter) = endpoint_query(options, method)?;
    let mut parts = pool_core::map(shards.iter_mut(), |e| {
        e.endpoint_detail_parts(
            mode,
            status,
            min_ms,
            date_filter.as_bytes(),
            method,
            path.as_bytes(),
        )
    });
    let detail = EndpointDetail {
        statuses: merge_statuses(&mut parts),
        paths: merge_paths(&parts),
    };
    Ok(json_core::to_string(&detail))
}

fn merge_statuses(parts: &mut [pm2_core::EndpointDetail]) -> Vec<EndpointStatus> {
    let mut merged: Vec<pm2_core::StatusStat> = Vec::new();
    for stat in parts.iter_mut().flat_map(|part| part.statuses.drain(..)) {
        let Some(into) = merged.iter_mut().find(|known| known.status == stat.status) else {
            merged.push(stat);
            continue;
        };
        into.count += stat.count;
        into.sum += stat.sum;
        into.min = into.min.min(stat.min);
        into.max = into.max.max(stat.max);
        into.sketch.merge(stat.sketch);
    }
    merged.sort_unstable_by(|a, b| b.count.cmp(&a.count).then(a.status.cmp(&b.status)));
    merged
        .iter()
        .map(|stat| {
            let [p50, _, p95, p99] = stat.sketch.quantiles4_ms();
            EndpointStatus {
                status: stat.status,
                count: stat.count,
                avg_ms: round2(stat.sum / stat.count.max(1) as f64),
                min_ms: round2(stat.min as f64),
                p50_ms: round2(p50 as f64),
                p95_ms: round2(p95 as f64),
                p99_ms: round2(p99 as f64),
                max_ms: round2(stat.max as f64),
            }
        })
        .collect()
}

/// One exact path's hits over every shard.
struct PathTotals<'a> {
    text: &'a [u8],
    count: u32,
    client_errors: u32,
    server_errors: u32,
    sum: f64,
    min: f32,
    max: f32,
    first: u32,
    last: u32,
}

fn merge_paths(parts: &[pm2_core::EndpointDetail]) -> EndpointPaths {
    let mut index: HashMap<&[u8], usize> = HashMap::default();
    let mut merged: Vec<PathTotals> = Vec::new();
    for part in parts {
        for stat in &part.paths {
            let text = &part.path_text[stat.start as usize..(stat.start + stat.len) as usize];
            let at = *index.entry(text).or_insert_with(|| {
                merged.push(PathTotals {
                    text,
                    count: 0,
                    client_errors: 0,
                    server_errors: 0,
                    sum: 0.0,
                    min: f32::INFINITY,
                    max: 0.0,
                    first: 0,
                    last: 0,
                });
                merged.len() - 1
            });
            let into = &mut merged[at];
            into.count += stat.count;
            into.client_errors += stat.client_errors;
            into.server_errors += stat.server_errors;
            into.sum += stat.sum;
            into.min = into.min.min(stat.min);
            into.max = into.max.max(stat.max);
            if stat.first > 0 && (into.first == 0 || stat.first < into.first) {
                into.first = stat.first;
            }
            into.last = into.last.max(stat.last);
        }
    }
    merged.sort_unstable_by(|a, b| b.count.cmp(&a.count).then(a.text.cmp(b.text)));
    let mut paths = EndpointPaths::default();
    for row in &merged {
        paths
            .path
            .push(String::from_utf8_lossy(row.text).into_owned());
        paths.count.push(row.count);
        paths.client_errors.push(row.client_errors);
        paths.server_errors.push(row.server_errors);
        paths.avg_ms.push(round2(row.sum / row.count.max(1) as f64));
        paths.min_ms.push(round2(row.min as f64));
        paths.max_ms.push(round2(row.max as f64));
        paths.first_seen.push(row.first);
        paths.last_seen.push(row.last);
    }
    paths
}

/// Shard buckets → days (with their hours) and the hour-of-day profile.
pub fn merge_timeline(parts: &[Vec<pm2_core::TimelineBucket>]) -> EndpointTimeline {
    let mut buckets: Vec<&pm2_core::TimelineBucket> = parts.iter().flatten().collect();
    buckets.sort_unstable_by_key(|b| (b.date, b.hour));
    let mut profile: [HourlyAcc; 24] = std::array::from_fn(|_| HourlyAcc::new());
    let mut daily_stats = Vec::new();
    let empty = HourlyAcc::new();
    let mut rest = buckets.as_slice();
    while let Some(first) = rest.first() {
        let date = first.date;
        let day_len = rest.iter().take_while(|b| b.date == date).count();
        let (day, tail) = rest.split_at(day_len);
        rest = tail;
        let mut total = HourlyAcc::new();
        let mut slow = 0;
        let mut hours = Vec::with_capacity(if date.is_some() { 24 } else { 0 });
        let mut group = day;
        while let Some(head) = group.first() {
            let hour = head.hour;
            let len = group.iter().take_while(|b| b.hour == hour).count();
            let (same, next) = group.split_at(len);
            group = next;
            let mut acc = HourlyAcc::new();
            for bucket in same {
                absorb_bucket(&mut acc, bucket);
                absorb_bucket(&mut total, bucket);
                if let Some(slot) = profile.get_mut(hour as usize) {
                    absorb_bucket(slot, bucket);
                }
                slow += bucket.slow;
            }
            if date.is_some() && hour < 24 {
                while hours.len() < hour as usize {
                    hours.push(finalize_bucket(hours.len() as u8, &empty));
                }
                hours.push(finalize_bucket(hour, &acc));
            }
        }
        let Some(date) = date else { continue };
        while hours.len() < 24 {
            hours.push(finalize_bucket(hours.len() as u8, &empty));
        }
        let [_, _, p95, p99] = total.sketch.quantiles4_ms();
        daily_stats.push(DaySummary {
            date: String::from_utf8_lossy(&date).into_owned(),
            count: total.count,
            error_count: total.error_count,
            avg_ms: if total.count > 0 {
                (total.sum / total.count as f64).round() as i64
            } else {
                0
            },
            p95_ms: p95.round() as i64,
            p99_ms: p99.round() as i64,
            max_ms: total.max.round() as i64,
            slow_count: slow,
            hourly_stats: hours,
        });
    }
    EndpointTimeline {
        daily_stats,
        hourly_stats: finalize_hourly(&profile),
    }
}

fn absorb_bucket(acc: &mut HourlyAcc, bucket: &pm2_core::TimelineBucket) {
    acc.count += bucket.count;
    acc.error_count += bucket.errors;
    acc.sum += bucket.sum;
    if bucket.max > acc.max {
        acc.max = bucket.max;
    }
    bucket.merge_sketch_into(&mut acc.sketch);
}

/// Every distinct date any shard saw, sorted.
fn collect_dates(shards: &[Pm2Engine]) -> Vec<[u8; 10]> {
    let mut dates: HashSet<[u8; 10]> = HashSet::with_capacity_and_hasher(32, Default::default());
    for shard in shards {
        for &date in shard.inner().dates() {
            dates.insert(date);
        }
    }
    let mut dates: Vec<[u8; 10]> = dates.into_iter().collect();
    dates.sort_unstable();
    dates
}

/// Every cron event, concatenated in shard order.
fn collect_cron_events(shards: &[Pm2Engine]) -> Vec<CronEv> {
    let mut events: Vec<CronEv> = Vec::new();
    for shard in shards {
        events.extend_from_slice(shard.inner().cron_events());
    }
    events
}

/// Up to [`UNMATCHED_SAMPLE_CAP`] unmatched lines, in shard order.
fn collect_unmatched_samples(shards: &[Pm2Engine]) -> Vec<String> {
    let mut samples: Vec<String> = Vec::new();
    'outer: for shard in shards {
        for sample in shard.inner().unmatched_sample() {
            if samples.len() >= UNMATCHED_SAMPLE_CAP {
                break 'outer;
            }
            samples.push(String::from_utf8_lossy(sample).into_owned());
        }
    }
    samples
}

/// Two decimals: the UI renders integer milliseconds (`formatMs`), so extra
/// digits only cost IPC bytes (they were ~2.3MB of the methaq payload).
fn round2(value: f64) -> f64 {
    (value * 100.0).round() / 100.0
}

fn methods_from_mask(mask: u8) -> Vec<&'static str> {
    let mut out: Vec<&'static str> = METHODS
        .iter()
        .enumerate()
        .filter(|(i, _)| mask & (1u8 << i) != 0)
        .map(|(_, m)| *m)
        .collect();
    out.sort_unstable();
    out
}

fn finalize_bucket(hour: u8, acc: &HourlyAcc) -> HourlyBucket {
    let [_, _, p95, p99] = acc.sketch.quantiles4_ms();
    HourlyBucket {
        hour,
        label: format!("{hour:02}:00"),
        count: acc.count,
        error_count: acc.error_count,
        avg_ms: if acc.count > 0 {
            (acc.sum / acc.count as f64).round() as i64
        } else {
            0
        },
        p95_ms: p95.round() as i64,
        p99_ms: p99.round() as i64,
        max_ms: acc.max.round() as i64,
    }
}

fn finalize_hourly(buckets: &[HourlyAcc; 24]) -> Vec<HourlyBucket> {
    buckets
        .iter()
        .enumerate()
        .map(|(index, acc)| finalize_bucket(index as u8, acc))
        .collect()
}

fn finalize_day(day: &DailyAcc) -> DaySummary {
    let [_, _, p95, p99] = day.sketch.quantiles4_ms();
    DaySummary {
        date: String::from_utf8_lossy(&day.date).into_owned(),
        count: day.count,
        error_count: day.error_count,
        avg_ms: if day.count > 0 {
            (day.sum / day.count as f64).round() as i64
        } else {
            0
        },
        p95_ms: p95.round() as i64,
        p99_ms: p99.round() as i64,
        max_ms: day.max.round() as i64,
        slow_count: day.slow_count,
        hourly_stats: finalize_hourly(&day.hourly),
    }
}
