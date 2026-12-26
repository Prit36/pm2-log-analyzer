//! What is asked about one endpoint.

use simd_core::HashMap;
use wire_core::wire;

use super::endpoints::Selection;
use super::{Engine, Entry, HOURS_PER_DATE, date_of};
use crate::filters::EndpointQuery;
use crate::parse::Method;
use crate::totals::{Date, Hour, Totals};

/// One endpoint's requests by status and by exact path, both in the order of their first request.
#[derive(Default)]
pub struct EndpointDetail {
    pub(crate) statuses: Vec<StatusTotals>,
    pub(crate) paths: Vec<PathTotals>,
    /// The paths, one after the other.
    pub(crate) text: String,
}

#[derive(Clone)]
pub(crate) struct StatusTotals {
    pub status: u16,
    pub min: f32,
    pub totals: Totals,
}

pub(crate) struct PathTotals {
    /// Where the path ends in [`EndpointDetail::text`].
    pub end: u32,
    pub count: u32,
    pub client_errors: u32,
    pub server_errors: u32,
    pub sum: f64,
    pub min: f32,
    pub max: f32,
    /// `YYYYMMDD * 32 + hour` of the earliest and latest request with a date, 0 without one.
    pub first: u32,
    pub last: u32,
}

wire! {
    EndpointDetail { statuses, paths, text }
    StatusTotals { status, min, totals }
    PathTotals { end, count, client_errors, server_errors, sum, min, max, first, last }
}

impl StatusTotals {
    fn new(status: u16) -> Self {
        Self {
            status,
            min: f32::INFINITY,
            totals: Totals::default(),
        }
    }

    pub fn merge(&mut self, other: &Self) {
        self.min = self.min.min(other.min);
        self.totals.merge(&other.totals);
    }
}

impl PathTotals {
    pub fn new() -> Self {
        Self {
            end: 0,
            count: 0,
            client_errors: 0,
            server_errors: 0,
            sum: 0.0,
            min: f32::INFINITY,
            max: 0.0,
            first: 0,
            last: 0,
        }
    }

    fn add(&mut self, entry: Entry, seen: u32) {
        let status = entry.status();
        self.count += 1;
        self.client_errors += u32::from((400..500).contains(&status));
        self.server_errors += u32::from(status >= 500);
        self.sum += f64::from(entry.duration);
        self.min = self.min.min(entry.duration);
        self.max = self.max.max(entry.duration);
        self.saw(seen, seen);
    }

    pub fn merge(&mut self, other: &Self) {
        self.count += other.count;
        self.client_errors += other.client_errors;
        self.server_errors += other.server_errors;
        self.sum += other.sum;
        self.min = self.min.min(other.min);
        self.max = self.max.max(other.max);
        self.saw(other.first, other.last);
    }

    fn saw(&mut self, first: u32, last: u32) {
        if first > 0 && (self.first == 0 || first < self.first) {
            self.first = first;
        }
        self.last = self.last.max(last);
    }
}

/// `YYYYMMDD` of a date, whose digits the parser checked.
fn day_number(date: &Date) -> u32 {
    let digits = date.iter().filter(|&&byte| byte != b'-');
    digits.fold(0, |number, digit| number * 10 + u32::from(digit - b'0'))
}

/// The requests of one endpoint.
struct Focus {
    method: Method,
    selection: Selection,
    /// The logged paths that show as the endpoint's, as bits: they fit in a CPU cache, which the
    /// ids of the paths may not.
    paths: Vec<u64>,
}

impl Focus {
    #[inline(always)]
    fn has(&self, entry: Entry) -> bool {
        // The path rejects almost every entry, so the branch predicts well.
        self.paths[(entry.path >> 6) as usize] & 1 << (entry.path & 63) != 0
            && entry.method() == self.method as u8
            && self.selection.has(entry)
    }
}

impl Engine {
    /// `None` if no path shows as the endpoint's.
    fn focus(&mut self, query: &EndpointQuery) -> Option<Focus> {
        let mode = query.filters.normalize_mode;
        self.normalize(mode);
        let shown = self.shown_paths(mode).find(query.path.as_bytes())?;
        let mut paths = vec![0; self.paths.all().len().div_ceil(64)];
        let mut add = |path: usize| paths[path >> 6] |= 1 << (path & 63);
        match self.shown_ids(mode) {
            None => add(shown as usize),
            Some(ids) => (0..)
                .zip(ids)
                .filter(|&(_, &id)| id == shown)
                .for_each(|(path, _)| add(path)),
        }
        Some(Focus {
            method: query.method,
            selection: self.selection(&query.filters),
            paths,
        })
    }

    /// The filtered requests of an endpoint, by hour.
    pub fn endpoint_hours(&mut self, query: &EndpointQuery) -> Vec<Hour> {
        self.count_hours();
        let Some(focus) = self.focus(query) else {
            return Vec::new();
        };
        let mut hours: Vec<Hour> = Vec::new();
        // Position + 1 in `hours`.
        let mut index = vec![0u32; (self.dates.len() + 1) * HOURS_PER_DATE];
        for (&entry, &latency_key) in self.entries.iter().zip(&self.latency_keys) {
            if !focus.has(entry) {
                continue;
            }
            let position = &mut index[entry.hour_slot()];
            if *position == 0 {
                hours.push(Hour {
                    date: date_of(&self.dates, entry.date()),
                    hour: entry.hour(),
                    totals: Totals::default(),
                });
                *position = hours.len() as u32;
            }
            let totals = &mut hours[*position as usize - 1].totals;
            totals.add(entry.status(), entry.duration, latency_key);
        }
        hours
    }

    /// The filtered requests of an endpoint, by status and exact path.
    pub fn endpoint_detail(&mut self, query: &EndpointQuery) -> EndpointDetail {
        self.count_hours();
        let mut detail = EndpointDetail::default();
        let Some(focus) = self.focus(query) else {
            return detail;
        };
        // Day numbers compare across engines, date ids do not.
        let days: Vec<u32> = std::iter::once(0)
            .chain(self.dates.iter().map(day_number))
            .collect();
        // Positions + 1.
        let mut status_index = vec![0u16; 1 << 10];
        let mut path_index: HashMap<u32, u32> = HashMap::default();
        let mut paths = Vec::new();
        for (&entry, &latency_key) in self.entries.iter().zip(&self.latency_keys) {
            if !focus.has(entry) {
                continue;
            }
            let position = &mut status_index[usize::from(entry.status())];
            if *position == 0 {
                detail.statuses.push(StatusTotals::new(entry.status()));
                *position = detail.statuses.len() as u16;
            }
            let status = &mut detail.statuses[usize::from(*position) - 1];
            status.min = status.min.min(entry.duration);
            let totals = &mut status.totals;
            totals.add(entry.status(), entry.duration, latency_key);

            let position = path_index.entry(entry.path).or_insert_with(|| {
                detail.paths.push(PathTotals::new());
                paths.push(entry.path);
                paths.len() as u32
            });
            let seen = match days[usize::from(entry.date())] {
                0 => 0,
                day => day * HOURS_PER_DATE as u32 + u32::from(entry.hour()),
            };
            detail.paths[*position as usize - 1].add(entry, seen);
        }
        for (totals, path) in detail.paths.iter_mut().zip(paths) {
            let path = String::from_utf8_lossy(self.paths.all().get(path));
            detail.text.push_str(&path);
            totals.end = detail.text.len() as u32;
        }
        detail
    }
}
