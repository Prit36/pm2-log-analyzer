//! One endpoint's requests by hour, by status and by exact path.

use json_core::{Columns, to_json};
use simd_core::HashMap;

use super::hours::{DaySummary, HourlyBucket, Hours};
use crate::engine::{EndpointDetail, PathTotals, StatusTotals};
use crate::totals::{Hour, average};

/// `EndpointTimeline` in `src/pm2/types.ts`.
pub struct EndpointTimeline {
    daily_stats: Vec<DaySummary>,
    hourly_stats: Vec<HourlyBucket>,
}
to_json!(EndpointTimeline {
    daily_stats,
    hourly_stats
});

/// Merges the hours that the engines have for an endpoint.
pub fn endpoint_timeline(engines: Vec<Vec<Hour>>) -> EndpointTimeline {
    let mut all = Hours::default();
    for hours in engines {
        all.add(hours);
    }
    let (daily_stats, hourly_stats) = all.days();
    EndpointTimeline {
        daily_stats,
        hourly_stats,
    }
}

/// `EndpointStatus` in `src/pm2/types.ts`.
struct EndpointStatus {
    status: u16,
    count: u32,
    avg_ms: f64,
    min_ms: f32,
    p50_ms: f32,
    p95_ms: f32,
    p99_ms: f32,
    max_ms: f32,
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

/// Merges the details that the engines have for an endpoint. The answer is [`Columns`]: its
/// statuses, and what `EndpointPaths` in `src/pm2/types.ts` has. Both are busiest first.
pub fn endpoint_detail(engines: &[EndpointDetail]) -> Vec<u8> {
    let mut columns = Columns::after(&statuses(engines));
    let paths = paths(engines);
    columns.text([paths
        .iter()
        .map(|(path, _)| *path)
        .collect::<Vec<_>>()
        .join("\n")]);
    let mut integers = |column: fn(&PathTotals) -> u32| {
        columns.numbers([paths.iter().map(|(_, it)| column(it)).collect::<Vec<_>>()]);
    };
    integers(|it| it.count);
    integers(|it| it.client_errors);
    integers(|it| it.server_errors);
    integers(|it| it.first);
    integers(|it| it.last);
    let mut floats = |column: fn(&PathTotals) -> f64| {
        columns.numbers([paths.iter().map(|(_, it)| column(it)).collect::<Vec<_>>()]);
    };
    floats(|it| average(it.sum, it.count));
    floats(|it| it.min.into());
    floats(|it| it.max.into());
    columns.finish()
}

fn statuses(engines: &[EndpointDetail]) -> Vec<EndpointStatus> {
    let mut merged: Vec<StatusTotals> = Vec::new();
    for part in engines.iter().flat_map(|engine| &engine.statuses) {
        match merged.iter_mut().find(|known| known.status == part.status) {
            Some(known) => known.merge(part),
            None => merged.push(part.clone()),
        }
    }
    merged.sort_unstable_by_key(|it| (std::cmp::Reverse(it.totals.count), it.status));
    let row = |it: &StatusTotals| {
        let [p50_ms, _, p95_ms, p99_ms] = it.totals.latencies.quantiles_ms();
        EndpointStatus {
            status: it.status,
            count: it.totals.count,
            avg_ms: it.totals.average(),
            min_ms: it.min,
            p50_ms,
            p95_ms,
            p99_ms,
            max_ms: it.totals.max,
        }
    };
    merged.iter().map(row).collect()
}

fn paths(engines: &[EndpointDetail]) -> Vec<(&str, PathTotals)> {
    let mut merged: Vec<(&str, PathTotals)> = Vec::new();
    let mut index: HashMap<&str, usize> = HashMap::default();
    for engine in engines {
        let mut start = 0;
        for part in &engine.paths {
            let end = part.end as usize;
            let path = &engine.text[start..end];
            start = end;
            let at = *index.entry(path).or_insert_with(|| {
                merged.push((path, PathTotals::new()));
                merged.len() - 1
            });
            merged[at].1.merge(part);
        }
    }
    merged.sort_unstable_by(|(a, x), (b, y)| y.count.cmp(&x.count).then(a.cmp(b)));
    merged
}
