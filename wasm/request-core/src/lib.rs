//! What the logs of all servers have in common: which endpoint a request was for, how its
//! duration counts, and how requests are filtered.

mod endpoint;
mod filter;
mod latency;

pub use endpoint::{NormalizeMode, normalize_into};
pub use filter::StatusFamily;
pub use latency::{
    LATENCY_BIN_EDGES_MS, LATENCY_BINS, Latencies, bucket_ms, latency_bin, latency_bins,
    latency_key, quantiles_ms,
};
