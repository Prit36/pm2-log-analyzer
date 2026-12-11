//! One endpoint's filtered hits over time, built on demand from the stored columns.
//!
//! Only the (date, hour) buckets the endpoint was hit in are kept, each with an inline
//! sketch that becomes a full one only past four distinct latency buckets, so a query
//! allocates in proportion to the endpoint's activity rather than to the shard's date
//! range. Day totals and the hour-of-day profile are merges of these buckets, made by the
//! caller after merging shards.

use super::aggregate::{status_bounds, EndpointHist, SummaryRecord};
use super::{hash_bytes, path_head16, Engine, INVALID_RELHIST_KEY};
use crate::normalize::NormalizeMode;
use crate::relhist::RelHist;

/// Hour slots per date. Hours above 23 never come from a valid timestamp, but they are
/// kept so day totals count every hit, as the dashboard's day rollups do.
const SLOTS_PER_DATE: usize = 32;

/// One endpoint's hits in one hour of one date.
pub struct TimelineBucket {
    /// `None` for hits on lines without a date.
    pub date: Option<[u8; 10]>,
    pub hour: u8,
    pub count: u32,
    pub errors: u32,
    pub slow: u32,
    pub sum: f64,
    pub max: f32,
    slot: u32,
    sketch: EndpointHist,
}

impl TimelineBucket {
    fn new(date: Option<[u8; 10]>, hour: u8, slot: u32) -> Self {
        Self {
            date,
            hour,
            count: 0,
            errors: 0,
            slow: 0,
            sum: 0.0,
            max: 0.0,
            slot,
            sketch: EndpointHist::new(),
        }
    }

    #[inline(always)]
    fn record(&mut self, record: &SummaryRecord) {
        self.count += 1;
        self.sum += record.duration as f64;
        if record.duration > self.max {
            self.max = record.duration;
        }
        self.errors += record.is_error as u32;
        self.slow += record.is_slow as u32;
        if record.hist_key != INVALID_RELHIST_KEY {
            self.sketch.accept_key(record.hist_key);
        }
    }

    /// Add this bucket's latency sketch to `hist`.
    pub fn merge_sketch_into(&self, hist: &mut RelHist) {
        self.sketch.merge_into(hist);
    }

    /// Append the length-prefixed sketch in `RelHist::to_wire` format.
    pub fn write_sketch_wire(&self, out: &mut Vec<u8>) {
        self.sketch.write_wire(out);
    }
}

/// Encode buckets for JS: `[u32 n]` then per bucket `[u8 dated][10 date bytes][u8 hour]
/// [u32 count][u32 errors][u32 slow][f64 sum][f32 max][u32 sketch length][sketch]`.
pub fn encode_timeline(buckets: &[TimelineBucket]) -> Vec<u8> {
    let mut out = Vec::with_capacity(4 + buckets.len() * 64);
    out.extend_from_slice(&(buckets.len() as u32).to_le_bytes());
    for bucket in buckets {
        out.push(bucket.date.is_some() as u8);
        out.extend_from_slice(&bucket.date.unwrap_or([0; 10]));
        out.push(bucket.hour);
        out.extend_from_slice(&bucket.count.to_le_bytes());
        out.extend_from_slice(&bucket.errors.to_le_bytes());
        out.extend_from_slice(&bucket.slow.to_le_bytes());
        out.extend_from_slice(&bucket.sum.to_le_bytes());
        out.extend_from_slice(&bucket.max.to_le_bytes());
        bucket.write_sketch_wire(&mut out);
    }
    out
}

impl Engine {
    /// The hours (by date) in which `method` + `path` (a path as `normalize_mode` shows it)
    /// was hit, counting only hits that pass the same filters as `reaggregate`. Buckets come
    /// in date-table order, then hour order.
    pub fn endpoint_timeline(
        &mut self,
        normalize_mode: u8,
        status_family: u8,
        min_ms: f32,
        date_filter: &[u8],
        method: u8,
        path: &[u8],
    ) -> Vec<TimelineBucket> {
        self.ensure_mode(normalize_mode);
        let mode = NormalizeMode::from_u8(normalize_mode) as usize;
        let Some(norm_id) = self.norm_id_of(mode, path) else {
            return Vec::new();
        };
        let filter = HitFilter::new(self, status_family, min_ms, date_filter, method);
        let mut buckets = if mode == NormalizeMode::Exact as usize {
            self.collect_buckets(&filter, |path_id| path_id == norm_id)
        } else {
            // Path ids that normalize to the endpoint, as a bitset small enough for L1/L2;
            // the scan then never touches the larger path → norm table.
            let map = &self.path_to_norm[mode];
            let mut bits = vec![0u64; map.len().div_ceil(64)];
            for (path_id, &id) in map.iter().enumerate() {
                if id == norm_id {
                    bits[path_id >> 6] |= 1 << (path_id & 63);
                }
            }
            self.collect_buckets(&filter, |path_id| {
                bits[(path_id >> 6) as usize] & (1 << (path_id & 63)) != 0
            })
        };
        buckets.sort_unstable_by_key(|bucket| bucket.slot);
        buckets
    }

    /// One pass over the entries, folding every hit of the endpoint into its hour bucket.
    /// The path test comes first: it rejects almost every entry, so the branch predicts well.
    #[inline(always)]
    fn collect_buckets(
        &self,
        filter: &HitFilter,
        is_endpoint: impl Fn(u32) -> bool,
    ) -> Vec<TimelineBucket> {
        let mut buckets: Vec<TimelineBucket> = Vec::new();
        // Slot → bucket index + 1 (0 = none yet); one entry per hour of each known date.
        let mut index = vec![0u32; (self.dates.len() + 1) * SLOTS_PER_DATE];
        for (entry_index, &entry) in self.entries.iter().enumerate() {
            if is_endpoint(entry.path_id) && filter.accepts(entry) {
                self.record_hit(entry_index, &mut index, &mut buckets);
            }
        }
        buckets
    }

    /// Fold one hit into its hour bucket, opening the bucket on its first hit.
    #[inline(always)]
    fn record_hit(&self, entry_index: usize, index: &mut [u32], buckets: &mut Vec<TimelineBucket>) {
        let entry = self.entries[entry_index];
        let record = SummaryRecord::of(entry, self.hist_keys[entry_index]);
        let slot = record.date_id as usize * SLOTS_PER_DATE + record.hour;
        let Some(position) = index.get_mut(slot) else {
            return;
        };
        if *position == 0 {
            let date = match record.date_id {
                0 => None,
                id => self.dates.get(id as usize - 1).copied(),
            };
            buckets.push(TimelineBucket::new(date, record.hour as u8, slot as u32));
            *position = buckets.len() as u32;
        }
        buckets[*position as usize - 1].record(&record);
    }

    /// Id of `path` in `mode`'s path arena (the raw path table for exact mode).
    fn norm_id_of(&self, mode: usize, path: &[u8]) -> Option<u32> {
        if path.is_empty() || path.len() > u16::MAX as usize {
            return None;
        }
        let hash = hash_bytes(path);
        if mode == NormalizeMode::Exact as usize {
            let (length, head) = (path.len() as u16, path_head16(path));
            return self
                .path_table
                .find(hash, |slot| {
                    slot.hash == hash
                        && slot.len == length
                        && slot.head == head
                        && self.path_slice(slot.id as usize) == path
                })
                .map(|slot| slot.id);
        }
        let (bytes, off, len) = (&self.norm_bytes[mode], &self.norm_off[mode], &self.norm_len[mode]);
        self.norm_table[mode]
            .find(hash, |&id| {
                let start = off[id as usize] as usize;
                &bytes[start..start + len[id as usize] as usize] == path
            })
            .copied()
    }
}

/// The method, date, status and duration filters of one query.
struct HitFilter {
    method: u8,
    date_id: u16,
    status_min: u16,
    status_max: u16,
    min_ms: f32,
}

impl HitFilter {
    fn new(engine: &Engine, status_family: u8, min_ms: f32, date_filter: &[u8], method: u8) -> Self {
        let (status_min, status_max) = status_bounds(status_family);
        Self {
            method,
            date_id: engine.target_date_id(date_filter),
            status_min,
            status_max,
            min_ms,
        }
    }

    #[inline(always)]
    fn accepts(&self, entry: super::PackedEntry) -> bool {
        if entry.method() != self.method {
            return false;
        }
        if self.date_id != 0 && entry.date_id() != self.date_id {
            return false;
        }
        let status = entry.status();
        if self.status_min != 0 && (status < self.status_min || status > self.status_max) {
            return false;
        }
        !(self.min_ms > 0.0 && entry.duration < self.min_ms)
    }
}
