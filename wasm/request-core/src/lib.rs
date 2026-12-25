//! What the logs of all servers have in common: which endpoint a request was for, and how its
//! duration counts.

mod endpoint;
mod latency;

pub use endpoint::{NormalizeMode, normalize_into};
pub use latency::{
    EndpointHist, LATENCY_BIN_EDGES_MS, LATENCY_BINS, RelHist, bucket_ms, latency_bin,
    latency_bin_of_key, latency_key,
};
