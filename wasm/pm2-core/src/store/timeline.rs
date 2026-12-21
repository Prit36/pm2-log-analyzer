//! One endpoint's filtered hits over time, built on demand from the stored columns.
//!
//! Only the (date, hour) buckets the endpoint was hit in are kept, each with an inline
//! sketch that becomes a full one only past four distinct latency buckets, so a query
//! allocates in proportion to the endpoint's activity rather than to the shard's date
//! range. Day totals and the hour-of-day profile are merges of these buckets, made by the
//! caller after merging shards.

use hashbrown::HashMap;

use super::aggregate::{status_bounds, SummaryRecord};
use super::{hash_bytes, path_head16, Engine, HOURS_PER_DATE, INVALID_RELHIST_KEY};
use crate::normalize::NormalizeMode;
use crate::relhist::{EndpointHist, RelHist};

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

/// One endpoint's hits with one status code.
pub struct StatusStat {
    pub status: u16,
    pub count: u32,
    pub sum: f64,
    pub min: f32,
    pub max: f32,
    pub sketch: EndpointHist,
}

impl StatusStat {
    fn new(status: u16) -> Self {
        Self {
            status,
            count: 0,
            sum: 0.0,
            min: f32::INFINITY,
            max: 0.0,
            sketch: EndpointHist::new(),
        }
    }

    #[inline(always)]
    fn record(&mut self, duration: f32, hist_key: i16) {
        self.count += 1;
        self.sum += duration as f64;
        self.min = self.min.min(duration);
        self.max = self.max.max(duration);
        if hist_key != INVALID_RELHIST_KEY {
            self.sketch.accept_key(hist_key);
        }
    }
}

/// One endpoint's hits on one exact path. `first` and `last` are `YYYYMMDD * 32 + hour`
/// of its earliest and latest dated hit, 0 when no hit had a date.
pub struct PathStat {
    path_id: u32,
    /// Where the path's text sits in [`EndpointDetail::path_text`].
    pub start: u32,
    pub len: u32,
    pub count: u32,
    pub client_errors: u32,
    pub server_errors: u32,
    pub sum: f64,
    pub min: f32,
    pub max: f32,
    pub first: u32,
    pub last: u32,
}

impl PathStat {
    fn new(path_id: u32) -> Self {
        Self {
            path_id,
            start: 0,
            len: 0,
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

    #[inline(always)]
    fn record(&mut self, duration: f32, status: u16, seen: u32) {
        self.count += 1;
        self.sum += duration as f64;
        self.min = self.min.min(duration);
        self.max = self.max.max(duration);
        self.client_errors += (400..500).contains(&status) as u32;
        self.server_errors += (status >= 500) as u32;
        if seen > 0 {
            if self.first == 0 || seen < self.first {
                self.first = seen;
            }
            self.last = self.last.max(seen);
        }
    }
}

/// See [`Engine::endpoint_detail`].
pub struct EndpointDetail {
    pub buckets: Vec<TimelineBucket>,
    /// In first-hit order (a sort here would cost kilobytes of Wasm; callers sort merged).
    pub statuses: Vec<StatusStat>,
    /// In first-hit order.
    pub paths: Vec<PathStat>,
    /// Text of every path in `paths`, one after another.
    pub path_text: Vec<u8>,
}

/// `YYYYMMDD` of a `YYYY-MM-DD` date (the parser only stores dates made of digits).
fn day_number(date: &[u8; 10]) -> u32 {
    let digits = |range: std::ops::Range<usize>| {
        date[range].iter().fold(0u32, |n, &b| n * 10 + (b - b'0') as u32)
    };
    digits(0..4) * 10_000 + digits(5..7) * 100 + digits(8..10)
}

/// Encode a detail for JS: the [`encode_timeline`] bytes, then `[u32 n]` and per status
/// `[u16 status][u16 0][u32 count][f64 sum][f32 min][f32 max][u32 sketch length][sketch]`,
/// then `[u32 n]` and per path `[u32 count][u32 4xx][u32 5xx][f64 sum][f32 min][f32 max]
/// [u32 first][u32 last][u32 length][path]`.
pub fn encode_detail(detail: &EndpointDetail) -> Vec<u8> {
    let mut out = encode_timeline(&detail.buckets);
    out.reserve(8 + detail.statuses.len() * 48 + detail.paths.len() * 40 + detail.path_text.len());
    out.extend_from_slice(&(detail.statuses.len() as u32).to_le_bytes());
    for stat in &detail.statuses {
        out.extend_from_slice(&stat.status.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&stat.count.to_le_bytes());
        out.extend_from_slice(&stat.sum.to_le_bytes());
        out.extend_from_slice(&stat.min.to_le_bytes());
        out.extend_from_slice(&stat.max.to_le_bytes());
        stat.sketch.write_wire(&mut out);
    }
    out.extend_from_slice(&(detail.paths.len() as u32).to_le_bytes());
    for stat in &detail.paths {
        out.extend_from_slice(&stat.count.to_le_bytes());
        out.extend_from_slice(&stat.client_errors.to_le_bytes());
        out.extend_from_slice(&stat.server_errors.to_le_bytes());
        out.extend_from_slice(&stat.sum.to_le_bytes());
        out.extend_from_slice(&stat.min.to_le_bytes());
        out.extend_from_slice(&stat.max.to_le_bytes());
        out.extend_from_slice(&stat.first.to_le_bytes());
        out.extend_from_slice(&stat.last.to_le_bytes());
        out.extend_from_slice(&stat.len.to_le_bytes());
        let start = stat.start as usize;
        out.extend_from_slice(&detail.path_text[start..start + stat.len as usize]);
    }
    out
}

/// The raw path ids of one endpoint: the path itself in exact mode, else a bitset.
enum PathSet {
    One(u32),
    Bits(Vec<u64>),
}

impl PathSet {
    fn into_bits(self, path_count: usize) -> Vec<u64> {
        match self {
            Self::Bits(bits) => bits,
            Self::One(id) => {
                let mut bits = vec![0u64; path_count.div_ceil(64)];
                bits[id as usize >> 6] |= 1 << (id & 63);
                bits
            }
        }
    }
}

#[inline(always)]
fn has_path(bits: &[u64], path_id: u32) -> bool {
    bits[(path_id >> 6) as usize] & (1 << (path_id & 63)) != 0
}

/// One endpoint (a path as `normalize_mode` shows it) and the filters of `reaggregate`.
struct EndpointQuery<'a> {
    normalize_mode: u8,
    status_family: u8,
    min_ms: f32,
    date_filter: &'a [u8],
    method: u8,
    path: &'a [u8],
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
        let mut buckets: Vec<TimelineBucket> = Vec::new();
        // Slot → bucket index + 1 (0 = none yet); one entry per hour of each known date.
        let mut index = vec![0u32; (self.dates.len() + 1) * HOURS_PER_DATE];
        let query = EndpointQuery {
            normalize_mode,
            status_family,
            min_ms,
            date_filter,
            method,
            path,
        };
        let Some((filter, paths)) = self.endpoint_paths(&query) else {
            return buckets;
        };
        let record = |entry_index| self.record_hit(entry_index, &mut index, &mut buckets);
        match paths {
            PathSet::One(id) => self.scan(&filter, |path_id| path_id == id, record),
            PathSet::Bits(bits) => self.scan(&filter, |path_id| has_path(&bits, path_id), record),
        }
        buckets.sort_unstable_by_key(|bucket| bucket.slot);
        buckets
    }

    /// Everything stored about one endpoint's filtered hits, in one pass: the hour buckets
    /// of [`Self::endpoint_timeline`], plus totals per status code and per exact path.
    pub fn endpoint_detail(
        &mut self,
        normalize_mode: u8,
        status_family: u8,
        min_ms: f32,
        date_filter: &[u8],
        method: u8,
        path: &[u8],
    ) -> EndpointDetail {
        let mut buckets: Vec<TimelineBucket> = Vec::new();
        let mut index = vec![0u32; (self.dates.len() + 1) * HOURS_PER_DATE];
        let mut statuses: Vec<StatusStat> = Vec::new();
        // Status (10 bits in an entry) → index + 1 into `statuses`.
        let mut status_index = vec![0u16; 1 << 10];
        let mut paths: Vec<PathStat> = Vec::new();
        let mut path_index: HashMap<u32, u32> = HashMap::new();
        // Date id → `YYYYMMDD`, so first and last seen compare across shards.
        let days: Vec<u32> = std::iter::once(0)
            .chain(self.dates.iter().map(day_number))
            .collect();
        let query = EndpointQuery {
            normalize_mode,
            status_family,
            min_ms,
            date_filter,
            method,
            path,
        };
        let Some((filter, endpoint)) = self.endpoint_paths(&query) else {
            return EndpointDetail {
                buckets,
                statuses,
                paths,
                path_text: Vec::new(),
            };
        };
        // One scan for both modes: an export is rare, so it is not worth a second copy.
        let bits = endpoint.into_bits(self.path_count());
        let engine = &*self;
        engine.scan(&filter, |path_id| has_path(&bits, path_id), |entry_index| {
            engine.record_hit(entry_index, &mut index, &mut buckets);
            let entry = engine.entries[entry_index];
            let hist_key = engine.hist_keys[entry_index];
            let status = entry.status();
            let slot = &mut status_index[status as usize];
            if *slot == 0 {
                statuses.push(StatusStat::new(status));
                *slot = statuses.len() as u16;
            }
            statuses[*slot as usize - 1].record(entry.duration, hist_key);
            let at = *path_index.entry(entry.path_id).or_insert_with(|| {
                paths.push(PathStat::new(entry.path_id));
                paths.len() as u32 - 1
            });
            let seen = match days.get(entry.date_id() as usize) {
                Some(&day) if day > 0 => day * HOURS_PER_DATE as u32 + entry.hour() as u32,
                _ => 0,
            };
            paths[at as usize].record(entry.duration, status, seen);
        });
        buckets.sort_unstable_by_key(|bucket| bucket.slot);
        let mut path_text = Vec::new();
        for stat in &mut paths {
            let text = self.path_slice(stat.path_id as usize);
            stat.start = path_text.len() as u32;
            stat.len = text.len() as u32;
            path_text.extend_from_slice(text);
        }
        EndpointDetail {
            buckets,
            statuses,
            paths,
            path_text,
        }
    }

    /// The filter and path ids of one endpoint, or None when no path shows as it.
    fn endpoint_paths(&mut self, query: &EndpointQuery) -> Option<(HitFilter, PathSet)> {
        self.ensure_mode(query.normalize_mode);
        let mode = NormalizeMode::from_u8(query.normalize_mode) as usize;
        let norm_id = self.norm_id_of(mode, query.path)?;
        let filter = HitFilter::new(
            self,
            query.status_family,
            query.min_ms,
            query.date_filter,
            query.method,
        );
        if mode == NormalizeMode::Exact as usize {
            return Some((filter, PathSet::One(norm_id)));
        }
        // Path ids that normalize to the endpoint, as a bitset small enough for L1/L2;
        // the scan then never touches the larger path → norm table.
        let map = &self.path_to_norm[mode];
        let mut bits = vec![0u64; map.len().div_ceil(64)];
        for (path_id, &id) in map.iter().enumerate() {
            if id == norm_id {
                bits[path_id >> 6] |= 1 << (path_id & 63);
            }
        }
        Some((filter, PathSet::Bits(bits)))
    }

    /// One pass over the entries. The path test comes first: it rejects almost every entry,
    /// so the branch predicts well.
    #[inline(always)]
    fn scan(
        &self,
        filter: &HitFilter,
        is_endpoint: impl Fn(u32) -> bool,
        mut visit: impl FnMut(usize),
    ) {
        for (entry_index, &entry) in self.entries.iter().enumerate() {
            if is_endpoint(entry.path_id) && filter.accepts(entry) {
                visit(entry_index);
            }
        }
    }

    /// Fold one hit into its hour bucket, opening the bucket on its first hit.
    #[inline(always)]
    fn record_hit(&self, entry_index: usize, index: &mut [u32], buckets: &mut Vec<TimelineBucket>) {
        let entry = self.entries[entry_index];
        let record = SummaryRecord::of(entry, self.hist_keys[entry_index]);
        let slot = record.date_id as usize * HOURS_PER_DATE + record.hour;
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
