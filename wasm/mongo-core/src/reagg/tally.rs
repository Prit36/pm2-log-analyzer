//! Totals over a set of slow queries.

use super::filter::mostly_planning;
use crate::parse::flag;
use crate::store::Row;
use json_core::Json;

/// Upper bounds (ms, exclusive) of the duration histogram bins; a copy of
/// `pm2_core::LATENCY_BIN_EDGES_MS` so every dashboard bins latency the same way
/// (2.5 is 3 here: durations are whole milliseconds, so `< 3` equals `< 2.5`).
const DURATION_BIN_EDGES_MS: [u32; 16] = [
    1, 3, 5, 10, 25, 50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000, 25_000, 50_000, 100_000,
];

/// Queries per duration bin.
#[derive(Default)]
pub(super) struct DurationBins([u32; DURATION_BIN_EDGES_MS.len() + 1]);

impl DurationBins {
    pub fn add(&mut self, duration_ms: u32) {
        self.0[DURATION_BIN_EDGES_MS.partition_point(|&edge| edge <= duration_ms)] += 1;
    }

    pub fn merge(&mut self, other: &Self) {
        self.0
            .iter_mut()
            .zip(other.0)
            .for_each(|(count, more)| *count += more);
    }

    pub fn write(&self, json: &mut Json) {
        json.key("durationBins").array(self.0, |json, count| {
            json.value(count);
        });
    }
}

/// The totals every grouping of queries shares.
#[derive(Default)]
pub(super) struct Tally {
    pub count: u32,
    pub total_ms: u64,
    pub docs: u64,
    pub returned: u64,
    pub collscans: u32,
    pub sorts: u32,
    keys: u64,
    response_bytes: u64,
    planning_ms: u64,
    read_ms: u64,
    read_kb: u64,
    cpu_ms: u64,
    slow_plans: u32,
    disk: u32,
    replanned: u32,
    failed: u32,
    min_ms: u32,
    max_ms: u32,
    first_at: i64,
    pub last_at: i64,
    /// The 50th, 95th and 99th, set by `Groups::rank`.
    percentiles: [u32; 3],
}

/// Totals whose percentiles are read off the queries in order of duration.
pub(super) trait Ranked {
    const PERCENTS: [f64; 3];
    fn count(&self) -> u32;
    fn percentiles(&mut self) -> &mut [u32; 3];
}

impl Ranked for Tally {
    const PERCENTS: [f64; 3] = [50.0, 95.0, 99.0];

    fn count(&self) -> u32 {
        self.count
    }

    fn percentiles(&mut self) -> &mut [u32; 3] {
        &mut self.percentiles
    }
}

impl Tally {
    #[inline]
    pub fn add(&mut self, row: &Row) {
        if self.count == 0 || row.time_ms < self.first_at {
            self.first_at = row.time_ms;
        }
        self.last_at = self.last_at.max(row.time_ms);
        if self.count == 0 || row.duration_ms < self.min_ms {
            self.min_ms = row.duration_ms;
        }
        self.max_ms = self.max_ms.max(row.duration_ms);
        self.count += 1;
        self.total_ms += u64::from(row.duration_ms);
        self.planning_ms += u64::from(row.planning_ms);
        self.slow_plans += u32::from(mostly_planning(row));
        self.read_ms += u64::from(row.read_ms);
        self.read_kb += u64::from(row.read_kb);
        self.cpu_ms += u64::from(row.cpu_ms);
        self.docs += u64::from(row.docs);
        self.keys += u64::from(row.keys);
        self.returned += u64::from(row.returned);
        self.response_bytes += u64::from(row.response_bytes);
        for (flag, count) in [
            (flag::COLLSCAN, &mut self.collscans),
            (flag::SORT, &mut self.sorts),
            (flag::DISK, &mut self.disk),
            (flag::REPLANNED, &mut self.replanned),
            (flag::FAILED, &mut self.failed),
        ] {
            *count += u32::from(row.flags & flag != 0);
        }
    }

    /// Adds the totals of another, non-empty set of queries.
    pub fn merge(&mut self, other: &Self) {
        if self.count == 0 || other.first_at < self.first_at {
            self.first_at = other.first_at;
        }
        self.last_at = self.last_at.max(other.last_at);
        if self.count == 0 || other.min_ms < self.min_ms {
            self.min_ms = other.min_ms;
        }
        self.max_ms = self.max_ms.max(other.max_ms);
        self.count += other.count;
        self.total_ms += other.total_ms;
        self.planning_ms += other.planning_ms;
        self.slow_plans += other.slow_plans;
        self.read_ms += other.read_ms;
        self.read_kb += other.read_kb;
        self.cpu_ms += other.cpu_ms;
        self.docs += other.docs;
        self.keys += other.keys;
        self.returned += other.returned;
        self.response_bytes += other.response_bytes;
        self.collscans += other.collscans;
        self.sorts += other.sorts;
        self.disk += other.disk;
        self.replanned += other.replanned;
        self.failed += other.failed;
    }

    /// Writes the totals as members of the object being written.
    pub fn write(&self, json: &mut Json) {
        let [p50, p95, p99] = self.percentiles;
        json.key("count").value(self.count);
        json.key("totalMs").value(self.total_ms);
        json.key("minMs").value(self.min_ms);
        json.key("p50Ms").value(p50);
        json.key("p95Ms").value(p95);
        json.key("p99Ms").value(p99);
        json.key("maxMs").value(self.max_ms);
        json.key("docs").value(self.docs);
        json.key("keysRead").value(self.keys);
        json.key("returned").value(self.returned);
        json.key("responseBytes").value(self.response_bytes);
        json.key("planningMs").value(self.planning_ms);
        json.key("readMs").value(self.read_ms);
        json.key("readKb").value(self.read_kb);
        json.key("cpuMs").value(self.cpu_ms);
        json.key("collscans").value(self.collscans);
        json.key("sorts").value(self.sorts);
        json.key("slowPlans").value(self.slow_plans);
        json.key("disk").value(self.disk);
        json.key("replanned").value(self.replanned);
        json.key("failed").value(self.failed);
        json.key("firstAt").value(self.first_at);
        json.key("lastAt").value(self.last_at);
    }
}

/// The queries of one hour or day.
#[derive(Clone, Default)]
pub(super) struct Bucket {
    count: u32,
    total_ms: u64,
    collscans: u32,
    /// The 50th, the 95th and the longest.
    percentiles: [u32; 3],
}

impl Ranked for Bucket {
    const PERCENTS: [f64; 3] = [50.0, 95.0, 100.0];

    fn count(&self) -> u32 {
        self.count
    }

    fn percentiles(&mut self) -> &mut [u32; 3] {
        &mut self.percentiles
    }
}

impl Bucket {
    #[inline]
    pub fn add(&mut self, row: &Row) {
        self.count += 1;
        self.total_ms += u64::from(row.duration_ms);
        self.collscans += u32::from(row.flags & flag::COLLSCAN != 0);
    }

    pub fn merge(&mut self, other: &Self) {
        self.count += other.count;
        self.total_ms += other.total_ms;
        self.collscans += other.collscans;
    }

    pub fn write(&self, json: &mut Json, start_ms: i64) {
        let [p50, p95, max] = self.percentiles;
        json.object(|json| {
            json.key("t").value(start_ms);
            json.key("count").value(self.count);
            json.key("collscans").value(self.collscans);
            json.key("totalMs").value(self.total_ms);
            json.key("p50Ms").value(p50);
            json.key("p95Ms").value(p95);
            json.key("maxMs").value(max);
        });
    }
}

pub(super) const HOUR_MS: i64 = 3_600_000;
