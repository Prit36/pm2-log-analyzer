//! The requests that pass the filters, by endpoint.

use request_core::{Latencies, NormalizeMode, StatusFamily};
use wire_core::wire;

use super::paths::Paths;
use super::{Engine, Entry};
use crate::filters::Filters;
use crate::totals::NO_LATENCY;

/// The endpoints of one engine.
#[derive(Default)]
pub struct Endpoints {
    rows: Vec<EndpointRow>,
    /// The paths of all rows, one after the other.
    paths: String,
    /// The latency buckets of all rows, one after the other.
    buckets: Vec<(i16, u32)>,
}

#[derive(Clone, Copy)]
pub(crate) struct EndpointRow {
    pub method: u8,
    path_end: u32,
    buckets_end: u32,
    pub count: u32,
    pub errors: u32,
    pub sum: f64,
    pub min: f32,
    pub max: f32,
}

wire! {
    Endpoints { rows, paths, buckets }
    EndpointRow { method, path_end, buckets_end, count, errors, sum, min, max }
}

impl Endpoints {
    /// Every row with its path and its latency buckets, those in ascending order.
    pub(crate) fn iter(&self) -> impl Iterator<Item = (&EndpointRow, &str, &[(i16, u32)])> {
        let (mut path, mut buckets) = (0, 0);
        self.rows.iter().map(move |row| {
            let (path_end, buckets_end) = (row.path_end as usize, row.buckets_end as usize);
            let item = (
                row,
                &self.paths[path..path_end],
                &self.buckets[buckets..buckets_end],
            );
            (path, buckets) = (path_end, buckets_end);
            item
        })
    }

    fn of(slots: &Slots, paths: &Paths) -> Self {
        let mut endpoints = Self {
            rows: Vec::with_capacity(slots.endpoints.len()),
            ..Self::default()
        };
        slots.for_each(|path, endpoint| {
            // Two paths that only differ in broken characters become one in the report.
            let path = String::from_utf8_lossy(paths.get(path));
            endpoints.paths.push_str(&path);
            endpoint.latencies.append_buckets(&mut endpoints.buckets);
            endpoints.rows.push(EndpointRow {
                method: endpoint.method(),
                path_end: endpoints.paths.len() as u32,
                buckets_end: endpoints.buckets.len() as u32,
                count: endpoint.count,
                errors: endpoint.errors,
                sum: endpoint.sum,
                min: endpoint.min,
                max: endpoint.max,
            });
        });
        endpoints
    }
}

/// One endpoint while requests are counted: a cache line each.
struct Endpoint {
    /// `path << 3 | method`
    key: u32,
    /// The same path's next method as index + 1, 0 at the end.
    next: u32,
    latencies: Latencies,
    count: u32,
    sum: f64,
    min: f32,
    max: f32,
    errors: u32,
}

impl Endpoint {
    fn new(key: u32, next: u32) -> Self {
        Self {
            key,
            next,
            latencies: Latencies::default(),
            count: 0,
            sum: 0.0,
            min: f32::INFINITY,
            max: 0.0,
            errors: 0,
        }
    }

    fn method(&self) -> u8 {
        (self.key & 7) as u8
    }

    #[inline(always)]
    fn add(&mut self, entry: Entry, latency_key: i16) {
        if latency_key != NO_LATENCY {
            self.latencies.add(latency_key, 1);
        }
        self.count += 1;
        self.sum += f64::from(entry.duration);
        // Faster on Wasm than `f32::min` and `max`.
        if entry.duration < self.min {
            self.min = entry.duration;
        }
        if entry.duration > self.max {
            self.max = entry.duration;
        }
        self.errors += u32::from(entry.status() >= 400);
    }
}

/// Endpoints in the order of their first request. Each path heads a list of its methods in
/// ascending order, so a lookup is one index instead of a hash probe.
#[derive(Default)]
struct Slots {
    /// First endpoint of each path as index + 1, 0 without a request.
    heads: Vec<u32>,
    endpoints: Vec<Endpoint>,
}

impl Slots {
    #[inline(always)]
    fn add(&mut self, path: u32, entry: Entry, latency_key: i16) {
        let key = path << 3 | u32::from(entry.method());
        let mut before = 0;
        let mut at = self.heads[path as usize];
        while at != 0 {
            let endpoint = &mut self.endpoints[at as usize - 1];
            if endpoint.key >= key {
                if endpoint.key == key {
                    endpoint.add(entry, latency_key);
                    return;
                }
                break;
            }
            before = at;
            at = endpoint.next;
        }
        self.insert(key, before, at).add(entry, latency_key);
    }

    /// Opens the endpoint `key` between two links of its path's list.
    #[cold]
    fn insert(&mut self, key: u32, before: u32, next: u32) -> &mut Endpoint {
        self.endpoints.push(Endpoint::new(key, next));
        let link = self.endpoints.len() as u32;
        match before {
            0 => self.heads[(key >> 3) as usize] = link,
            _ => self.endpoints[before as usize - 1].next = link,
        }
        &mut self.endpoints[link as usize - 1]
    }

    /// Visits endpoints by path, then method.
    fn for_each(&self, mut visit: impl FnMut(u32, &Endpoint)) {
        for (path, &head) in (0..).zip(&self.heads) {
            let mut at = head;
            while at != 0 {
                let endpoint = &self.endpoints[at as usize - 1];
                visit(path, endpoint);
                at = endpoint.next;
            }
        }
    }
}

/// The endpoints without filters, counted while the logs were still read. Entries are only added
/// and path ids only extend, so counting in steps gives the same as one pass.
pub(super) struct Settled {
    mode: NormalizeMode,
    slots: Slots,
    /// Entries that are counted.
    done: usize,
}

/// Which entries to count.
#[derive(Clone, Copy, PartialEq)]
pub(super) struct Selection {
    statuses: StatusFamily,
    min_ms: f32,
    /// 0 for all.
    date: u16,
}

impl Selection {
    const ALL: Self = Self {
        statuses: StatusFamily::ALL,
        min_ms: 0.0,
        date: 0,
    };

    #[inline(always)]
    pub fn has(&self, entry: Entry) -> bool {
        (self.date == 0 || entry.date() == self.date)
            && self.statuses.has(entry.status())
            && entry.duration >= self.min_ms
    }
}

impl Engine {
    pub(super) fn selection(&self, filters: &Filters) -> Selection {
        let date = filters.date().map_or(0, |date| {
            let known = self.dates.iter().position(|known| known == date.as_bytes());
            // No entry has the last id.
            known.map_or(u16::MAX, |index| index as u16 + 1)
        });
        Selection {
            statuses: filters.status_family,
            min_ms: filters.min_ms.max(0.0),
            date,
        }
    }

    /// The requests that pass the filters, by endpoint.
    pub fn endpoints(&mut self, filters: &Filters) -> Endpoints {
        let mode = filters.normalize_mode;
        self.count_hours();
        self.normalize(mode);
        let selection = self.selection(filters);
        // They are only worth their memory for the first report.
        let settled = self.settled.take();
        let settled = settled.filter(|known| known.mode == mode && selection == Selection::ALL);
        let (mut slots, done) = settled.map_or_else(Default::default, |it| (it.slots, it.done));
        self.count_endpoints(&mut slots, done, mode, selection);
        Endpoints::of(&slots, self.shown_paths(mode))
    }

    /// Counts the entries since the last call for the first report.
    pub(super) fn settle_endpoints(&mut self) {
        let mode = self.mode;
        self.normalize(mode);
        let settled = self.settled.take().filter(|known| known.mode == mode);
        let mut settled = settled.unwrap_or_else(|| Settled {
            mode,
            slots: Slots::default(),
            done: 0,
        });
        self.count_endpoints(&mut settled.slots, settled.done, mode, Selection::ALL);
        settled.done = self.entries.len();
        self.settled = Some(settled);
    }

    /// Adds the selected entries from `first` on to `slots`.
    fn count_endpoints(
        &self,
        slots: &mut Slots,
        first: usize,
        mode: NormalizeMode,
        selection: Selection,
    ) {
        slots.heads.resize(self.shown_paths(mode).len(), 0);
        let ids = self.shown_ids(mode);
        let entries = self.entries[first..]
            .iter()
            .zip(&self.latency_keys[first..]);
        for (&entry, &latency_key) in entries {
            if selection.has(entry) {
                let path = ids.map_or(entry.path, |ids| ids[entry.path as usize]);
                slots.add(path, entry, latency_key);
            }
        }
    }
}
