//! PM2P partial wire format: encoding and partial merging.

use super::aggregate::Slots;
use super::{CronEv, DailyAcc, DecodedSummary, HourlyAcc};
use request_core::{LATENCY_BINS, RelHist, latency_bin_of_key};
use simd_core::HashMap;
use std::collections::hash_map::Entry;

pub(super) const PARTIAL_MAGIC: u32 = 0x504D3250;
const HOURLY_MAGIC: u32 = 0x504D3248;
const DAILY_MAGIC: u32 = 0x504D3244;
pub(super) const WIRE_VERSION: u16 = 1;

pub fn encode_dates_vec(dates: &[[u8; 10]]) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(&(dates.len() as u32).to_le_bytes());
    for date in dates {
        write_bytes(&mut out, date);
    }
    out
}

pub fn encode_cron_vec(cron_events: &[CronEv]) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(&(cron_events.len() as u32).to_le_bytes());
    for event in cron_events {
        out.push(event.event);
        write_bytes(&mut out, &event.name);
        match &event.ts {
            Some(timestamp) => {
                out.push(1);
                write_bytes(&mut out, timestamp);
            }
            None => out.push(0),
        }
        match event.duration_ms {
            Some(duration) => {
                out.push(1);
                out.extend_from_slice(&duration.to_le_bytes());
            }
            None => out.push(0),
        }
    }
    out
}

pub fn encode_unmatched_vec(unmatched_sample: &[Vec<u8>]) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(&(unmatched_sample.len() as u32).to_le_bytes());
    for sample in unmatched_sample {
        write_bytes(&mut out, sample);
    }
    out
}

pub fn encode_hourly_vec(buckets: &[HourlyAcc]) -> Vec<u8> {
    let mut out = Vec::with_capacity(16 + buckets.len() * 32);
    out.extend_from_slice(&HOURLY_MAGIC.to_le_bytes());
    out.extend_from_slice(&WIRE_VERSION.to_le_bytes());
    out.extend_from_slice(&(buckets.len() as u16).to_le_bytes());
    for bucket in buckets {
        out.extend_from_slice(&bucket.count.to_le_bytes());
        out.extend_from_slice(&bucket.error_count.to_le_bytes());
        out.extend_from_slice(&bucket.sum.to_le_bytes());
        out.extend_from_slice(&bucket.max.to_le_bytes());
        write_bytes(&mut out, &bucket.sketch.to_wire());
    }
    out
}

pub fn encode_daily_vec(accs: &[DailyAcc]) -> Vec<u8> {
    let mut out = Vec::with_capacity(16 + accs.len() * (32 + 24 * 32));
    out.extend_from_slice(&DAILY_MAGIC.to_le_bytes());
    out.extend_from_slice(&WIRE_VERSION.to_le_bytes());
    out.extend_from_slice(&(accs.len() as u16).to_le_bytes());
    for acc in accs {
        out.extend_from_slice(&acc.date); // 10 bytes
        out.extend_from_slice(&[0u8; 2]); // pad to 12 bytes
        out.extend_from_slice(&acc.count.to_le_bytes());
        out.extend_from_slice(&acc.error_count.to_le_bytes());
        out.extend_from_slice(&acc.slow_count.to_le_bytes());
        out.extend_from_slice(&acc.sum.to_le_bytes());
        out.extend_from_slice(&acc.max.to_le_bytes());
        write_bytes(&mut out, &acc.sketch.to_wire());
        for bucket in &acc.hourly {
            out.extend_from_slice(&bucket.count.to_le_bytes());
            out.extend_from_slice(&bucket.error_count.to_le_bytes());
            out.extend_from_slice(&bucket.sum.to_le_bytes());
            out.extend_from_slice(&bucket.max.to_le_bytes());
            write_bytes(&mut out, &bucket.sketch.to_wire());
        }
    }
    out
}

pub(super) fn write_bytes(out: &mut Vec<u8>, bytes: &[u8]) {
    out.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
    out.extend_from_slice(bytes);
}

/// The wire-level fields of one shard's filtered endpoint aggregation.
pub(super) struct PartialWire<'a> {
    pub(super) mode: u8,
    pub(super) endpoints: &'a Slots,
    pub(super) norm_bytes: &'a [u8],
    pub(super) norm_off: &'a [u32],
    pub(super) norm_len: &'a [u16],
    pub(super) summary: Option<&'a DecodedSummary>,
    pub(super) matched: u32,
    pub(super) unmatched: u32,
}

impl PartialWire<'_> {
    /// Encode this shard's filtered endpoints as a PM2P partial.
    pub(super) fn encode(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(64);
        out.extend_from_slice(&PARTIAL_MAGIC.to_le_bytes());
        out.extend_from_slice(&WIRE_VERSION.to_le_bytes());
        out.push(self.mode);
        out.push(if self.summary.is_some() { 1u8 } else { 0u8 });
        out.extend_from_slice(&0u32.to_le_bytes()); // Patched after visiting slots.
        out.extend_from_slice(&self.matched.to_le_bytes());
        out.extend_from_slice(&self.unmatched.to_le_bytes());

        if let Some(summary) = self.summary {
            out.extend_from_slice(&summary.sum.to_le_bytes());
            out.extend_from_slice(&summary.max.to_le_bytes());
            out.extend_from_slice(&summary.errors.to_le_bytes());
            out.extend_from_slice(&summary.slow.to_le_bytes());
            write_bytes(&mut out, &summary.sketch.to_wire());
        }

        let mut endpoint_count = 0u32;
        self.endpoints.for_each(|norm_id, endpoint| {
            endpoint_count += 1;
            out.push(endpoint.method());
            out.extend_from_slice(&[0, 0, 0]);
            out.extend_from_slice(&endpoint.count.to_le_bytes());
            out.extend_from_slice(&endpoint.sum.to_le_bytes());
            let min = if endpoint.count > 0 {
                endpoint.min
            } else {
                0.0
            };
            let max = if endpoint.count > 0 {
                endpoint.max
            } else {
                0.0
            };
            out.extend_from_slice(&min.to_le_bytes());
            out.extend_from_slice(&max.to_le_bytes());
            out.extend_from_slice(&endpoint.error_count.to_le_bytes());
            let offset = self.norm_off[norm_id as usize] as usize;
            let length = self.norm_len[norm_id as usize] as usize;
            write_bytes(&mut out, &self.norm_bytes[offset..offset + length]);
            endpoint.sketch.write_wire(&mut out);
        });
        out[8..12].copy_from_slice(&endpoint_count.to_le_bytes());
        out
    }
}

/// Bounds-checked cursor over a length-prefixed wire buffer.
pub(super) struct WireReader<'a> {
    buf: &'a [u8],
    off: usize,
}

impl<'a> WireReader<'a> {
    pub(super) fn new(buf: &'a [u8]) -> Self {
        Self { buf, off: 0 }
    }

    pub(super) fn take(&mut self, len: usize) -> Option<&'a [u8]> {
        let end = self.off.checked_add(len)?;
        let out = self.buf.get(self.off..end)?;
        self.off = end;
        Some(out)
    }

    pub(super) fn u8(&mut self) -> Option<u8> {
        self.take(1).map(|bytes| bytes[0])
    }

    pub(super) fn u16(&mut self) -> Option<u16> {
        let bytes = self.take(2)?;
        Some(u16::from_le_bytes([bytes[0], bytes[1]]))
    }

    pub(super) fn u32(&mut self) -> Option<u32> {
        let bytes = self.take(4)?;
        Some(u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
    }

    pub(super) fn f32(&mut self) -> Option<f32> {
        let bytes = self.take(4)?;
        Some(f32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
    }

    pub(super) fn f64(&mut self) -> Option<f64> {
        let bytes = self.take(8)?;
        Some(f64::from_le_bytes([
            bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
        ]))
    }

    /// A `u32`-length-prefixed byte string.
    pub(super) fn bytes(&mut self) -> Option<&'a [u8]> {
        let len = self.u32()? as usize;
        self.take(len)
    }

    /// A `u32`-length-prefixed [`RelHist`] wire.
    pub(super) fn sketch(&mut self) -> Option<RelHist> {
        RelHist::from_wire(self.bytes()?)
    }
}

/// One endpoint's accumulators while partials are merged by `(method, path)`.
struct MergedEndpoint {
    count: u32,
    sum: f64,
    min: f32,
    max: f32,
    error_count: u32,
    sketch: RelHist,
}

impl MergedEndpoint {
    fn merge(&mut self, other: Self) {
        self.count += other.count;
        self.sum += other.sum;
        if other.min < self.min {
            self.min = other.min;
        }
        if other.max > self.max {
            self.max = other.max;
        }
        self.error_count += other.error_count;
        self.sketch.merge(&other.sketch);
    }
}

/// Accumulator for the PM2P partials being merged into one.
struct MergedPartials {
    mode: u8,
    has_summary: bool,
    matched: u32,
    unmatched: u32,
    sum: f64,
    max: f32,
    errors: u32,
    slow: u32,
    sketch: RelHist,
    endpoints: HashMap<(u8, Vec<u8>), MergedEndpoint>,
}

impl MergedPartials {
    fn new() -> Self {
        Self {
            mode: 0,
            has_summary: false,
            matched: 0,
            unmatched: 0,
            sum: 0.0,
            max: 0.0,
            errors: 0,
            slow: 0,
            sketch: RelHist::default(),
            endpoints: HashMap::with_capacity_and_hasher(512, Default::default()),
        }
    }

    fn absorb(&mut self, partial: &[u8]) {
        let mut reader = WireReader::new(partial);
        if reader.u32() != Some(PARTIAL_MAGIC) {
            return;
        }
        let (Some(_version), Some(mode), Some(flags), Some(endpoint_count)) =
            (reader.u16(), reader.u8(), reader.u8(), reader.u32())
        else {
            return;
        };
        let (Some(matched), Some(unmatched)) = (reader.u32(), reader.u32()) else {
            return;
        };
        self.mode = mode;
        self.matched += matched;
        self.unmatched += unmatched;
        if flags & 1 != 0 {
            self.absorb_summary(&mut reader);
        }
        for _ in 0..endpoint_count {
            let Some(endpoint) = read_endpoint(&mut reader) else {
                break;
            };
            self.merge_endpoint(endpoint);
        }
    }

    fn absorb_summary(&mut self, reader: &mut WireReader) {
        let (Some(sum), Some(max), Some(errors), Some(slow), Some(sketch)) = (
            reader.f64(),
            reader.f32(),
            reader.u32(),
            reader.u32(),
            reader.sketch(),
        ) else {
            return;
        };
        self.has_summary = true;
        self.sum += sum;
        if max > self.max {
            self.max = max;
        }
        self.errors += errors;
        self.slow += slow;
        self.sketch.merge(&sketch);
    }

    fn merge_endpoint(&mut self, (method, path, endpoint): (u8, Vec<u8>, MergedEndpoint)) {
        match self.endpoints.entry((method, path)) {
            Entry::Vacant(slot) => {
                slot.insert(endpoint);
            }
            Entry::Occupied(mut slot) => slot.get_mut().merge(endpoint),
        }
    }

    fn encode(self) -> Vec<u8> {
        let mut out = Vec::with_capacity(64 + self.endpoints.len() * 128);
        out.extend_from_slice(&PARTIAL_MAGIC.to_le_bytes());
        out.extend_from_slice(&WIRE_VERSION.to_le_bytes());
        out.push(self.mode);
        out.push(if self.has_summary { 1u8 } else { 0u8 });
        out.extend_from_slice(&(self.endpoints.len() as u32).to_le_bytes());
        out.extend_from_slice(&self.matched.to_le_bytes());
        out.extend_from_slice(&self.unmatched.to_le_bytes());
        if self.has_summary {
            out.extend_from_slice(&self.sum.to_le_bytes());
            out.extend_from_slice(&self.max.to_le_bytes());
            out.extend_from_slice(&self.errors.to_le_bytes());
            out.extend_from_slice(&self.slow.to_le_bytes());
            write_bytes(&mut out, &self.sketch.to_wire());
        }

        let mut sorted: Vec<((u8, Vec<u8>), MergedEndpoint)> = self.endpoints.into_iter().collect();
        sorted.sort_unstable_by(|left, right| {
            left.0
                .1
                .cmp(&right.0.1)
                .then_with(|| left.0.0.cmp(&right.0.0))
        });
        for ((method, path), endpoint) in sorted {
            out.push(method);
            out.extend_from_slice(&[0, 0, 0]);
            out.extend_from_slice(&endpoint.count.to_le_bytes());
            out.extend_from_slice(&endpoint.sum.to_le_bytes());
            out.extend_from_slice(&endpoint.min.to_le_bytes());
            out.extend_from_slice(&endpoint.max.to_le_bytes());
            out.extend_from_slice(&endpoint.error_count.to_le_bytes());
            write_bytes(&mut out, &path);
            write_bytes(&mut out, &endpoint.sketch.to_wire());
        }
        out
    }
}

/// Read one `method`, pad, counters, `path`, [`RelHist`] endpoint record.
fn read_endpoint(reader: &mut WireReader) -> Option<(u8, Vec<u8>, MergedEndpoint)> {
    let method = reader.u8()?;
    reader.take(3)?;
    let count = reader.u32()?;
    let sum = reader.f64()?;
    let min = reader.f32()?;
    let max = reader.f32()?;
    let error_count = reader.u32()?;
    let path = reader.bytes()?.to_vec();
    let sketch = reader.sketch().unwrap_or_default();
    Some((
        method,
        path,
        MergedEndpoint {
            count,
            sum,
            min,
            max,
            error_count,
            sketch,
        },
    ))
}

pub fn merge_pm2_partials(partials: &[Vec<u8>]) -> Vec<u8> {
    if partials.is_empty() {
        return Vec::new();
    }
    if partials.len() == 1 {
        return partials[0].clone();
    }
    let mut merged = MergedPartials::new();
    for partial in partials {
        merged.absorb(partial);
    }
    merged.encode()
}

/// One API row while partial wires are merged into columns. Its sketch stays in the
/// wires as runs of sorted `(key, count)` buckets.
struct ColumnRow {
    method: u8,
    count: f64,
    sum: f64,
    min: f32,
    max: f32,
    errors: f64,
    sketch_count: f64,
    /// First bucket run as (byte offset into the wires, bucket count).
    run: (usize, usize),
    more_runs: Vec<(usize, usize)>,
}

/// Bucket key of a quantile that no bucket reaches: the browser reads it as 0.
const NO_KEY: i32 = i32::MIN;

/// Bucket keys of p50/p90/p95/p99 over the merged runs, with the browser's bucket walk
/// (`RelHist.quantiles4`): the first bucket whose cumulative count passes
/// `q * (count - 1)`, else the largest key.
fn run_quantile_keys(wires: &[u8], runs: &[(usize, usize)], count: f64) -> [i32; 4] {
    let key_at =
        |o: usize| i32::from_le_bytes([wires[o], wires[o + 1], wires[o + 2], wires[o + 3]]);
    let count_at =
        |o: usize| u32::from_le_bytes([wires[o + 4], wires[o + 5], wires[o + 6], wires[o + 7]]);
    let thresholds = [0.5, 0.9, 0.95, 0.99].map(|q| q * (count - 1.0));
    let mut keys = [NO_KEY; 4];
    let mut found = 0;
    let mut cursors: Vec<(usize, usize)> = runs
        .iter()
        .map(|&(offset, n)| (offset, offset + n * 8))
        .collect();
    let mut last_key = NO_KEY;
    for &(offset, n) in runs {
        if n > 0 {
            last_key = last_key.max(key_at(offset + (n - 1) * 8));
        }
    }
    let mut rank = 0.0;
    loop {
        let mut next: Option<usize> = None;
        let mut key = 0;
        for (r, &(cursor, end)) in cursors.iter().enumerate() {
            if cursor >= end {
                continue;
            }
            let k = key_at(cursor);
            if next.is_none() || k < key {
                next = Some(r);
                key = k;
            }
        }
        let Some(r) = next else { break };
        let next_rank = rank + f64::from(count_at(cursors[r].0));
        cursors[r].0 += 8;
        while found < 4 && next_rank > thresholds[found] {
            keys[found] = key;
            found += 1;
        }
        if found == 4 {
            break;
        }
        rank = next_rank;
    }
    for slot in keys.iter_mut().skip(found) {
        *slot = last_key;
    }
    keys
}

/// Merge PM2P partials (concatenated, `lengths` bytes each) into API columns for the
/// browser. Rows are keyed by method and decoded path and keep the order of first
/// appearance; a method code of `method_count` or more counts as `get_index`. A path that
/// is not valid UTF-8 is decoded like the browser's `TextDecoder` (replacement characters,
/// one leading byte order mark dropped).
///
/// Output: row count (u32), then per row 64 bytes — method (u8), 3 pad bytes, 4 unused
/// bytes, count, sum (f64), min, max (f32), errors, sketch count (f64), and the p50, p90,
/// p95 and p99 bucket keys (i32, [`NO_KEY`] when no bucket qualifies) — then per row
/// [`LATENCY_BINS`] latency histogram counts (u32), then the paths as UTF-8 joined by
/// newlines. Returns `None` for a malformed partial.
pub fn merge_pm2_columns(
    wires: &[u8],
    lengths: &[u32],
    method_count: u8,
    get_index: u8,
) -> Option<Vec<u8>> {
    let mut rows: Vec<ColumnRow> = Vec::new();
    let mut paths: Vec<std::borrow::Cow<'_, str>> = Vec::new();
    let mut by_path: Vec<HashMap<std::borrow::Cow<'_, str>, u32>> =
        vec![HashMap::default(); usize::from(method_count.max(get_index)) + 1];
    let mut start = 0usize;
    for &length in lengths {
        let end = start.checked_add(length as usize)?;
        let wire = wires.get(start..end)?;
        let mut reader = WireReader::new(wire);
        if reader.u32()? != PARTIAL_MAGIC {
            return None;
        }
        let (_version, _mode, flags) = (reader.u16()?, reader.u8()?, reader.u8()?);
        let endpoint_count = reader.u32()?;
        reader.take(8)?; // matched, unmatched
        if flags & 1 != 0 {
            reader.take(20)?; // sum, max, errors, slow
            reader.bytes()?; // sketch
        }
        for _ in 0..endpoint_count {
            let code = reader.u8()?;
            reader.take(3)?;
            let count = reader.u32()?;
            let sum = reader.f64()?;
            let min = reader.f32()?;
            let max = reader.f32()?;
            let errors = reader.u32()?;
            let path_bytes = reader.bytes()?;
            let sketch = reader.bytes()?;
            if sketch.len() < 8 {
                return None;
            }
            let sketch_count = u32::from_le_bytes([sketch[0], sketch[1], sketch[2], sketch[3]]);
            let buckets = u32::from_le_bytes([sketch[4], sketch[5], sketch[6], sketch[7]]) as usize;
            if sketch.len() < 8 + buckets * 8 {
                return None;
            }
            let run = (
                sketch.as_ptr() as usize - wires.as_ptr() as usize + 8,
                buckets,
            );

            let method = if code < method_count { code } else { get_index };
            let path = if path_bytes.is_ascii() {
                // SAFETY: ASCII bytes are valid UTF-8.
                std::borrow::Cow::Borrowed(unsafe { std::str::from_utf8_unchecked(path_bytes) })
            } else {
                let text = path_bytes
                    .strip_prefix(b"\xEF\xBB\xBF")
                    .unwrap_or(path_bytes);
                String::from_utf8_lossy(text)
            };
            let map = &mut by_path[method as usize];
            match map.get(path.as_ref()) {
                Some(&index) => {
                    let row = &mut rows[index as usize];
                    row.count += f64::from(count);
                    row.sum += sum;
                    if min < row.min {
                        row.min = min;
                    }
                    if max > row.max {
                        row.max = max;
                    }
                    row.errors += f64::from(errors);
                    row.sketch_count += f64::from(sketch_count);
                    row.more_runs.push(run);
                }
                None => {
                    map.insert(path.clone(), rows.len() as u32);
                    paths.push(path);
                    rows.push(ColumnRow {
                        method,
                        count: f64::from(count),
                        sum,
                        min,
                        max,
                        errors: f64::from(errors),
                        sketch_count: f64::from(sketch_count),
                        run,
                        more_runs: Vec::new(),
                    });
                }
            }
        }
        start = end;
    }

    let paths_len: usize = paths.iter().map(|path| path.len() + 1).sum();
    let mut out = Vec::with_capacity(4 + rows.len() * (64 + LATENCY_BINS * 4) + paths_len);
    out.extend_from_slice(&(rows.len() as u32).to_le_bytes());
    let mut runs: Vec<(usize, usize)> = Vec::new();
    for row in &rows {
        let keys = if row.sketch_count > 0.0 {
            runs.clear();
            runs.push(row.run);
            runs.extend_from_slice(&row.more_runs);
            run_quantile_keys(wires, &runs, row.sketch_count)
        } else {
            [NO_KEY; 4]
        };
        out.extend_from_slice(&[row.method, 0, 0, 0, 0, 0, 0, 0]);
        out.extend_from_slice(&row.count.to_le_bytes());
        out.extend_from_slice(&row.sum.to_le_bytes());
        out.extend_from_slice(&row.min.to_le_bytes());
        out.extend_from_slice(&row.max.to_le_bytes());
        out.extend_from_slice(&row.errors.to_le_bytes());
        out.extend_from_slice(&row.sketch_count.to_le_bytes());
        for key in keys {
            out.extend_from_slice(&key.to_le_bytes());
        }
    }
    for row in &rows {
        let mut bins = [0u32; LATENCY_BINS];
        for &(offset, n) in std::iter::once(&row.run).chain(&row.more_runs) {
            for o in (offset..offset + n * 8).step_by(8) {
                let key = i32::from_le_bytes([wires[o], wires[o + 1], wires[o + 2], wires[o + 3]]);
                let count =
                    u32::from_le_bytes([wires[o + 4], wires[o + 5], wires[o + 6], wires[o + 7]]);
                bins[latency_bin_of_key(key)] += count;
            }
        }
        for count in bins {
            out.extend_from_slice(&count.to_le_bytes());
        }
    }
    for (i, path) in paths.iter().enumerate() {
        if i > 0 {
            out.push(b'\n');
        }
        out.extend_from_slice(path.as_bytes());
    }
    Some(out)
}
