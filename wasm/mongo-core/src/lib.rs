//! MongoDB log analyzer Wasm core: parse bytes → compact columnar store → microsecond reagg.

pub use store::{Engine, MONGO_LINE_EXTEND, Records};

use reagg::{Filters, LogQuery};

mod fingerprint;
mod json;
mod parse;
mod reagg;
mod store;

#[cfg(target_arch = "wasm32")]
use wasm_bindgen::prelude::*;

#[cfg_attr(target_arch = "wasm32", wasm_bindgen)]
pub struct MongoEngine {
    inner: Engine,
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen)]
impl MongoEngine {
    #[cfg_attr(target_arch = "wasm32", wasm_bindgen(constructor))]
    pub fn new() -> MongoEngine {
        MongoEngine {
            inner: Engine::new(),
        }
    }

    pub fn clear(&mut self) {
        self.inner.clear();
    }

    /// Grow ingest window to `len` bytes; returns pointer into Wasm memory for JS writes.
    pub fn ingest_ptr(&mut self, len: u32) -> u32 {
        self.inner.ingest_ptr(len)
    }

    /// Parse `len` bytes previously written at ingest_ptr; `abs_off` is file offset of those bytes.
    pub fn feed(&mut self, len: u32, abs_off: f64) -> u32 {
        self.inner.feed(len, abs_off as u64)
    }

    /// Finish shard (flush carry). Call after all feeds.
    pub fn end_shard(&mut self) {
        self.inner.end_shard();
    }

    pub fn slow_query_count(&self) -> u32 {
        self.inner.slow_query_count()
    }

    pub fn total_lines(&self) -> u32 {
        self.inner.total_lines as u32
    }

    /// The dashboard report for the queries that pass the filters, as JSON.
    #[allow(clippy::too_many_arguments)]
    pub fn reaggregate(
        &self,
        op: &str,
        issue: &str,
        min_duration_ms: u32,
        collection: &str,
        search: &str,
        user: &str,
        client: &str,
        date: &str,
        order: &str,
    ) -> String {
        let filters = Filters {
            op,
            issue,
            min_duration_ms,
            collection,
            search,
            user,
            client,
            date,
            order,
        };
        reagg::reaggregate(&self.inner, &filters)
    }

    /// One shape, collection, client, user or index within the filters, as JSON.
    #[allow(clippy::too_many_arguments)]
    pub fn detail(
        &self,
        op: &str,
        issue: &str,
        min_duration_ms: u32,
        collection: &str,
        search: &str,
        user: &str,
        client: &str,
        date: &str,
        kind: &str,
        key: &str,
    ) -> String {
        let filters = Filters {
            op,
            issue,
            min_duration_ms,
            collection,
            search,
            user,
            client,
            date,
            order: "duration",
        };
        reagg::detail(&self.inner, &filters, kind, key)
    }

    /// What a user did in time order, one page of it, as JSON.
    #[allow(clippy::too_many_arguments)]
    pub fn user_log(
        &self,
        op: &str,
        issue: &str,
        min_duration_ms: u32,
        collection: &str,
        search: &str,
        user: &str,
        client: &str,
        date: &str,
        name: &str,
        kind: &str,
        oldest_first: bool,
        offset: u32,
        limit: u32,
    ) -> String {
        let filters = Filters {
            op,
            issue,
            min_duration_ms,
            collection,
            search,
            user,
            client,
            date,
            order: "time",
        };
        let query = LogQuery {
            name,
            kind,
            oldest_first,
            offset: offset as usize,
            limit: limit as usize,
        };
        reagg::user_log(&self.inner, &filters, &query)
    }

    /// The raw log line of a query (`"query"`) or event (`"event"`), as JSON.
    pub fn log_line(&self, kind: &str, index: u32) -> String {
        reagg::log_line(&self.inner, kind, index)
    }

    /// Encode shard data into compact transferable byte array for web worker messaging
    pub fn encode_shard(&mut self) -> Vec<u8> {
        self.inner.encode_shard()
    }

    /// Merge shard byte array directly into this engine
    pub fn merge_shard_bytes(&mut self, data: &[u8]) {
        let _ = self.inner.merge_shard_bytes(data);
    }

    /// Merge another MongoEngine into this one
    pub fn merge(&mut self, other: MongoEngine) {
        self.inner.merge(other.inner);
    }
}

// Native Rust methods (not exposed to JavaScript via wasm-bindgen glue to prevent slow JS copies)
impl MongoEngine {
    /// An engine for one shard. `records` is shared by shards that are all merged afterwards.
    pub fn for_shard(records: Option<std::sync::Arc<Records>>) -> Self {
        let mut engine = Self::new();
        engine.inner.samples.records = records;
        engine
    }

    /// Parse shard slice [shard_start..shard_end] with lookahead up to MONGO_LINE_EXTEND.
    /// Used natively by the desktop app's worker threads with zero-copy memory-mapped slices.
    pub fn parse_shard(
        &mut self,
        slice: &[u8],
        shard_start: f64,
        shard_end: f64,
        file_size: f64,
    ) -> usize {
        self.inner.parse_shard(
            slice,
            shard_start as usize,
            shard_end as usize,
            file_size as usize,
        )
    }

    /// Feed a byte slice directly. Used natively by the desktop app with memory-mapped slices.
    pub fn feed_slice(&mut self, data: &[u8]) -> u32 {
        self.inner.feed_slice(data)
    }
}

impl Default for MongoEngine {
    fn default() -> Self {
        Self::new()
    }
}
