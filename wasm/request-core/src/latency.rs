//! Durations as logs of requests count them: in buckets one percent wide, from which quantiles
//! are read, and in the few bins that the dashboards draw.

use std::sync::OnceLock;

use simd_core::HashMap;
use wire_core::{Reader, Wire};

const RELATIVE_ACCURACY: f64 = 0.01;
const GAMMA: f64 = (1.0 + RELATIVE_ACCURACY) / (1.0 - RELATIVE_ACCURACY);
/// 1/ln(γ); precomputed so accept() never calls ln(γ) (value.ln() still per sample).
const INV_LOG_GAMMA: f64 = 1.0 / 0.020000666688891502; // == 1.0 / GAMMA.ln()
/// Buckets that a table holds: those of 1 ms to 28 seconds.
const DENSE_LIMIT: usize = 512;

/// Upper bounds (ms, exclusive) of the latency histogram bins the dashboards draw;
/// bin 0 holds values under the first edge and the last bin is open-ended.
pub const LATENCY_BIN_EDGES_MS: [f64; 16] = [
    1.0, 2.5, 5.0, 10.0, 25.0, 50.0, 100.0, 250.0, 500.0, 1_000.0, 2_500.0, 5_000.0, 10_000.0,
    25_000.0, 50_000.0, 100_000.0,
];
pub const LATENCY_BINS: usize = LATENCY_BIN_EDGES_MS.len() + 1;

/// The histogram bin of a duration.
#[inline]
pub fn latency_bin(value_ms: f64) -> usize {
    LATENCY_BIN_EDGES_MS.partition_point(|&edge| edge <= value_ms)
}

/// The bucket of a duration, `None` unless it is positive and finite. The logarithms of all
/// `f32` give buckets between -5200 and 4500.
#[inline(always)]
pub fn latency_key(value: f32) -> Option<i16> {
    static CELLS: OnceLock<Box<[Cell]>> = OnceLock::new();
    let bits = value.to_bits();
    match CELLS
        .get_or_init(key_cells)
        .get((bits >> CELL_BITS).wrapping_sub(FIRST_CELL) as usize)
    {
        Some(cell) => Some(cell.key + (bits >= cell.step) as i16),
        None => logarithmic_key(value),
    }
}

/// `ceil(ln(value) / ln(GAMMA))`.
#[cold]
fn logarithmic_key(value: f32) -> Option<i16> {
    (value > 0.0 && value.is_finite()).then(|| ((value as f64).ln() * INV_LOG_GAMMA).ceil() as i16)
}

/// A run of neighbouring floats: buckets are wider than a run, so at most one starts in it.
struct Cell {
    /// Bucket of the first float.
    key: i16,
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

/// What the durations of a bucket count as.
#[inline(always)]
pub fn bucket_ms(key: i16) -> f64 {
    // Quantile scans touch hundreds of buckets per endpoint, and `powf` dominated them.
    static DENSE: OnceLock<[f64; DENSE_LIMIT]> = OnceLock::new();
    let value = |key: f64| GAMMA.powf(key - 0.5);
    match usize::try_from(key) {
        Ok(key) if key < DENSE_LIMIT => {
            DENSE.get_or_init(|| std::array::from_fn(|key| value(key as f64)))[key]
        }
        _ => value(f64::from(key)),
    }
}

/// The p50, p90, p95 and p99 of the durations in `(key, count)` buckets, which come in ascending
/// key order. A key may come more than once.
pub fn quantiles_ms(buckets: &[(i16, u32)]) -> [f32; 4] {
    let count: u32 = buckets.iter().map(|&(_, count)| count).sum();
    let targets = [0.5, 0.9, 0.95, 0.99].map(|quantile| quantile * (f64::from(count) - 1.0));
    let mut quantiles = [0.0; 4];
    let mut found = 0;
    let mut rank = 0;
    for &(key, count) in buckets {
        rank += count;
        while f64::from(rank) > targets[found] {
            quantiles[found] = bucket_ms(key) as f32;
            found += 1;
            if found == quantiles.len() {
                return quantiles;
            }
        }
    }
    quantiles
}

/// How many of the durations in `(key, count)` buckets each bin of [`LATENCY_BIN_EDGES_MS`] has.
pub fn latency_bins(buckets: &[(i16, u32)]) -> [u32; LATENCY_BINS] {
    static DENSE: OnceLock<[u8; DENSE_LIMIT]> = OnceLock::new();
    let bin = |key: i16| latency_bin(bucket_ms(key));
    let dense = DENSE.get_or_init(|| std::array::from_fn(|key| bin(key as i16) as u8));
    let mut bins = [0; LATENCY_BINS];
    for &(key, count) in buckets {
        let known = usize::try_from(key).ok().and_then(|key| dense.get(key));
        bins[known.map_or_else(|| bin(key), |&bin| usize::from(bin))] += count;
    }
    bins
}

/// The durations of a set of requests, counted by bucket. Most endpoints only ever fill a few
/// buckets, so those stay inline and a table of 2 KB is allocated once a fifth is needed.
#[derive(Clone, Debug)]
pub struct Latencies(Buckets);

const INLINE_BUCKETS: usize = 4;

#[derive(Clone, Debug)]
enum Buckets {
    Few {
        keys: [i16; INLINE_BUCKETS],
        counts: [u32; INLINE_BUCKETS],
        used: u8,
    },
    Many(Box<Table>),
}

#[derive(Clone, Debug)]
struct Table {
    dense: [u32; DENSE_LIMIT],
    /// The part of `dense` that has counts.
    low: u16,
    high: u16,
    /// Under a millisecond, or far too long.
    others: HashMap<i16, u32>,
}

impl Table {
    #[inline(always)]
    fn add(&mut self, key: i16, count: u32) {
        match self.dense.get_mut(key as u16 as usize) {
            Some(slot) => {
                *slot += count;
                self.low = self.low.min(key as u16);
                self.high = self.high.max(key as u16 + 1);
            }
            None => *self.others.entry(key).or_insert(0) += count,
        }
    }

    fn merge(&mut self, other: &Self) {
        let range = usize::from(other.low)..usize::from(other.high);
        if !range.is_empty() {
            for (count, more) in self.dense[range.clone()]
                .iter_mut()
                .zip(&other.dense[range])
            {
                *count += more;
            }
            self.low = self.low.min(other.low);
            self.high = self.high.max(other.high);
        }
        for (&key, &count) in &other.others {
            *self.others.entry(key).or_insert(0) += count;
        }
    }

    fn append_buckets(&self, out: &mut Vec<(i16, u32)>) {
        let mut others: Vec<(i16, u32)> = self.others.iter().map(|(&k, &n)| (k, n)).collect();
        others.sort_unstable();
        let (below, above) = others.split_at(others.partition_point(|&(key, _)| key < 0));
        out.extend(below);
        let dense = &self.dense[..usize::from(self.high)];
        let filled = dense.iter().enumerate().skip(usize::from(self.low));
        out.extend(
            filled
                .filter(|&(_, &count)| count > 0)
                .map(|(key, &count)| (key as i16, count)),
        );
        out.extend(above);
    }
}

impl Default for Latencies {
    fn default() -> Self {
        Self(Buckets::Few {
            keys: [0; INLINE_BUCKETS],
            counts: [0; INLINE_BUCKETS],
            used: 0,
        })
    }
}

impl Latencies {
    /// Counts `count` durations with the bucket `key`.
    #[inline(always)]
    pub fn add(&mut self, key: i16, count: u32) {
        match &mut self.0 {
            Buckets::Many(table) => table.add(key, count),
            Buckets::Few { keys, counts, used } => {
                let filled = usize::from(*used);
                if let Some(at) = keys[..filled].iter().position(|&known| known == key) {
                    counts[at] += count;
                } else if filled < INLINE_BUCKETS {
                    keys[filled] = key;
                    counts[filled] = count;
                    *used += 1;
                } else {
                    self.spill().add(key, count);
                }
            }
        }
    }

    #[cold]
    fn spill(&mut self) -> &mut Table {
        let mut table = Box::new(Table {
            dense: [0; DENSE_LIMIT],
            low: DENSE_LIMIT as u16,
            high: 0,
            others: HashMap::default(),
        });
        for (key, count) in self.buckets() {
            table.add(key, count);
        }
        self.0 = Buckets::Many(table);
        match &mut self.0 {
            Buckets::Many(table) => table,
            Buckets::Few { .. } => unreachable!(),
        }
    }

    pub fn merge(&mut self, other: &Self) {
        match (&mut self.0, &other.0) {
            (Buckets::Many(table), Buckets::Many(other)) => table.merge(other),
            (Buckets::Few { used: 0, .. }, _) => *self = other.clone(),
            (Buckets::Few { .. }, Buckets::Many(_)) => {
                let few = std::mem::replace(self, other.clone());
                self.merge(&few);
            }
            (_, Buckets::Few { keys, counts, used }) => {
                for at in 0..usize::from(*used) {
                    self.add(keys[at], counts[at]);
                }
            }
        }
    }

    /// The filled buckets as `(key, count)`, in ascending key order.
    pub fn buckets(&self) -> Vec<(i16, u32)> {
        let mut buckets = Vec::new();
        self.append_buckets(&mut buckets);
        buckets
    }

    /// Appends what [`Self::buckets`] returns.
    pub fn append_buckets(&self, out: &mut Vec<(i16, u32)>) {
        match &self.0 {
            Buckets::Many(table) => table.append_buckets(out),
            Buckets::Few { keys, counts, used } => {
                let first = out.len();
                let filled = keys.iter().zip(counts).take(usize::from(*used));
                out.extend(filled.map(|(&key, &count)| (key, count)));
                out[first..].sort_unstable();
            }
        }
    }

    /// See [`quantiles_ms`].
    pub fn quantiles_ms(&self) -> [f32; 4] {
        quantiles_ms(&self.buckets())
    }
}

impl Wire for Latencies {
    fn write(&self, out: &mut Vec<u8>) {
        self.buckets().write(out);
    }
    fn read(reader: &mut Reader) -> Option<Self> {
        let mut latencies = Self::default();
        for (key, count) in Vec::<(i16, u32)>::read(reader)? {
            latencies.add(key, count);
        }
        Some(latencies)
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
        for extreme in [f32::from_bits(1), f32::MAX] {
            assert!((-5200..4500).contains(&latency_key(extreme).unwrap()));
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

    const DURATIONS: [f32; 12] = [
        3.0, 80.0, 81.0, 0.2, 5.0, 5.0, 700.0, 12_000.0, 3.0, 0.004, 9e6, 5.0,
    ];

    fn latencies(durations: &[f32]) -> Latencies {
        let mut latencies = Latencies::default();
        for &duration in durations {
            latencies.add(latency_key(duration).unwrap(), 1);
        }
        latencies
    }

    #[test]
    fn counts_every_duration_once() {
        for used in 0..=DURATIONS.len() {
            let mut keys: Vec<_> = DURATIONS[..used].iter().map(|&d| latency_key(d)).collect();
            keys.sort_unstable();
            let expected: Vec<_> = keys
                .chunk_by(|a, b| a == b)
                .map(|run| (run[0].unwrap(), run.len() as u32))
                .collect();
            for split in 0..=used {
                let mut merged = latencies(&DURATIONS[..split]);
                merged.merge(&latencies(&DURATIONS[split..used]));
                assert_eq!(merged.buckets(), expected);
                let copy: Latencies = wire_core::decode(&wire_core::encode(&merged)).unwrap();
                assert_eq!(copy.buckets(), expected);
            }
            let bins = latency_bins(&expected);
            assert_eq!(bins.iter().sum::<u32>(), used as u32);
            for &duration in &DURATIONS[..used] {
                assert!(bins[latency_bin(f64::from(duration))] > 0);
            }
        }
    }

    #[test]
    fn quantiles_are_the_duration_at_their_rank() {
        let hundred: Vec<f32> = (1..=100).map(|number| number as f32 * 10.0).collect();
        let quantiles = latencies(&hundred).quantiles_ms();
        for (quantile, expected) in quantiles.into_iter().zip([500.0, 900.0, 950.0, 990.0]) {
            assert!((quantile / expected - 1.0f32).abs() < 0.011, "{quantile}");
        }
        // PM2 uses floor(q * (count - 1)), even for the upper percentiles of a pair.
        assert_eq!(quantiles_ms(&[(7, 1), (9, 1)]), [bucket_ms(7) as f32; 4]);
        assert_eq!(quantiles_ms(&[]), [0.0; 4]);
        assert_eq!(quantiles_ms(&[(7, 1)]), [bucket_ms(7) as f32; 4]);
        // The same as with the counts in one bucket.
        assert_eq!(
            quantiles_ms(&[(7, 1), (7, 2), (9, 1)]),
            quantiles_ms(&[(7, 3), (9, 1)])
        );
    }

    struct Constants {
        latency_bin_edges_ms: Vec<f64>,
    }
    json_core::from_json!(Constants {
        latency_bin_edges_ms
    });

    #[test]
    fn the_page_has_the_same_edges() {
        let file = include_str!("../../../tests/unit/constants.json");
        let constants: Constants = json_core::parse(file).unwrap();
        assert_eq!(constants.latency_bin_edges_ms, LATENCY_BIN_EDGES_MS);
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
