//! The report on all loaded logs: `Pm2Result` in `src/pm2/types.ts`.

mod endpoint;
mod hours;
mod rows;

use json_core::{Columns, to_json};

use crate::cron::{self, CronRow, CronSummary};
use crate::engine::{Endpoints, Events, Overview, SAMPLES};
use crate::filters::Filters;
use crate::parse::Method;
use hours::{DaySummary, HourlyBucket, Hours};

pub use endpoint::{EndpointTimeline, endpoint_detail, endpoint_timeline};

/// Writes reports, and keeps what those have in common whatever the filters are.
#[derive(Default)]
pub struct Reporter {
    hours: Hours,
    methods: u8,
    unmatched: u32,
    events: Events,
}

/// The report without its endpoints, which are columns.
struct Head {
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
to_json!(Head {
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

impl Reporter {
    /// Adds the next logs: what their engines have, and their events in the order of the lines.
    pub fn add(&mut self, engines: Vec<Overview>, events: Vec<Events>) {
        for engine in engines {
            self.hours.add(engine.hours);
            self.methods |= engine.methods;
            self.unmatched += engine.unmatched;
        }
        for part in events {
            self.events.cron.extend(part.cron);
            self.events.unmatched.extend(part.unmatched);
        }
        self.events.unmatched.truncate(SAMPLES);
    }

    /// The report as [`Columns`]. `endpoints` are what every engine has with the same filters.
    pub fn report(&self, endpoints: &[Endpoints], filters: &Filters) -> Vec<u8> {
        let (rows, head) = pool_core::join(|| rows::merge(endpoints), || self.head(filters));
        let mut columns = Columns::after(&head);
        columns.numbers(rows.iter().map(|part| &part.numbers));
        columns.numbers(rows.iter().map(|part| &part.latency_bins));
        columns.text(rows.iter().map(|part| &part.paths));
        columns.finish()
    }

    fn head(&self, filters: &Filters) -> Head {
        let date = filters.date();
        let total = self.hours.total(date);
        let (daily_stats, all_hours) = self.hours.days();
        let day = daily_stats.iter().find(|day| Some(&*day.date) == date);
        let hourly_stats = day.map_or(all_hours, |day| day.hourly_stats.clone());
        let (cron, cron_summary) = cron::report(&self.events.cron, filters);
        let [_, _, p95_ms, _] = total.latencies.quantiles_ms();
        let mut methods: Vec<_> = Method::ALL
            .into_iter()
            .filter(|&(method, _)| self.methods & 1 << method as u8 != 0)
            .map(|(_, name)| name)
            .collect();
        methods.sort_unstable();
        let samples = self.events.unmatched.iter();
        Head {
            cron,
            summary: LogSummary {
                matched: total.count,
                // An unread line has no date.
                unmatched: if date.is_none() { self.unmatched } else { 0 },
                max: total.max,
                avg: total.average(),
                p95_ms,
                errors: total.errors,
                slow: total.slow,
            },
            cron_summary,
            hourly_stats,
            methods,
            unmatched_sample: samples
                .map(|line| String::from_utf8_lossy(line).into_owned())
                .collect(),
            unmatched_count: self.unmatched,
            dates: daily_stats.iter().map(|day| day.date.clone()).collect(),
            daily_stats,
        }
    }
}
