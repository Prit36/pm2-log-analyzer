//! Cron jobs: from their start, done and fail lines to runs.

use std::collections::BTreeMap;

use json_core::to_json;
use simd_core::HashMap;
use wire_core::{Reader, Wire, wire};

use crate::filters::Filters;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CronStep {
    Start,
    Done,
    Fail,
}

impl Wire for CronStep {
    fn write(&self, out: &mut Vec<u8>) {
        (*self as u8).write(out);
    }
    fn read(reader: &mut Reader) -> Option<Self> {
        let steps = [Self::Start, Self::Done, Self::Fail];
        steps.get(usize::from(u8::read(reader)?)).copied()
    }
}

/// A line about a cron job.
#[derive(Clone, Debug)]
pub struct CronEvent {
    pub step: CronStep,
    pub name: String,
    /// `YYYY-MM-DD HH:MM:SS`
    pub time: Option<String>,
    pub duration_ms: Option<f32>,
}
wire!(CronEvent {
    step,
    name,
    time,
    duration_ms
});

/// `CronAggregated` in `src/pm2/types.ts`.
pub struct CronRow {
    name: String,
    runs: usize,
    starts: u32,
    fails: u32,
    avg_ms: f64,
    p50_ms: f64,
    p90_ms: f64,
    p95_ms: f64,
    p99_ms: f64,
    max_ms: f64,
    min_ms: f64,
    last_run_ts: Option<String>,
    last_duration_ms: Option<f64>,
}

to_json!(CronRow {
    name, runs, starts, fails, avg_ms, p50_ms, p90_ms, p95_ms, p99_ms, max_ms, min_ms,
} optional { last_run_ts, last_duration_ms });

pub struct CronSummary {
    starts: u32,
    dones: u32,
    fails: u32,
    jobs: usize,
    slowest_run: f64,
}

to_json!(CronSummary {
    starts,
    dones,
    fails,
    jobs,
    slowest_run
});

/// The runs of one job.
#[derive(Default)]
struct Job {
    starts: u32,
    fails: u32,
    durations: Vec<f64>,
    last_run_ts: Option<String>,
    last_duration_ms: Option<f64>,
}

/// The jobs by name, and the steps of all of them. `events` are in the order of the log.
pub fn report(events: &[CronEvent], filters: &Filters) -> (Vec<CronRow>, CronSummary) {
    let query = filters.cron_query.trim().to_lowercase();
    let mut jobs: BTreeMap<&str, Job> = BTreeMap::new();
    let mut started: HashMap<&str, Option<&str>> = HashMap::default();
    let mut steps = [0; 3];

    for event in events {
        let name = event.name.as_str();
        let time = event.time.as_deref();
        // An event without a time shows on every day.
        let day = filters.date().unwrap_or_default();
        let in_window = time.is_none_or(|time| time.starts_with(day));
        steps[event.step as usize] += u32::from(in_window);
        if !name.to_lowercase().contains(&query) {
            continue;
        }
        // A run that ends on the filtered day may have started before midnight.
        let start = match event.step {
            CronStep::Start => started.insert(name, time),
            _ => started.remove(name),
        };
        if !in_window {
            continue;
        }
        let job = jobs.entry(name).or_default();
        if event.step == CronStep::Start {
            job.starts += 1;
            continue;
        }
        let measured = || run_ms(start.flatten()?, time?);
        let duration = event.duration_ms.map(f64::from).or_else(measured);
        let duration = duration.filter(|&ms| ms >= f64::from(filters.cron_min_ms));
        job.finish(duration, time, event.step == CronStep::Fail);
    }

    let rows: Vec<CronRow> = jobs
        .into_iter()
        .filter(|(_, job)| !filters.cron_show_failed_only || job.fails > 0)
        .map(|(name, job)| job.into_row(name))
        .collect();
    let slowest = rows.iter().map(|row| row.max_ms).fold(0.0, f64::max);
    let [starts, dones, fails] = steps;
    let summary = CronSummary {
        starts,
        dones,
        fails,
        jobs: rows.len(),
        slowest_run: slowest,
    };
    (rows, summary)
}

impl Job {
    fn finish(&mut self, duration: Option<f64>, time: Option<&str>, failed: bool) {
        self.fails += u32::from(failed);
        let Some(duration) = duration else {
            return;
        };
        self.durations.push(duration);
        // Rotated logs may come newest first.
        if time.is_none() || time >= self.last_run_ts.as_deref() {
            self.last_duration_ms = Some(duration);
            if let Some(time) = time {
                self.last_run_ts = Some(time.into());
            }
        }
    }

    fn into_row(mut self, name: &str) -> CronRow {
        self.durations.sort_unstable_by(f64::total_cmp);
        let runs = self.durations.len();
        let percentile = |percent| percentile(&self.durations, percent);
        CronRow {
            name: name.into(),
            runs,
            starts: self.starts,
            fails: self.fails,
            avg_ms: self.durations.iter().sum::<f64>() / runs.max(1) as f64,
            p50_ms: percentile(50.0),
            p90_ms: percentile(90.0),
            p95_ms: percentile(95.0),
            p99_ms: percentile(99.0),
            min_ms: percentile(0.0),
            max_ms: percentile(100.0),
            last_run_ts: self.last_run_ts,
            last_duration_ms: self.last_duration_ms,
        }
    }
}

/// The nearest rank of an ascending list, 0 if it is empty.
fn percentile(sorted: &[f64], percent: f64) -> f64 {
    let rank = (percent / 100.0 * sorted.len() as f64).ceil() as usize;
    sorted.get(rank.saturating_sub(1)).copied().unwrap_or(0.0)
}

/// The time between two timestamps, unless they are in the wrong order.
fn run_ms(start: &str, end: &str) -> Option<f64> {
    let seconds = parse_seconds(end)? - parse_seconds(start)?;
    (seconds >= 0).then_some((seconds * 1000) as f64)
}

/// Seconds since 1970 of a `YYYY-MM-DD HH:MM:SS`, in its own time zone.
fn parse_seconds(time: &str) -> Option<i64> {
    let number = |start: usize, length: usize| -> Option<i64> {
        let digits = time.as_bytes().get(start..start + length)?;
        digits.iter().try_fold(0, |number, digit| {
            let digit = char::from(*digit).to_digit(10)?;
            Some(number * 10 + i64::from(digit))
        })
    };
    let days = days_from_civil(number(0, 4)?, number(5, 2)?, number(8, 2)?);
    let hours = days * 24 + number(11, 2)?;
    Some((hours * 60 + number(14, 2)?) * 60 + number(17, 2)?)
}

/// Days since 1970-01-01 (Howard Hinnant's civil algorithm).
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let adjusted_year = if month <= 2 { year - 1 } else { year };
    let era = if adjusted_year >= 0 {
        adjusted_year
    } else {
        adjusted_year - 399
    } / 400;
    let year_of_era = adjusted_year - era * 400;
    let day_of_year = (153 * (if month > 2 { month - 3 } else { month + 9 }) + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event(step: CronStep, name: &str, time: &str, duration_ms: Option<f32>) -> CronEvent {
        CronEvent {
            step,
            name: name.into(),
            time: (!time.is_empty()).then(|| time.into()),
            duration_ms,
        }
    }

    fn filters(date: &str, cron: &str) -> Filters {
        let all = r#""normalizeMode":"exact","statusFamily":"all","minMs":0"#;
        json_core::parse(&format!(r#"{{{all},"dateFilter":"{date}",{cron}}}"#)).unwrap()
    }

    #[test]
    fn pairs_starts_with_ends() {
        use CronStep::{Done, Fail, Start};
        let events = [
            event(Start, "backup", "2026-01-01 23:59:58", None),
            event(Start, "mail", "2026-01-02 00:00:00", None),
            event(Done, "backup", "2026-01-02 00:00:03", None),
            event(Fail, "mail", "2026-01-02 00:00:01", Some(250.0)),
            event(Done, "mail", "", Some(50.0)),
            // Nothing says how long this one took.
            event(Done, "mail", "2026-01-02 00:00:09", None),
        ];
        let all = filters(
            "all",
            r#""cronQuery":"","cronMinMs":0,"cronShowFailedOnly":false"#,
        );
        let (rows, summary) = report(&events, &all);
        let row = |index: usize| (&*rows[index].name, rows[index].runs, rows[index].max_ms);
        assert_eq!(
            (row(0), row(1)),
            (("backup", 1, 5000.0), ("mail", 2, 250.0))
        );
        assert_eq!((summary.starts, summary.dones, summary.fails), (2, 3, 1));
        assert_eq!(summary.slowest_run, 5000.0);
        assert_eq!(rows[1].last_run_ts.as_deref(), Some("2026-01-02 00:00:01"));
        assert_eq!(rows[1].last_duration_ms, Some(50.0));

        let one = filters(
            "2026-01-02",
            r#""cronQuery":" BACK","cronMinMs":0,"cronShowFailedOnly":false"#,
        );
        let (rows, summary) = report(&events, &one);
        assert_eq!((rows.len(), rows[0].starts, rows[0].runs), (1, 0, 1));
        assert_eq!(summary.starts, 1);

        let failed = filters(
            "all",
            r#""cronQuery":"","cronMinMs":100,"cronShowFailedOnly":true"#,
        );
        let (rows, _) = report(&events, &failed);
        assert_eq!((rows.len(), rows[0].runs, rows[0].min_ms), (1, 1, 250.0));
    }

    #[test]
    fn counts_seconds_since_1970() {
        assert_eq!(parse_seconds("1970-01-02 00:01:01"), Some(86_461));
        assert_eq!(parse_seconds("2024-03-01T00:00:00"), Some(1_709_251_200));
        assert_eq!(parse_seconds("2024-03-01"), None);
        assert_eq!(parse_seconds("2024-0x-01 00:00:00"), None);
    }
}
