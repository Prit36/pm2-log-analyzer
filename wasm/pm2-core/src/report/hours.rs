//! Requests over time.

use std::collections::BTreeMap;

use json_core::to_json;

use crate::totals::{Date, Hour, Totals};

/// The hours of all engines, by date and hour.
#[derive(Default)]
pub(super) struct Hours(BTreeMap<(Option<Date>, u8), Totals>);

/// `HourlyBucket` in `src/pm2/types.ts`.
#[derive(Clone)]
pub(super) struct HourlyBucket {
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

/// `DaySummary` in `src/pm2/types.ts`.
pub(super) struct DaySummary {
    pub date: String,
    count: u32,
    error_count: u32,
    avg_ms: i64,
    p95_ms: i64,
    p99_ms: i64,
    max_ms: i64,
    slow_count: u32,
    pub hourly_stats: Vec<HourlyBucket>,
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

/// The average, p95, p99 and maximum in whole milliseconds, as charts show them.
fn whole_ms(totals: &Totals) -> [i64; 4] {
    let [_, _, p95, p99] = totals.latencies.quantiles_ms();
    let rounded = |ms: f32| ms.round() as i64;
    let average = totals.average().round() as i64;
    [average, rounded(p95), rounded(p99), rounded(totals.max)]
}

impl HourlyBucket {
    fn new(hour: usize, totals: &Totals) -> Self {
        let [avg_ms, p95_ms, p99_ms, max_ms] = whole_ms(totals);
        Self {
            hour: hour as u8,
            label: format!("{hour:02}:00"),
            count: totals.count,
            error_count: totals.errors,
            avg_ms,
            p95_ms,
            p99_ms,
            max_ms,
        }
    }

    fn all(hours: &[Totals; 24]) -> Vec<Self> {
        let hours = hours.iter().enumerate();
        hours
            .map(|(hour, totals)| Self::new(hour, totals))
            .collect()
    }
}

impl DaySummary {
    fn new(date: Date, total: &Totals, hours: &[Totals; 24]) -> Self {
        let [avg_ms, p95_ms, p99_ms, max_ms] = whole_ms(total);
        Self {
            date: String::from_utf8_lossy(&date).into_owned(),
            count: total.count,
            error_count: total.errors,
            avg_ms,
            p95_ms,
            p99_ms,
            max_ms,
            slow_count: total.slow,
            hourly_stats: HourlyBucket::all(hours),
        }
    }
}

impl Hours {
    pub fn add(&mut self, hours: Vec<Hour>) {
        for Hour { date, hour, totals } in hours {
            self.0.entry((date, hour)).or_default().merge(&totals);
        }
    }

    /// All requests, or those of one date.
    pub fn total(&self, date: Option<&str>) -> Totals {
        let mut total = Totals::default();
        for ((day, _), totals) in &self.0 {
            if date.is_none_or(|date| day.as_ref().is_some_and(|day| day == date.as_bytes())) {
                total.merge(totals);
            }
        }
        total
    }

    /// The days in order, and the 24 hours over all requests.
    pub fn days(&self) -> (Vec<DaySummary>, Vec<HourlyBucket>) {
        let mut all: [Totals; 24] = Default::default();
        let mut days = Vec::new();
        let cells: Vec<_> = self.0.iter().collect();
        for day in cells.chunk_by(|((a, _), _), ((b, _), _)| a == b) {
            let mut total = Totals::default();
            let mut hours: [Totals; 24] = Default::default();
            for &(&(_, hour), totals) in day {
                total.merge(totals);
                if let Some(slot) = hours.get_mut(usize::from(hour)) {
                    slot.merge(totals);
                    all[usize::from(hour)].merge(totals);
                }
            }
            if let ((Some(date), _), _) = day[0] {
                days.push(DaySummary::new(*date, &total, &hours));
            }
        }
        (days, HourlyBucket::all(&all))
    }
}
