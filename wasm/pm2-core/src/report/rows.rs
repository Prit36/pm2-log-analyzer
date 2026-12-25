//! The endpoints of all engines as the rows of a table.

use request_core::{LATENCY_BINS, latency_bins, quantiles_ms};
use simd_core::portable_hash;

use crate::engine::{EndpointRow, Endpoints};
use crate::totals::average;

/// Endpoints are merged in this many parts. There are more than threads, so that one large part
/// does not keep the others waiting.
const PARTS: usize = 64;
/// Numbers per row: `readPm2Report` in `src/engine/pm2Report.ts` reads them.
const NUMBERS: usize = 10;

#[derive(Default)]
pub(super) struct Rows {
    /// Method, requests, errors, average, p50, p90, p95, p99, maximum and minimum of each row.
    pub numbers: Vec<f64>,
    /// Requests per latency bin, [`LATENCY_BINS`] for each row.
    pub latency_bins: Vec<u32>,
    /// A line for each row.
    pub paths: String,
}

/// An endpoint of one engine.
struct Endpoint<'a> {
    hash: u64,
    path: &'a str,
    row: &'a EndpointRow,
    buckets: &'a [(i16, u32)],
}

impl Endpoint<'_> {
    fn key(&self) -> (u64, u8, &str) {
        (self.hash, self.row.method, self.path)
    }
}

/// Makes one row of each endpoint, whichever engines have requests for it.
pub(super) fn merge(engines: &[Endpoints]) -> Vec<Rows> {
    let split = pool_core::map(engines, |endpoints| {
        let mut parts: [Vec<Endpoint>; PARTS] = std::array::from_fn(|_| Vec::new());
        for (row, path, buckets) in endpoints.iter() {
            // The table preserves this order for ties, even at its top-N cutoff.
            let hash = portable_hash(path.as_bytes());
            parts[hash as usize % PARTS].push(Endpoint {
                hash,
                path,
                row,
                buckets,
            });
        }
        parts
    });
    pool_core::map(0..PARTS, |part| {
        let mut endpoints: Vec<&Endpoint> = split.iter().flat_map(|parts| &parts[part]).collect();
        endpoints.sort_unstable_by(|a, b| a.key().cmp(&b.key()));
        let mut rows = Rows::default();
        let mut scratch = Vec::new();
        for same in endpoints.chunk_by(|a, b| a.key() == b.key()) {
            rows.push(same, &mut scratch);
        }
        rows
    })
}

impl Rows {
    /// Adds the row of an endpoint. `scratch` is for its buckets.
    fn push(&mut self, engines: &[&Endpoint], scratch: &mut Vec<(i16, u32)>) {
        let rows = || engines.iter().map(|endpoint| endpoint.row);
        let count = rows().map(|row| row.count).sum();
        let errors: u32 = rows().map(|row| row.errors).sum();
        let sum = rows().map(|row| row.sum).sum();
        let max = rows().map(|row| row.max).fold(0.0, f32::max);
        let min = rows().map(|row| row.min).fold(f32::INFINITY, f32::min);
        let buckets = match engines {
            [only] => only.buckets,
            _ => {
                scratch.clear();
                scratch.extend(engines.iter().flat_map(|endpoint| endpoint.buckets));
                scratch.sort_unstable_by_key(|&(key, _)| key);
                scratch
            }
        };
        let [p50, p90, p95, p99] = quantiles_ms(buckets).map(f64::from);
        let numbers: [f64; NUMBERS] = [
            engines[0].row.method.into(),
            f64::from(count),
            errors.into(),
            average(sum, count),
            p50,
            p90,
            p95,
            p99,
            max.into(),
            min.into(),
        ];
        self.numbers.extend(numbers);
        let bins: [u32; LATENCY_BINS] = latency_bins(buckets);
        self.latency_bins.extend(bins);
        self.paths.push_str(engines[0].path);
        self.paths.push('\n');
    }
}
