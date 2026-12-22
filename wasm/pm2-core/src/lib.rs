//! PM2 log analyzer Wasm core: parse bytes → columnar store → filter reagg.

pub use relhist::{EndpointHist, RelHist};
pub use normalize::{NormalizeMode, normalize_into};
pub use relhist::{LATENCY_BINS, LATENCY_BIN_EDGES_MS, latency_bin_of_key, relhist_key};
pub use store::{
    decode_pm2_partial, encode_cron_vec, encode_daily_vec, encode_dates_vec, encode_hourly_vec,
    encode_unmatched_vec, merge_decoded_partials, merge_pm2_columns, merge_pm2_partials,
    merge_two_decoded, CronEv,
    DailyAcc, DecodedEndpoint, DecodedPartial, DecodedSummary, Engine, EndpointDetail, HourCell,
    HourlyAcc, PathStat, StatusStat, TimelineBucket,
};

mod normalize;
mod parse;
mod relhist;
mod store;

#[cfg(all(feature = "wasm-bindings", target_arch = "wasm32"))]
use wasm_bindgen::prelude::*;

/// Merge shard PM2P partials into browser API columns; see [`store::merge_pm2_columns`].
#[cfg(all(feature = "wasm-bindings", target_arch = "wasm32"))]
#[wasm_bindgen(js_name = merge_pm2_columns)]
pub fn merge_pm2_columns_wasm(
    wires: &[u8],
    lengths: &[u32],
    method_count: u8,
    get_index: u8,
) -> Result<Vec<u8>, JsValue> {
    merge_pm2_columns(wires, lengths, method_count, get_index)
        .ok_or_else(|| JsValue::from_str("bad PM2P partial"))
}

/// Opaque engine handle for JS.
#[cfg(feature = "wasm-bindings")]
#[cfg_attr(target_arch = "wasm32", wasm_bindgen)]
pub struct Pm2Engine {
    inner: Engine,
}

#[cfg(feature = "wasm-bindings")]
impl Pm2Engine {
    pub fn inner(&self) -> &Engine {
        &self.inner
    }

    pub fn reaggregate_decoded(
        &mut self,
        normalize_mode: u8,
        status_family: u8,
        min_ms: f32,
        date_filter: &[u8],
        need_summary: bool,
    ) -> DecodedPartial {
        self.inner
            .reaggregate_decoded(normalize_mode, status_family, min_ms, date_filter, need_summary)
    }

    /// See [`Engine::feed_slice`].
    pub fn feed_slice(&mut self, bytes: &[u8], offset: u64) {
        self.inner.feed_slice(bytes, offset);
    }

    /// See [`Engine::begin_lines`].
    pub fn begin_lines(&mut self, bytes: usize) {
        self.inner.begin_lines(bytes);
    }

    /// See [`Engine::parse_lines`].
    pub fn parse_lines(&mut self, lines: &[u8]) -> (Vec<CronEv>, Vec<Vec<u8>>) {
        self.inner.parse_lines(lines)
    }

    /// See [`Engine::set_ordered`].
    pub fn set_ordered(&mut self, cron_events: Vec<CronEv>, unmatched_sample: Vec<Vec<u8>>) {
        self.inner.set_ordered(cron_events, unmatched_sample);
    }

    /// See [`Engine::endpoint_timeline`].
    pub fn endpoint_timeline_buckets(
        &mut self,
        normalize_mode: u8,
        status_family: u8,
        min_ms: f32,
        date_filter: &[u8],
        method: u8,
        path: &[u8],
    ) -> Vec<TimelineBucket> {
        self.inner
            .endpoint_timeline(normalize_mode, status_family, min_ms, date_filter, method, path)
    }

    /// See [`Engine::endpoint_detail`].
    pub fn endpoint_detail_parts(
        &mut self,
        normalize_mode: u8,
        status_family: u8,
        min_ms: f32,
        date_filter: &[u8],
        method: u8,
        path: &[u8],
    ) -> EndpointDetail {
        self.inner
            .endpoint_detail(normalize_mode, status_family, min_ms, date_filter, method, path)
    }
}

#[cfg(feature = "wasm-bindings")]
#[cfg_attr(target_arch = "wasm32", wasm_bindgen)]
impl Pm2Engine {
    #[cfg_attr(target_arch = "wasm32", wasm_bindgen(constructor))]
    pub fn new() -> Pm2Engine {
        Pm2Engine {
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

    /// Start shard ownership [start, end) within file_size.
    pub fn begin_shard(&mut self, start: f64, end: f64, file_size: f64) {
        self.inner.begin_shard(start as u64, end as u64, file_size as u64);
    }

    /// Parse `len` bytes previously written at ingest_ptr; `abs_off` is file offset of those bytes.
    pub fn feed(&mut self, len: u32, abs_off: f64) -> u32 {
        self.inner.feed(len, abs_off as u64)
    }

    /// Finish shard (flush carry). Call after all feeds.
    pub fn end_shard(&mut self) {
        self.inner.end_shard();
    }

    /// Open stream `id` over `[start, end)` of a `file_size`-byte file, keeping existing columns.
    pub fn begin_stream(&mut self, id: u32, start: f64, end: f64, file_size: f64) {
        self.inner
            .begin_stream(id, start as u64, end as u64, file_size as u64);
    }

    /// Parse `len` bytes written at ingest_ptr as stream `id`, at file offset `abs_off`.
    pub fn feed_stream(&mut self, id: u32, len: u32, abs_off: f64) -> u32 {
        self.inner.feed_stream(id, len, abs_off as u64)
    }

    /// Close stream `id`; returns `[u32 cron length][cron wire][unmatched wire]`.
    pub fn end_stream(&mut self, id: u32) -> Vec<u8> {
        self.inner.end_stream(id)
    }

    /// Prepare normalized paths and the summary for everything parsed so far.
    pub fn settle_streams(&mut self, mode: u8) {
        self.inner.settle_streams(mode);
    }

    /// Build summary and hourly/daily metadata after the last stream ends.
    pub fn finish_streams(&mut self) {
        self.inner.finish_streams();
    }

    /// One-shot parse (copies via wasm-bindgen) — tests / small text only.
    pub fn parse_shard(
        &mut self,
        buf: &[u8],
        shard_start: f64,
        shard_end: f64,
        file_size: f64,
    ) -> u32 {
        self.inner
            .parse_shard(buf, shard_start as usize, shard_end as usize, file_size as usize)
            as u32
    }

    pub fn hit_count(&self) -> u32 {
        self.inner.hit_count() as u32
    }

    pub fn unmatched_count(&self) -> u32 {
        self.inner.unmatched_count()
    }

    pub fn path_count(&self) -> u32 {
        self.inner.path_count() as u32
    }

    /// Lazily build normalize map for one mode (0/1/2). Prefer this over finalize_paths.
    pub fn ensure_mode(&mut self, mode: u8) {
        self.inner.ensure_mode(mode);
    }

    pub fn finalize_paths(&mut self) {
        self.inner.finalize_paths();
    }

    pub fn reaggregate(
        &mut self,
        normalize_mode: u8,
        status_family: u8,
        min_ms: f32,
        date_filter: &[u8],
        need_summary: bool,
    ) -> Vec<u8> {
        self.inner
            .reaggregate(normalize_mode, status_family, min_ms, date_filter, need_summary)
    }

    /// One endpoint's filtered hits by date and hour; see [`store::encode_timeline`].
    pub fn endpoint_timeline(
        &mut self,
        normalize_mode: u8,
        status_family: u8,
        min_ms: f32,
        date_filter: &[u8],
        method: u8,
        path: &[u8],
    ) -> Vec<u8> {
        store::encode_timeline(&self.inner.endpoint_timeline(
            normalize_mode,
            status_family,
            min_ms,
            date_filter,
            method,
            path,
        ))
    }

    /// One endpoint's filtered hits by status and exact path; see
    /// [`store::encode_detail`].
    pub fn endpoint_detail(
        &mut self,
        normalize_mode: u8,
        status_family: u8,
        min_ms: f32,
        date_filter: &[u8],
        method: u8,
        path: &[u8],
    ) -> Vec<u8> {
        store::encode_detail(&self.inner.endpoint_detail(
            normalize_mode,
            status_family,
            min_ms,
            date_filter,
            method,
            path,
        ))
    }

    pub fn path_bytes(&self, path_id: u32) -> Option<Vec<u8>> {
        self.inner.path_bytes_of(path_id as usize)
    }

    pub fn norm_path_bytes(&self, mode: u8, norm_id: u32) -> Option<Vec<u8>> {
        self.inner.norm_path_bytes(mode, norm_id as usize)
    }

    pub fn cron_wire(&self) -> Vec<u8> {
        self.inner.cron_wire()
    }

    pub fn unmatched_sample_wire(&self) -> Vec<u8> {
        self.inner.unmatched_sample_wire()
    }

    pub fn summary_wire(&self) -> Vec<u8> {
        self.inner.summary_wire()
    }

    pub fn hourly_wire(&self) -> Vec<u8> {
        self.inner.hourly_wire()
    }

    pub fn dates_wire(&self) -> Vec<u8> {
        self.inner.dates_wire()
    }

    pub fn daily_wire(&self) -> Vec<u8> {
        self.inner.daily_wire()
    }

    pub fn methods_mask(&self) -> u8 {
        self.inner.methods_mask()
    }
}

#[cfg(feature = "wasm-bindings")]
impl Default for Pm2Engine {
    fn default() -> Self {
        Self::new()
    }
}
