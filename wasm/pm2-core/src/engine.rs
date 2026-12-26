//! The requests of a part of the loaded logs, in columns.

mod endpoints;
mod ingest;
mod paths;
mod query;

use request_core::{NormalizeMode, latency_key};
use simd_core::CutLine;
use wire_core::wire;

use crate::cron::CronEvent;
use crate::totals::{Date, Hour, NO_LATENCY, Totals};
use endpoints::Settled;
use paths::{LoggedPaths, NormalizedPaths, Paths};

pub(crate) use endpoints::EndpointRow;
pub use endpoints::Endpoints;
pub(crate) use ingest::SAMPLES;
pub use query::EndpointDetail;
pub(crate) use query::{PathTotals, StatusTotals};

/// Hour slots per date. Hours above 23 never come from a valid timestamp, but day totals
/// count every request.
const HOURS_PER_DATE: usize = 32;

/// One request.
#[repr(C)]
#[derive(Clone, Copy)]
struct Entry {
    path: u32,
    duration: f32,
    /// status:10, method:3, hour:5, date:14
    meta: u32,
}

impl Entry {
    #[inline(always)]
    fn new(path: u32, duration: f32, status: u16, method: u8, hour: u8, date: u16) -> Self {
        let meta = u32::from(status.min(0x3FF))
            | u32::from(method) << 10
            | u32::from(hour.min(31)) << 13
            | u32::from(date & 0x3FFF) << 18;
        Self {
            path,
            duration,
            meta,
        }
    }

    #[inline(always)]
    fn status(self) -> u16 {
        (self.meta & 0x3FF) as u16
    }

    #[inline(always)]
    fn method(self) -> u8 {
        ((self.meta >> 10) & 0x7) as u8
    }

    #[inline(always)]
    fn hour(self) -> u8 {
        ((self.meta >> 13) & 0x1F) as u8
    }

    /// 1-based position in `Engine::dates`, 0 without a date.
    #[inline(always)]
    fn date(self) -> u16 {
        (self.meta >> 18) as u16
    }

    /// `date * HOURS_PER_DATE + hour`
    #[inline(always)]
    fn hour_slot(self) -> usize {
        (self.meta >> 13) as usize
    }
}

/// What a part of a log says in the order of its lines.
#[derive(Default)]
pub struct Events {
    pub cron: Vec<CronEvent>,
    /// The first lines that nothing could be made of, cut to a readable length.
    pub unmatched: Vec<Vec<u8>>,
}
wire!(Events { cron, unmatched });

/// What an engine's requests add up to, whatever the filters are.
#[derive(Default)]
pub struct Overview {
    pub hours: Vec<Hour>,
    /// A bit for each `Method` that was seen.
    pub methods: u8,
    pub unmatched: u32,
}
wire!(Overview {
    hours,
    methods,
    unmatched
});

/// Parses logs, one after the other, and answers questions about their requests.
#[derive(Default)]
pub struct Engine {
    cut_line: CutLine,
    /// Bytes fed since the last `settle`.
    unsettled: usize,
    /// The normalize mode of the first report.
    mode: NormalizeMode,

    entries: Vec<Entry>,
    paths: LoggedPaths,
    /// With their queries stripped, and with their ids collapsed.
    normalized: [NormalizedPaths; 2],
    dates: Vec<Date>,
    last_hour: ingest::LastHour,
    methods: u8,
    unmatched: u32,
    events: Events,

    /// Latency buckets of the entries that `hours` counts already. They save a logarithm per
    /// request and filter.
    latency_keys: Vec<i16>,
    hours: Vec<Hour>,
    /// Position + 1 in `hours` by [`Entry::hour_slot`], 0 for none yet.
    hour_index: Vec<u32>,
    settled: Option<Settled>,
}

impl Engine {
    /// Gets ready for about `bytes` of log, and for a first report with this mode.
    pub fn expect(&mut self, bytes: usize, mode: NormalizeMode) {
        self.mode = mode;
        // Logs have about one request per 276 bytes. An entry is small, but moving many of them
        // to a larger buffer leaves a hole in the memory of a Wasm core.
        self.entries.reserve((bytes / 256).min(1 << 20));
    }

    /// Does what the first report needs for the lines so far. Called now and then, this work is
    /// done while the rest of the logs is still read, and with its data in the CPU's caches.
    fn settle(&mut self) {
        self.unsettled = 0;
        self.count_hours();
        self.settle_endpoints();
    }

    /// Adds the entries since the last call to their hours.
    fn count_hours(&mut self) {
        let first = self.latency_keys.len();
        self.latency_keys.reserve(self.entries.len() - first);
        self.hour_index
            .resize((self.dates.len() + 1) * HOURS_PER_DATE, 0);
        // Neighbouring lines share their hour, so a whole run goes to one.
        for run in self.entries[first..].chunk_by(|a, b| a.hour_slot() == b.hour_slot()) {
            let position = &mut self.hour_index[run[0].hour_slot()];
            if *position == 0 {
                self.hours.push(Hour {
                    date: date_of(&self.dates, run[0].date()),
                    hour: run[0].hour(),
                    totals: Totals::default(),
                });
                *position = self.hours.len() as u32;
            }
            let totals = &mut self.hours[*position as usize - 1].totals;
            for entry in run {
                let key = latency_key(entry.duration).unwrap_or(NO_LATENCY);
                self.latency_keys.push(key);
                totals.add(entry.status(), entry.duration, key);
            }
        }
    }

    pub fn overview(&mut self) -> Overview {
        self.count_hours();
        Overview {
            hours: self.hours.clone(),
            methods: self.methods,
            unmatched: self.unmatched,
        }
    }

    /// Takes the cron events and unread lines since the last call. Only the caller knows where
    /// their part of a log belongs.
    pub fn take_events(&mut self) -> Events {
        std::mem::take(&mut self.events)
    }

    /// The paths as `mode` shows them.
    fn shown_paths(&self, mode: NormalizeMode) -> &Paths {
        match mode {
            NormalizeMode::Exact => self.paths.all(),
            NormalizeMode::StripQuery => &self.normalized[0].paths,
            NormalizeMode::CollapseIds => &self.normalized[1].paths,
        }
    }

    /// For each path, its id in [`Self::shown_paths`]; `None` if it is the same.
    fn shown_ids(&self, mode: NormalizeMode) -> Option<&[u32]> {
        match mode {
            NormalizeMode::Exact => None,
            NormalizeMode::StripQuery => Some(&self.normalized[0].ids),
            NormalizeMode::CollapseIds => Some(&self.normalized[1].ids),
        }
    }

    /// Normalizes the paths that `mode` does not know yet.
    fn normalize(&mut self, mode: NormalizeMode) {
        match mode {
            NormalizeMode::Exact => {}
            NormalizeMode::StripQuery => self.normalized[0].extend(self.paths.all(), mode),
            NormalizeMode::CollapseIds => self.normalized[1].extend(self.paths.all(), mode),
        }
    }
}

fn date_of(dates: &[Date], id: u16) -> Option<Date> {
    let index = usize::from(id).checked_sub(1)?;
    dates.get(index).copied()
}
