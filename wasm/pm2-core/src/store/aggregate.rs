//! Filtered endpoint aggregation shared by the wire and decoded reaggregate paths.

use super::decoded::DecodedEndpoint;
use super::{Engine, INVALID_RELHIST_KEY, PackedEntry};
use crate::normalize::NormalizeMode;
use crate::relhist::{EndpointHist, relhist_key};
use simd_core::hash_bytes;

/// Per-endpoint accumulators for one filtered aggregation pass: one cache line each.
pub(super) struct EndpointAcc {
    /// `norm_id << 3 | method`.
    key: u32,
    /// The same path's next method as index + 1, 0 at the end.
    next: u32,
    pub(super) sketch: EndpointHist,
    pub(super) count: u32,
    pub(super) sum: f64,
    pub(super) min: f32,
    pub(super) max: f32,
    pub(super) error_count: u32,
}

impl EndpointAcc {
    fn new(key: u32, next: u32) -> Self {
        Self {
            key,
            next,
            sketch: EndpointHist::new(),
            count: 0,
            sum: 0.0,
            min: f32::INFINITY,
            max: f32::NEG_INFINITY,
            error_count: 0,
        }
    }

    pub(super) fn method(&self) -> u8 {
        (self.key & 7) as u8
    }

    /// Fold one hit that passed every filter into this endpoint.
    #[inline(always)]
    fn record(&mut self, duration: f32, status: u16, hist_key: i16) {
        if hist_key != INVALID_RELHIST_KEY {
            self.sketch.accept_key(hist_key);
        }
        self.count += 1;
        self.sum += duration as f64;
        if duration < self.min {
            self.min = duration;
        }
        if duration > self.max {
            self.max = duration;
        }
        if status >= 400 {
            self.error_count += 1;
        }
    }
}

/// Endpoint accumulators in first-hit order. Each normalized path heads a list of its
/// methods in ascending order, so a lookup is one index instead of a hash probe.
pub(super) struct Slots {
    /// First accumulator of each normalized path as index + 1, 0 without a hit.
    heads: Vec<u32>,
    accs: Vec<EndpointAcc>,
}

impl Slots {
    fn new() -> Self {
        Self {
            heads: Vec::new(),
            accs: Vec::new(),
        }
    }

    /// Make room for the endpoints of norms interned since the slots were sized.
    fn fit_norms(&mut self, norm_count: usize) {
        self.heads.resize(norm_count, 0);
    }

    /// Fold one filtered hit into its endpoint.
    #[inline(always)]
    fn record(&mut self, key: u32, duration: f32, status: u16, hist_key: i16) {
        let mut before = 0;
        let mut at = self.heads[(key >> 3) as usize];
        while at != 0 {
            let acc = &mut self.accs[at as usize - 1];
            if acc.key >= key {
                if acc.key == key {
                    acc.record(duration, status, hist_key);
                    return;
                }
                break;
            }
            before = at;
            at = acc.next;
        }
        self.insert(key, before, at)
            .record(duration, status, hist_key);
    }

    /// Open the endpoint `key` between two links of its path's list.
    #[cold]
    fn insert(&mut self, key: u32, before: u32, next: u32) -> &mut EndpointAcc {
        self.accs.push(EndpointAcc::new(key, next));
        let link = self.accs.len() as u32;
        match before {
            0 => self.heads[(key >> 3) as usize] = link,
            _ => self.accs[before as usize - 1].next = link,
        }
        &mut self.accs[link as usize - 1]
    }

    /// Visit accumulators by path, then method.
    pub(super) fn for_each(&self, mut visit: impl FnMut(u32, &EndpointAcc)) {
        for (norm_id, &head) in self.heads.iter().enumerate() {
            let mut at = head;
            while at != 0 {
                let acc = &self.accs[at as usize - 1];
                visit(norm_id as u32, acc);
                at = acc.next;
            }
        }
    }

    pub(super) fn into_decoded_endpoints(
        self,
        norm_bytes: &[u8],
        norm_off: &[u32],
        norm_len: &[u16],
    ) -> Vec<DecodedEndpoint> {
        self.accs
            .into_iter()
            .map(|acc| decoded_endpoint(acc, norm_bytes, norm_off, norm_len))
            .collect()
    }
}

/// The unfiltered view of `mode`, folded while streams settle so the first reaggregate
/// only scans entries added since. Entries are only appended and norm ids only extend,
/// so folding in steps gives the same accumulators as one pass.
pub(super) struct SettledEndpoints {
    mode: usize,
    slots: Slots,
    /// Entries already folded into `slots`.
    done: usize,
}

/// One entry's filter-independent fields, shared by every summary accumulator.
#[derive(Clone, Copy)]
pub(super) struct SummaryRecord {
    pub(super) duration: f32,
    pub(super) hour: usize,
    pub(super) date_id: u16,
    pub(super) hist_key: i16,
    pub(super) is_error: bool,
    pub(super) is_slow: bool,
}

impl SummaryRecord {
    #[inline(always)]
    pub(super) fn of(entry: PackedEntry, hist_key: i16) -> Self {
        let duration = entry.duration;
        let status = entry.status();
        SummaryRecord {
            duration,
            hour: entry.hour() as usize,
            date_id: entry.date_id(),
            hist_key,
            is_error: status >= 400,
            is_slow: duration >= 3000.0,
        }
    }
}

/// Inclusive status bounds for a status family; `(0, 0)` means "no status filter".
pub(super) fn status_bounds(status_family: u8) -> (u16, u16) {
    match status_family {
        2 => (200, 299),
        3 => (300, 399),
        4 => (400, 499),
        5 => (500, 599),
        _ => (0, 0),
    }
}

impl Engine {
    /// Run the filtered scan shared by `reaggregate` and `reaggregate_decoded`.
    pub(super) fn aggregate_filtered(
        &mut self,
        mode: usize,
        status_family: u8,
        min_ms: f32,
        target_date_id: u16,
    ) -> Slots {
        let (status_min, status_max) = status_bounds(status_family);
        let filter_status = status_min != 0;
        let settled = self.settled.take().filter(|settled| {
            settled.mode == mode && !filter_status && min_ms <= 0.0 && target_date_id == 0
        });
        let (mut slots, first) = match settled {
            Some(settled) => (settled.slots, settled.done),
            None => (Slots::new(), 0),
        };
        slots.fit_norms(self.norm_count(mode));

        for (&entry, &hist_key) in self.entries[first..].iter().zip(&self.hist_keys[first..]) {
            if target_date_id != 0 && entry.date_id() != target_date_id {
                continue;
            }
            let status = entry.status();
            if filter_status && (status < status_min || status > status_max) {
                continue;
            }
            if min_ms > 0.0 && entry.duration < min_ms {
                continue;
            }
            slots.record(
                self.endpoint_key(mode, entry),
                entry.duration,
                status,
                hist_key,
            );
        }
        slots
    }

    /// Fold entries added since the last settle into the unfiltered endpoints of `mode`.
    pub(super) fn settle_endpoints(&mut self, mode: usize) {
        let mut settled = match self.settled.take() {
            Some(settled) if settled.mode == mode => settled,
            _ => SettledEndpoints {
                mode,
                slots: Slots::new(),
                done: 0,
            },
        };
        settled.slots.fit_norms(self.norm_count(mode));
        for index in settled.done..self.entries.len() {
            let entry = self.entries[index];
            settled.slots.record(
                self.endpoint_key(mode, entry),
                entry.duration,
                entry.status(),
                self.hist_keys[index],
            );
        }
        settled.done = self.entries.len();
        self.settled = Some(settled);
    }

    /// Paths of `mode`, where exact mode uses the raw path table.
    fn norm_count(&self, mode: usize) -> usize {
        if mode == NormalizeMode::Exact as usize {
            self.path_off.len()
        } else {
            self.norm_off[mode].len()
        }
    }

    /// `norm_id << 3 | method` of one entry.
    #[inline(always)]
    fn endpoint_key(&self, mode: usize, entry: PackedEntry) -> u32 {
        let norm_id = if mode == NormalizeMode::Exact as usize {
            entry.path_id
        } else {
            self.path_to_norm[mode][entry.path_id as usize]
        };
        (norm_id << 3) | entry.method() as u32
    }

    /// `0` for "all dates", else the 1-based date-table id (or `u16::MAX` when absent).
    pub(super) fn target_date_id(&self, date_filter: &[u8]) -> u16 {
        if date_filter.is_empty() {
            return 0;
        }
        self.dates
            .iter()
            .position(|date| date == date_filter)
            .map(|position| (position + 1) as u16)
            .unwrap_or(u16::MAX)
    }
}

/// One decoded endpoint with its normalized path bytes and hash.
fn decoded_endpoint(
    acc: EndpointAcc,
    norm_bytes: &[u8],
    norm_off: &[u32],
    norm_len: &[u16],
) -> DecodedEndpoint {
    let norm_id = (acc.key >> 3) as usize;
    let offset = norm_off[norm_id] as usize;
    let length = norm_len[norm_id] as usize;
    let path = norm_bytes[offset..offset + length].to_vec();
    let hash = hash_bytes(&path);
    DecodedEndpoint {
        method: acc.method(),
        hash,
        path,
        count: acc.count,
        sum: acc.sum,
        min: if acc.count > 0 { acc.min } else { 0.0 },
        max: if acc.count > 0 { acc.max } else { 0.0 },
        error_count: acc.error_count,
        sketch: acc.sketch,
    }
}

/// Compact an entry's duration bucket key onto `i16`, keeping `i16::MIN` invalid.
#[inline]
pub(super) fn compact_hist_key(duration: f32) -> i16 {
    relhist_key(duration)
        .map(|key| key.clamp((i16::MIN + 1) as i32, i16::MAX as i32) as i16)
        .unwrap_or(INVALID_RELHIST_KEY)
}
