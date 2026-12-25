//! Persistent per-shard columnar store + reaggregation.

pub use decoded::{
    DecodedEndpoint, DecodedPartial, DecodedSummary, decode_pm2_partial, merge_decoded_partials,
    merge_two_decoded,
};
pub use timeline::{
    EndpointDetail, PathStat, StatusStat, TimelineBucket, encode_detail, encode_timeline,
};
pub use wire::{
    encode_cron_vec, encode_daily_vec, encode_dates_vec, encode_hourly_vec, encode_unmatched_vec,
    merge_pm2_columns, merge_pm2_partials,
};

mod aggregate;
mod decoded;
mod ingest;
mod paths;
mod timeline;
mod wire;

use crate::normalize::NormalizeMode;
use crate::relhist::RelHist;
use aggregate::{SettledEndpoints, SummaryRecord, compact_hist_key};
use simd_core::{HashSet, hash_bytes};
use std::hash::{Hash, Hasher};
use wire::PartialWire;

pub(super) const LINE_EXTEND: usize = 256 * 1024;
pub(super) const INVALID_RELHIST_KEY: i16 = i16::MIN;
/// Reusable ingest window. Keeps Wasm peak memory bounded.
pub const INGEST_CAP: usize = 32 * 1024 * 1024;
/// Direct-mapped path cache size; the fingerprint makes hits verification-free.
pub(super) const PATH_CACHE_SLOTS: usize = 8192;
pub(super) const HOUR_STAMP_LEN: usize = 13;
/// Hour slots per date. Hours above 23 never come from a valid timestamp, but day totals
/// count every hit.
pub(super) const HOURS_PER_DATE: usize = 32;
/// Hour and date id of a request without a timestamp.
pub(super) const UNDATED: (u8, u16) = (u8::MAX, 0);
pub(super) const UNMATCHED_SAMPLE_LIMIT: usize = 40;
pub(super) const UNMATCHED_SAMPLE_LEN: usize = 500;

/// Path-table entry. Equal to any other with the same 96-bit fingerprint (hash + length +
/// head), so a probe never has to touch the path arena.
#[derive(Clone, Copy, Debug)]
pub(super) struct PathSlot {
    pub(super) hash: u64,
    pub(super) id: u32,
    pub(super) len: u16,
    head: u16,
}

impl PathSlot {
    /// Of no path.
    pub(super) const EMPTY: Self = Self {
        hash: 0,
        id: u32::MAX,
        len: 0,
        head: 0,
    };

    #[inline(always)]
    pub(super) fn new(path: &[u8], id: u32) -> Self {
        let byte = |index| path.get(index).copied().unwrap_or(0);
        Self {
            hash: hash_bytes(path),
            id,
            len: path.len() as u16,
            head: u16::from_le_bytes([byte(0), byte(1)]),
        }
    }
}

impl PartialEq for PathSlot {
    #[inline(always)]
    fn eq(&self, other: &Self) -> bool {
        self.hash == other.hash && self.len == other.len && self.head == other.head
    }
}

impl Eq for PathSlot {}

impl Hash for PathSlot {
    #[inline(always)]
    fn hash<H: Hasher>(&self, state: &mut H) {
        state.write_u64(self.hash);
    }
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
pub struct PackedEntry {
    pub path_id: u32,
    pub duration: f32,
    pub meta: u32, // status:10, method:3, hour:5, date_id:14
}

impl PackedEntry {
    #[inline(always)]
    pub fn new(
        path_id: u32,
        duration: f32,
        status: u16,
        method: u8,
        hour: u8,
        date_id: u16,
    ) -> Self {
        let meta = (status.min(0x3FF) as u32)
            | ((method as u32) << 10)
            | (((hour.min(31)) as u32) << 13)
            | (((date_id & 0x3FFF) as u32) << 18);
        Self {
            path_id,
            duration,
            meta,
        }
    }

    #[inline(always)]
    pub fn status(self) -> u16 {
        (self.meta & 0x3FF) as u16
    }

    #[inline(always)]
    pub fn method(self) -> u8 {
        ((self.meta >> 10) & 0x7) as u8
    }

    #[inline(always)]
    pub fn hour(self) -> u8 {
        ((self.meta >> 13) & 0x1F) as u8
    }

    #[inline(always)]
    pub fn date_id(self) -> u16 {
        ((self.meta >> 18) & 0x3FFF) as u16
    }

    /// `date_id * HOURS_PER_DATE + hour`.
    #[inline(always)]
    fn hour_slot(self) -> u32 {
        self.meta >> 13
    }
}

#[derive(Clone, Debug)]
pub struct CronEv {
    pub event: u8,
    pub name: Vec<u8>,
    pub ts: Option<Vec<u8>>,
    pub duration_ms: Option<f32>,
}

#[derive(Clone, Debug)]
pub struct HourlyAcc {
    pub count: u32,
    pub error_count: u32,
    pub sum: f64,
    pub max: f32,
    pub sketch: RelHist,
}

impl HourlyAcc {
    pub fn new() -> Self {
        Self {
            count: 0,
            error_count: 0,
            sum: 0.0,
            max: 0.0,
            sketch: RelHist::new(),
        }
    }

    pub fn merge(&mut self, other: &HourlyAcc) {
        self.count += other.count;
        self.error_count += other.error_count;
        self.sum += other.sum;
        if other.max > self.max {
            self.max = other.max;
        }
        self.sketch.merge(&other.sketch);
    }

    /// Fold one parsed entry into this hour-of-day bucket.
    fn record(&mut self, record: &SummaryRecord) {
        self.count += 1;
        self.sum += record.duration as f64;
        if record.duration > self.max {
            self.max = record.duration;
        }
        if record.is_error {
            self.error_count += 1;
        }
        if record.hist_key != INVALID_RELHIST_KEY {
            self.sketch.accept_key(record.hist_key as i32);
        }
    }
}

impl Default for HourlyAcc {
    fn default() -> Self {
        Self::new()
    }
}

/// Requests of one hour of one date, which every total is merged from.
pub struct HourCell {
    /// 1-based position in [`Engine::dates`], 0 without a date.
    pub date_id: u16,
    pub hour: u8,
    pub slow_count: u32,
    pub acc: HourlyAcc,
}

impl HourCell {
    fn record(&mut self, record: &SummaryRecord) {
        self.slow_count += record.is_slow as u32;
        self.acc.record(record);
    }
}

#[derive(Clone, Debug)]
pub struct DailyAcc {
    pub date: [u8; 10],
    pub count: u32,
    pub error_count: u32,
    pub slow_count: u32,
    pub sum: f64,
    pub max: f32,
    pub sketch: RelHist,
    pub hourly: [HourlyAcc; 24],
}

impl DailyAcc {
    pub fn new(date: [u8; 10]) -> Self {
        Self {
            date,
            count: 0,
            error_count: 0,
            slow_count: 0,
            sum: 0.0,
            max: 0.0,
            sketch: RelHist::new(),
            hourly: std::array::from_fn(|_| HourlyAcc::new()),
        }
    }

    /// Add one of this day's hours.
    pub fn absorb(&mut self, cell: &HourCell) {
        self.count += cell.acc.count;
        self.error_count += cell.acc.error_count;
        self.slow_count += cell.slow_count;
        self.sum += cell.acc.sum;
        if cell.acc.max > self.max {
            self.max = cell.acc.max;
        }
        self.sketch.merge(&cell.acc.sketch);
        if let Some(hour) = self.hourly.get_mut(cell.hour as usize) {
            hour.merge(&cell.acc);
        }
    }
}

/// Parse position of one open stream: a byte range of one file. Several streams can be
/// open at once; their lines land in the same columns, while cron events and unmatched
/// samples stay per stream so the caller can order them by file.
#[derive(Default)]
pub(super) struct StreamCursor {
    id: u32,
    shard_start: u64,
    shard_end: u64,
    file_size: u64,
    skip_partial: bool,
    carry: Vec<u8>,
    carry_abs: u64,
    cron_events: Vec<CronEv>,
    unmatched_sample: Vec<Vec<u8>>,
}

pub struct Engine {
    pub(super) ingest: Vec<u8>,
    pub(super) carry: Vec<u8>,
    /// Absolute file offset of carry[0], if carry non-empty.
    pub(super) carry_abs: u64,

    pub(super) path_bytes: Vec<u8>,
    pub(super) path_off: Vec<u32>,
    pub(super) path_len: Vec<u16>,
    pub(super) path_table: HashSet<PathSlot>,

    pub(super) entries: Vec<PackedEntry>,
    /// Cached RelHist bucket keys; avoids recomputing duration.ln() on each filter pass.
    pub(super) hist_keys: Vec<i16>,

    pub(super) dates: Vec<[u8; 10]>,
    /// `YYYY-MM-DDTHH` of the last dated request, with the hour and date id it stands for.
    pub(super) last_hour_stamp: [u8; HOUR_STAMP_LEN],
    pub(super) last_hour: (u8, u16),

    pub(super) unmatched_count: u32,
    pub(super) unmatched_sample: Vec<Vec<u8>>,
    pub(super) cron_events: Vec<CronEv>,
    pub(super) methods_mask: u8,

    pub(super) norm_bytes: [Vec<u8>; 3],
    pub(super) norm_off: [Vec<u32>; 3],
    pub(super) norm_len: [Vec<u16>; 3],
    pub(super) norm_table: [HashSet<PathSlot>; 3],
    pub(super) path_to_norm: [Vec<u32>; 3],
    pub(super) mode_ready: [bool; 3],

    hours: Vec<HourCell>,
    /// Position + 1 in `hours` by [`PackedEntry::hour_slot`], 0 for none yet.
    hour_index: Vec<u32>,

    pub(super) shard_start: u64,
    pub(super) shard_end: u64,
    pub(super) file_size: u64,
    pub(super) skip_partial: bool,
    parsing: bool,
    pub(super) last_path_id: Option<u32>,
    pub(super) path_cache: [PathSlot; PATH_CACHE_SLOTS],
    pub(super) streams: Vec<StreamCursor>,
    /// Default-view endpoints folded by `settle_streams`, taken by the next reaggregate.
    settled: Option<SettledEndpoints>,
}

impl Engine {
    pub fn new() -> Self {
        Self {
            ingest: Vec::new(),
            carry: Vec::new(),
            carry_abs: 0,
            path_bytes: Vec::new(),
            path_off: Vec::new(),
            path_len: Vec::new(),
            path_table: HashSet::default(),
            entries: Vec::new(),
            hist_keys: Vec::new(),
            dates: Vec::new(),
            last_hour_stamp: [0; HOUR_STAMP_LEN],
            last_hour: UNDATED,
            unmatched_count: 0,
            unmatched_sample: Vec::new(),
            cron_events: Vec::new(),
            methods_mask: 0,
            norm_bytes: [Vec::new(), Vec::new(), Vec::new()],
            norm_off: [Vec::new(), Vec::new(), Vec::new()],
            norm_len: [Vec::new(), Vec::new(), Vec::new()],
            norm_table: Default::default(),
            path_to_norm: [Vec::new(), Vec::new(), Vec::new()],
            mode_ready: [false; 3],
            hours: Vec::new(),
            hour_index: Vec::new(),
            shard_start: 0,
            shard_end: 0,
            file_size: 0,
            skip_partial: false,
            parsing: false,
            last_path_id: None,
            path_cache: [PathSlot::EMPTY; PATH_CACHE_SLOTS],
            streams: Vec::new(),
            settled: None,
        }
    }

    pub fn clear(&mut self) {
        *self = Self::new();
    }

    pub fn hit_count(&self) -> usize {
        self.entries.len()
    }

    pub fn unmatched_count(&self) -> u32 {
        self.unmatched_count
    }

    pub fn path_count(&self) -> usize {
        self.path_off.len()
    }

    pub fn methods_mask(&self) -> u8 {
        self.methods_mask
    }

    /// Every hour that has requests, in order of appearance.
    pub fn hours(&self) -> &[HourCell] {
        &self.hours
    }

    pub fn dates(&self) -> &[[u8; 10]] {
        &self.dates
    }

    pub fn cron_events(&self) -> &[CronEv] {
        &self.cron_events
    }

    pub fn unmatched_sample(&self) -> &[Vec<u8>] {
        &self.unmatched_sample
    }

    /// Fold entries added since the last call into their hours.
    pub(super) fn accumulate_summary(&mut self) {
        let first = self.hist_keys.len();
        self.hist_keys.reserve(self.entries.len() - first);
        self.hour_index
            .resize((self.dates.len() + 1) * HOURS_PER_DATE, 0);
        // Neighbouring lines share their hour, so a whole run goes to one cell.
        for run in self.entries[first..].chunk_by(|a, b| a.hour_slot() == b.hour_slot()) {
            let entry = run[0];
            let position = &mut self.hour_index[entry.hour_slot() as usize];
            if *position == 0 {
                self.hours.push(HourCell {
                    date_id: entry.date_id(),
                    hour: entry.hour(),
                    slow_count: 0,
                    acc: HourlyAcc::new(),
                });
                *position = self.hours.len() as u32;
            }
            let cell = &mut self.hours[*position as usize - 1];
            for &entry in run {
                let record = SummaryRecord::of(entry, compact_hist_key(entry.duration));
                self.hist_keys.push(record.hist_key);
                cell.record(&record);
            }
        }
    }

    /// Request count and totals of one date, or of every date for id 0.
    fn summarize(&self, date_id: u16) -> (u32, DecodedSummary) {
        let mut slow = 0;
        let mut total = HourlyAcc::new();
        for cell in &self.hours {
            if date_id == 0 || cell.date_id == date_id {
                slow += cell.slow_count;
                total.merge(&cell.acc);
            }
        }
        let summary = DecodedSummary {
            sum: total.sum,
            max: total.max,
            errors: total.error_count,
            slow,
            sketch: total.sketch,
        };
        (total.count, summary)
    }

    /// Encode filter-independent hour-of-day request statistics.
    pub fn hourly_wire(&self) -> Vec<u8> {
        let mut hours: [HourlyAcc; 24] = std::array::from_fn(|_| HourlyAcc::new());
        for cell in &self.hours {
            if let Some(hour) = hours.get_mut(cell.hour as usize) {
                hour.merge(&cell.acc);
            }
        }
        encode_hourly_vec(&hours)
    }

    /// Encode list of unique dates seen in logs.
    pub fn dates_wire(&self) -> Vec<u8> {
        encode_dates_vec(&self.dates)
    }

    /// Encode daily summary stats and per-date hourly breakdown.
    pub fn daily_wire(&self) -> Vec<u8> {
        let mut days: Vec<DailyAcc> = self.dates.iter().copied().map(DailyAcc::new).collect();
        for cell in self.hours.iter().filter(|cell| cell.date_id > 0) {
            days[cell.date_id as usize - 1].absorb(cell);
        }
        encode_daily_vec(&days)
    }

    /// The path arena that carries `mode`'s normalized paths.
    fn norm_arena(&self, mode: usize) -> (&[u8], &[u32], &[u16]) {
        if mode == NormalizeMode::Exact as usize {
            (&self.path_bytes, &self.path_off, &self.path_len)
        } else {
            (
                &self.norm_bytes[mode],
                &self.norm_off[mode],
                &self.norm_len[mode],
            )
        }
    }

    pub fn reaggregate(
        &mut self,
        normalize_mode: u8,
        status_family: u8,
        min_ms: f32,
        date_filter: &[u8],
        need_summary: bool,
    ) -> Vec<u8> {
        self.ensure_mode(normalize_mode);
        let mode = NormalizeMode::from_u8(normalize_mode) as usize;
        let date_id = self.target_date_id(date_filter);
        let endpoints = self.aggregate_filtered(mode, status_family, min_ms, date_id);
        let (norm_bytes, norm_off, norm_len) = self.norm_arena(mode);
        let (matched, summary) = self.summarize(date_id);
        let wire = PartialWire {
            mode: mode as u8,
            endpoints: &endpoints,
            norm_bytes,
            norm_off,
            norm_len,
            summary: need_summary.then_some(&summary),
            matched,
            unmatched: self.unmatched_on(date_id),
        };
        wire.encode()
    }

    pub fn reaggregate_decoded(
        &mut self,
        normalize_mode: u8,
        status_family: u8,
        min_ms: f32,
        date_filter: &[u8],
        need_summary: bool,
    ) -> DecodedPartial {
        self.ensure_mode(normalize_mode);
        let mode = NormalizeMode::from_u8(normalize_mode) as usize;
        let date_id = self.target_date_id(date_filter);
        let endpoints = self.aggregate_filtered(mode, status_family, min_ms, date_id);
        let (norm_bytes, norm_off, norm_len) = self.norm_arena(mode);
        let (matched, summary) = self.summarize(date_id);
        DecodedPartial {
            mode: mode as u8,
            endpoints: endpoints.into_decoded_endpoints(norm_bytes, norm_off, norm_len),
            summary: need_summary.then_some(summary),
            matched,
            unmatched: self.unmatched_on(date_id),
        }
    }

    /// Unmatched lines carry no date, so they only show without a date filter.
    fn unmatched_on(&self, date_id: u16) -> u32 {
        if date_id == 0 {
            self.unmatched_count
        } else {
            0
        }
    }

    pub fn cron_wire(&self) -> Vec<u8> {
        encode_cron_vec(&self.cron_events)
    }

    pub fn unmatched_sample_wire(&self) -> Vec<u8> {
        encode_unmatched_vec(&self.unmatched_sample)
    }
}

impl Default for Engine {
    fn default() -> Self {
        Self::new()
    }
}
