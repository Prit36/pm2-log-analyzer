//! Durations as logs of requests count them: in buckets one percent wide, from which quantiles
//! are read, and in the few bins that the dashboards draw.

use std::sync::OnceLock;

use simd_core::HashMap;

const RELATIVE_ACCURACY: f64 = 0.01;
const GAMMA: f64 = (1.0 + RELATIVE_ACCURACY) / (1.0 - RELATIVE_ACCURACY);
/// 1/ln(γ); precomputed so accept() never calls ln(γ) (value.ln() still per sample).
const INV_LOG_GAMMA: f64 = 1.0 / 0.020000666688891502; // == 1.0 / GAMMA.ln()
const DENSE_LIMIT: usize = 512;

/// Upper bounds (ms, exclusive) of the latency histogram bins the dashboards draw;
/// bin 0 holds values under the first edge and the last bin is open-ended.
pub const LATENCY_BIN_EDGES_MS: [f64; 16] = [
    1.0, 2.5, 5.0, 10.0, 25.0, 50.0, 100.0, 250.0, 500.0, 1_000.0, 2_500.0, 5_000.0, 10_000.0,
    25_000.0, 50_000.0, 100_000.0,
];
pub const LATENCY_BINS: usize = LATENCY_BIN_EDGES_MS.len() + 1;

/// Histogram bin of a sketch bucket, by the bucket's representative value.
#[inline]
pub fn latency_bin_of_key(key: i32) -> usize {
    static DENSE_BINS: OnceLock<[u8; DENSE_LIMIT]> = OnceLock::new();
    if (key as usize) < DENSE_LIMIT {
        return DENSE_BINS
            .get_or_init(|| std::array::from_fn(|k| latency_bin(bucket_ms(k as i32)) as u8))
            [key as usize] as usize;
    }
    latency_bin(bucket_ms(key))
}

#[inline]
pub fn latency_bin(value_ms: f64) -> usize {
    LATENCY_BIN_EDGES_MS.partition_point(|&edge| edge <= value_ms)
}

/// Sketch bucket of a value, `None` unless it is positive and finite.
#[inline(always)]
pub fn latency_key(value: f32) -> Option<i32> {
    static CELLS: OnceLock<Box<[Cell]>> = OnceLock::new();
    let bits = value.to_bits();
    match CELLS
        .get_or_init(key_cells)
        .get((bits >> CELL_BITS).wrapping_sub(FIRST_CELL) as usize)
    {
        Some(cell) => Some(cell.key + (bits >= cell.step) as i32),
        None => logarithmic_key(value),
    }
}

/// `ceil(ln(value) / ln(GAMMA))`.
#[cold]
fn logarithmic_key(value: f32) -> Option<i32> {
    (value > 0.0 && value.is_finite()).then(|| ((value as f64).ln() * INV_LOG_GAMMA).ceil() as i32)
}

/// A run of neighbouring floats: buckets are wider than a run, so at most one starts in it.
struct Cell {
    /// Bucket of the first float.
    key: i32,
    /// Bits of the first float past that bucket.
    step: u32,
}

/// Floats per cell as a power of two: 64 cells per doubling, where buckets come 34.7.
const CELL_BITS: u32 = 17;
/// Cells cover 2^-10 (a microsecond, in milliseconds) up to 2^24 (4.6 hours).
const FIRST_CELL: u32 = (127 - 10) << (23 - CELL_BITS);
const CELL_COUNT: u32 = 34 << (23 - CELL_BITS);

fn key_cells() -> Box<[Cell]> {
    let key_of = |bits: u32| logarithmic_key(f32::from_bits(bits)).expect("cells are positive");
    let mut step = 0;
    (FIRST_CELL..FIRST_CELL + CELL_COUNT)
        .map(|cell| {
            let first = cell << CELL_BITS;
            let key = key_of(first);
            if step <= first {
                // The bucket ends near GAMMA^key; walk to the exact float.
                step = ((key as f64 / INV_LOG_GAMMA).exp() as f32).to_bits();
                while key_of(step) > key {
                    step -= 1;
                }
                while key_of(step) == key {
                    step += 1;
                }
            }
            Cell { key, step }
        })
        .collect()
}

#[derive(Clone, Debug)]
pub struct RelHist {
    dense: [u32; DENSE_LIMIT],
    sparse: HashMap<i32, u32>,
    pub count: u32,
    pub min_key: u16,
    pub max_key: u16,
}

impl Default for RelHist {
    fn default() -> Self {
        Self {
            dense: [0; DENSE_LIMIT],
            sparse: HashMap::default(),
            count: 0,
            min_key: DENSE_LIMIT as u16,
            max_key: 0,
        }
    }
}

impl RelHist {
    #[inline(always)]
    pub fn accept_key(&mut self, key: i32) {
        self.accept_key_count(key, 1);
    }

    #[inline(always)]
    pub fn accept_key_count(&mut self, key: i32, count: u32) {
        self.count += count;
        if key >= 0 && (key as usize) < DENSE_LIMIT {
            let key_index = key as usize;
            self.dense[key_index] += count;
            let key_u16 = key_index as u16;
            if key_u16 < self.min_key {
                self.min_key = key_u16;
            }
            if key_u16 >= self.max_key {
                self.max_key = key_u16 + 1;
            }
        } else {
            *self.sparse.entry(key).or_insert(0) += count;
        }
    }

    /// Non-empty `(key, count)` buckets in ascending key order.
    fn buckets(&self) -> impl Iterator<Item = (i32, u32)> + '_ {
        let mut low: Vec<(i32, u32)> = self
            .sparse
            .iter()
            .map(|(&key, &count)| (key, count))
            .collect();
        low.sort_unstable_by_key(|&(key, _)| key);
        let high = low.split_off(low.partition_point(|&(key, _)| key < 0));
        let dense = (self.min_key as usize..(self.max_key as usize).min(DENSE_LIMIT))
            .map(|key| (key as i32, self.dense[key]))
            .filter(|&(_, count)| count > 0);
        low.into_iter().chain(dense).chain(high)
    }

    /// Encode as [count:u32][n:u32][key:i32, cnt:u32]×n little-endian (keys sorted).
    pub fn to_wire(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(8 + 64 * 8);
        out.extend_from_slice(&self.count.to_le_bytes());
        out.extend_from_slice(&[0; 4]); // Patched after visiting the buckets.
        for (key, count) in self.buckets() {
            out.extend_from_slice(&key.to_le_bytes());
            out.extend_from_slice(&count.to_le_bytes());
        }
        let buckets = (out.len() as u32 - 8) / 8;
        out[4..8].copy_from_slice(&buckets.to_le_bytes());
        out
    }

    pub fn merge(&mut self, other: &RelHist) {
        if other.count == 0 {
            return;
        }
        if self.count == 0 {
            *self = other.clone();
            return;
        }
        self.count += other.count;
        if other.min_key < self.min_key {
            self.min_key = other.min_key;
        }
        if other.max_key > self.max_key {
            self.max_key = other.max_key;
        }
        let start = other.min_key as usize;
        let end = (other.max_key as usize).min(DENSE_LIMIT);
        for i in start..end {
            self.dense[i] += other.dense[i];
        }
        for (&key, &count) in &other.sparse {
            *self.sparse.entry(key).or_insert(0) += count;
        }
    }

    pub fn from_wire(buf: &[u8]) -> Option<Self> {
        if buf.len() < 8 {
            return None;
        }
        let count = u32::from_le_bytes(buf[0..4].try_into().ok()?);
        let n = u32::from_le_bytes(buf[4..8].try_into().ok()?) as usize;
        if buf.len() < 8 + n * 8 {
            return None;
        }
        let mut dense = [0u32; DENSE_LIMIT];
        let mut sparse = HashMap::default();
        let mut off = 8;
        let mut min_k = DENSE_LIMIT as u16;
        let mut max_k = 0u16;
        for _ in 0..n {
            let key = i32::from_le_bytes(buf[off..off + 4].try_into().ok()?);
            let cnt = u32::from_le_bytes(buf[off + 4..off + 8].try_into().ok()?);
            off += 8;
            if key >= 0 && (key as usize) < DENSE_LIMIT {
                let key_index = key as usize;
                dense[key_index] = cnt;
                let key_u16 = key_index as u16;
                if key_u16 < min_k {
                    min_k = key_u16;
                }
                if key_u16 >= max_k {
                    max_k = key_u16 + 1;
                }
            } else {
                sparse.insert(key, cnt);
            }
        }
        Some(Self {
            dense,
            sparse,
            count,
            min_key: min_k,
            max_key: max_k,
        })
    }

    /// Counts per latency histogram bin ([`LATENCY_BIN_EDGES_MS`]).
    pub fn latency_bins(&self) -> [u32; LATENCY_BINS] {
        let mut bins = [0u32; LATENCY_BINS];
        let end = (self.max_key as usize).min(DENSE_LIMIT);
        for key in self.min_key as usize..end {
            let count = self.dense[key];
            if count > 0 {
                bins[latency_bin_of_key(key as i32)] += count;
            }
        }
        for (&key, &count) in &self.sparse {
            bins[latency_bin_of_key(key)] += count;
        }
        bins
    }

    /// p50/p90/p95/p99 in a single pass (parity with the JS `RelHist.quantiles4`).
    pub fn quantiles4_ms(&self) -> [f32; 4] {
        quantiles4(self.count, self.buckets())
    }
}

/// The p50/p90/p95/p99 bucket values of `count` samples, whose `(key, count)` buckets come
/// in ascending key order.
fn quantiles4(count: u32, buckets: impl Iterator<Item = (i32, u32)>) -> [f32; 4] {
    let targets = [0.5, 0.9, 0.95, 0.99].map(|quantile| quantile * (count as f64 - 1.0));
    let mut out = [0.0; 4];
    let mut found = 0;
    let mut rank = 0u32;
    for (key, count) in buckets {
        rank += count;
        while rank as f64 > targets[found] {
            out[found] = bucket_ms(key) as f32;
            found += 1;
            if found == out.len() {
                return out;
            }
        }
    }
    out
}

const INLINE_BUCKETS: usize = 4;

/// Latency counts of one endpoint. Most endpoints only ever fill a few buckets, so those
/// stay inline and the 2 KB histogram is allocated once a fifth bucket is needed.
#[derive(Clone, Debug)]
pub enum EndpointHist {
    Small {
        keys: [i16; INLINE_BUCKETS],
        counts: [u32; INLINE_BUCKETS],
        len: u8,
    },
    Full(Box<RelHist>),
}

impl Default for EndpointHist {
    fn default() -> Self {
        Self::Small {
            keys: [0; INLINE_BUCKETS],
            counts: [0; INLINE_BUCKETS],
            len: 0,
        }
    }
}

impl EndpointHist {
    #[inline]
    pub fn accept_key(&mut self, key: i16) {
        self.accept_key_count(key, 1);
    }

    #[inline(always)]
    fn accept_key_count(&mut self, key: i16, count: u32) {
        match self {
            Self::Full(hist) => hist.accept_key_count(key as i32, count),
            Self::Small { keys, counts, len } => {
                let used = *len as usize;
                if let Some(bucket) = keys[..used].iter().position(|&known| known == key) {
                    counts[bucket] += count;
                } else if used < INLINE_BUCKETS {
                    keys[used] = key;
                    counts[used] = count;
                    *len += 1;
                } else {
                    let mut hist = Box::new(RelHist::default());
                    self.merge_into(&mut hist);
                    hist.accept_key_count(key as i32, count);
                    *self = Self::Full(hist);
                }
            }
        }
    }

    /// Add these counts to `hist`.
    pub fn merge_into(&self, hist: &mut RelHist) {
        match self {
            Self::Full(full) => hist.merge(full),
            Self::Small { keys, counts, len } => {
                for bucket in 0..*len as usize {
                    hist.accept_key_count(keys[bucket] as i32, counts[bucket]);
                }
            }
        }
    }

    pub fn merge(&mut self, other: Self) {
        match (&mut *self, other) {
            (_, Self::Small { keys, counts, len }) => {
                for bucket in 0..len as usize {
                    self.accept_key_count(keys[bucket], counts[bucket]);
                }
            }
            (Self::Full(hist), Self::Full(other)) => hist.merge(&other),
            (Self::Small { .. }, Self::Full(mut hist)) => {
                self.merge_into(&mut hist);
                *self = Self::Full(hist);
            }
        }
    }

    /// The inline buckets in ascending key order, the rest zeroed.
    fn sorted_buckets(
        keys: &[i16; INLINE_BUCKETS],
        counts: &[u32; INLINE_BUCKETS],
        len: u8,
    ) -> [(i32, u32); INLINE_BUCKETS] {
        let mut buckets = std::array::from_fn(|at| (keys[at] as i32, counts[at]));
        buckets[..len as usize].sort_unstable_by_key(|&(key, _)| key);
        buckets
    }

    /// Append the length-prefixed [`RelHist::to_wire`] encoding.
    pub fn write_wire(&self, out: &mut Vec<u8>) {
        match self {
            Self::Full(hist) => {
                let wire = hist.to_wire();
                out.extend_from_slice(&(wire.len() as u32).to_le_bytes());
                out.extend_from_slice(&wire);
            }
            Self::Small { keys, counts, len } => {
                out.extend_from_slice(&(8 + *len as u32 * 8).to_le_bytes());
                out.extend_from_slice(&counts.iter().sum::<u32>().to_le_bytes());
                out.extend_from_slice(&(*len as u32).to_le_bytes());
                for (key, count) in &Self::sorted_buckets(keys, counts, *len)[..*len as usize] {
                    out.extend_from_slice(&key.to_le_bytes());
                    out.extend_from_slice(&count.to_le_bytes());
                }
            }
        }
    }

    /// Counts per latency histogram bin ([`LATENCY_BIN_EDGES_MS`]).
    pub fn latency_bins(&self) -> [u32; LATENCY_BINS] {
        match self {
            Self::Full(hist) => hist.latency_bins(),
            Self::Small { keys, counts, len } => {
                let mut bins = [0; LATENCY_BINS];
                for bucket in 0..*len as usize {
                    bins[latency_bin_of_key(keys[bucket] as i32)] += counts[bucket];
                }
                bins
            }
        }
    }

    /// See [`RelHist::quantiles4_ms`].
    pub fn quantiles4_ms(&self) -> [f32; 4] {
        match self {
            Self::Full(hist) => hist.quantiles4_ms(),
            Self::Small { keys, counts, len } => {
                let buckets = Self::sorted_buckets(keys, counts, *len);
                quantiles4(counts.iter().sum(), buckets.into_iter().take(*len as usize))
            }
        }
    }
}

/// What the durations of a bucket count as.
#[inline(always)]
pub fn bucket_ms(key: i32) -> f64 {
    // Quantile scans touch hundreds of buckets per endpoint, and `powf` dominated them.
    static DENSE: OnceLock<[f64; DENSE_LIMIT]> = OnceLock::new();
    let value = |key: i32| GAMMA.powf(key as f64 - 0.5);
    if (key as usize) < DENSE_LIMIT {
        DENSE.get_or_init(|| std::array::from_fn(|key| value(key as i32)))[key as usize]
    } else {
        value(key)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn table_and_logarithm_agree() {
        for step in 0..400_000u32 {
            let value = f32::from_bits(0x3A00_0000 + step * 700);
            assert_eq!(latency_key(value), logarithmic_key(value), "{value}");
        }
        for value in [0.0, -1.0, f32::NAN, f32::INFINITY] {
            assert_eq!(latency_key(value), None);
        }
    }

    #[test]
    fn buckets_stay_within_a_percent() {
        for value in [0.01f32, 0.7, 1.0, 12.5, 999.0, 123_456.0, 9e7] {
            let read = bucket_ms(latency_key(value).unwrap());
            assert!(
                (read / f64::from(value) - 1.0).abs() < 0.0102,
                "{value}: {read}"
            );
        }
    }

    #[test]
    fn small_and_full_histograms_agree() {
        let durations = [
            3.0f32, 80.0, 81.0, 0.2, 5.0, 5.0, 700.0, 12_000.0, 3.0, 0.004,
        ];
        for used in 0..=durations.len() {
            let mut small = EndpointHist::default();
            let mut full = RelHist::default();
            for &duration in &durations[..used] {
                let key = latency_key(duration).unwrap();
                small.accept_key(key as i16);
                full.accept_key(key);
            }
            assert_eq!(small.quantiles4_ms(), full.quantiles4_ms());
            assert_eq!(small.latency_bins(), full.latency_bins());
            let mut merged = EndpointHist::default();
            merged.accept_key(1);
            merged.merge(small);
            full.accept_key(1);
            assert_eq!(merged.quantiles4_ms(), full.quantiles4_ms());
        }
    }

    #[test]
    fn bins_start_at_their_edges() {
        assert_eq!(latency_bin(0.0), 0);
        for (index, &edge) in LATENCY_BIN_EDGES_MS.iter().enumerate() {
            assert_eq!(latency_bin(edge), index + 1);
            assert_eq!(latency_bin(edge * 0.999), index);
        }
    }
}
