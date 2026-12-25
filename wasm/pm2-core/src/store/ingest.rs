//! Shard ingest: byte windows, carry handling, and per-line acceptance.

use super::{
    Engine, HOUR_STAMP_LEN, INGEST_CAP, LINE_EXTEND, StreamCursor, UNDATED, UNMATCHED_SAMPLE_LEN,
    UNMATCHED_SAMPLE_LIMIT, encode_cron_vec, encode_unmatched_vec,
};
use crate::normalize::NormalizeMode;
use crate::parse::{LineKind, Method, parse_line_bytes};
use simd_core::{find_byte, positions};

impl Engine {
    /// Grow ingest to `len` and return pointer for JS to `memory.set` into.
    pub fn ingest_ptr(&mut self, len: u32) -> u32 {
        let len = (len as usize).min(INGEST_CAP);
        if self.ingest.len() < len {
            self.ingest.resize(len, 0);
        }
        self.ingest.as_mut_ptr() as u32
    }

    pub fn begin_shard(&mut self, start: u64, end: u64, file_size: u64) {
        self.reset_columns();
        self.shard_start = start;
        self.shard_end = end;
        self.file_size = file_size;
        self.skip_partial = start > 0;
        self.parsing = true;
        self.carry.clear();
        self.carry_abs = 0;
        let span = end.saturating_sub(start);
        // The stress corpus stores about one hit per 276 input bytes. Keep a
        // small safety margin without reserving roughly twice the live entries.
        let estimate = span
            .saturating_div(256)
            .saturating_add(65536)
            .min(usize::MAX as u64) as usize;
        self.entries.reserve(estimate);
        self.path_off.reserve(8192);
        self.path_len.reserve(8192);
        self.path_bytes.reserve(262144);
        self.path_table.reserve(8192);
    }

    fn reset_columns(&mut self) {
        self.path_bytes.clear();
        self.path_off.clear();
        self.path_len.clear();
        self.path_table.clear();
        self.path_cache = [super::PathSlot::EMPTY; super::PATH_CACHE_SLOTS];
        self.entries.clear();
        self.hist_keys.clear();
        self.dates.clear();
        self.last_hour_stamp = [0; HOUR_STAMP_LEN];
        self.last_hour = UNDATED;
        self.unmatched_count = 0;
        self.unmatched_sample.clear();
        self.cron_events.clear();
        self.methods_mask = 0;
        for mode_index in 0..3 {
            self.norm_bytes[mode_index].clear();
            self.norm_off[mode_index].clear();
            self.norm_len[mode_index].clear();
            self.norm_table[mode_index].clear();
            self.path_to_norm[mode_index].clear();
            self.mode_ready[mode_index] = false;
        }
        self.hours.clear();
        self.hour_index.clear();
        self.last_path_id = None;
        self.settled = None;
    }

    /// Feed `len` bytes already written at ingest[0..len] starting at absolute `abs_off`.
    pub fn feed(&mut self, len: u32, abs_off: u64) -> u32 {
        let len = (len as usize).min(self.ingest.len());
        let ingest = std::mem::take(&mut self.ingest);
        let added = self.feed_view(&ingest[..len], abs_off);
        self.ingest = ingest;
        added
    }

    /// Feed bytes borrowed from outside the engine (native, zero copy).
    pub fn feed_slice(&mut self, view: &[u8], abs_off: u64) -> u32 {
        self.feed_view(view, abs_off)
    }

    fn feed_view(&mut self, view: &[u8], abs_off: u64) -> u32 {
        let before = self.entries.len();
        let len = view.len();
        let at_file_end = abs_off + len as u64 >= self.file_size;

        let mut index = 0usize;
        if self.skip_partial || !self.carry.is_empty() {
            // Finish the line the last window cut, so every other line is read in place.
            let newline = find_byte(view, b'\n');
            if self.carry.is_empty() {
                self.carry_abs = abs_off;
            }
            self.carry
                .extend_from_slice(&view[..newline.unwrap_or(len)]);
            if newline.is_none() && !at_file_end {
                return 0;
            }
            let line = std::mem::take(&mut self.carry);
            if self.skip_partial {
                self.skip_partial = newline.is_none();
            } else if self.carry_abs < self.shard_end {
                self.accept_line(&line, 0, line.len());
            }
            index = newline.map_or(len, |newline| newline + 1);
        }

        let mut line_start = index;
        for newline in positions(&view[index..], b'\n') {
            let line_end = index + newline;
            let abs_line_start = abs_off + line_start as u64;
            if abs_line_start >= self.shard_end {
                line_start = line_end + 1;
                break;
            }
            self.accept_line(view, line_start, line_end);
            line_start = line_end + 1;
        }

        let abs_line_start = abs_off + line_start as u64;
        if line_start < len && abs_line_start < self.shard_end {
            if at_file_end {
                self.accept_line(view, line_start, len);
            } else {
                self.carry.extend_from_slice(&view[line_start..]);
                self.carry_abs = abs_line_start;
            }
        }

        (self.entries.len() - before) as u32
    }

    pub fn end_shard(&mut self) {
        self.flush_carry();
        self.parsing = false;
        self.ingest.clear();
        self.accumulate_summary();
    }

    /// Accept the final line when it has no trailing newline.
    fn flush_carry(&mut self) {
        if !self.carry.is_empty() {
            let abs_line_start = self.carry_abs;
            if abs_line_start < self.shard_end {
                let buf = std::mem::take(&mut self.carry);
                self.accept_line(&buf, 0, buf.len());
            }
            self.carry.clear();
        }
    }

    /// Open stream `id` owning lines that start in `[start, end)` of a `file_size`-byte file.
    /// Unlike `begin_shard`, existing columns are kept, so many files can share one engine.
    pub fn begin_stream(&mut self, id: u32, start: u64, end: u64, file_size: u64) {
        self.parsing = true;
        // A hint only: streams of unknown length pass huge bounds.
        let span = end.min(file_size).saturating_sub(start);
        self.entries
            .reserve(span.saturating_div(256).min(1 << 20) as usize);
        self.streams.push(StreamCursor {
            id,
            shard_start: start,
            shard_end: end,
            file_size,
            skip_partial: start > 0,
            ..StreamCursor::default()
        });
    }

    /// Swap the per-stream parse state in or out of the engine fields `feed` uses.
    fn exchange_stream(&mut self, cursor: &mut StreamCursor) {
        std::mem::swap(&mut self.shard_start, &mut cursor.shard_start);
        std::mem::swap(&mut self.shard_end, &mut cursor.shard_end);
        std::mem::swap(&mut self.file_size, &mut cursor.file_size);
        std::mem::swap(&mut self.skip_partial, &mut cursor.skip_partial);
        std::mem::swap(&mut self.carry, &mut cursor.carry);
        std::mem::swap(&mut self.carry_abs, &mut cursor.carry_abs);
        std::mem::swap(&mut self.cron_events, &mut cursor.cron_events);
        std::mem::swap(&mut self.unmatched_sample, &mut cursor.unmatched_sample);
    }

    /// Feed `len` bytes written at the ingest window to stream `id`, at file offset `abs_off`.
    pub fn feed_stream(&mut self, id: u32, len: u32, abs_off: u64) -> u32 {
        let Some(index) = self.streams.iter().position(|cursor| cursor.id == id) else {
            return 0;
        };
        let mut cursor = std::mem::take(&mut self.streams[index]);
        self.exchange_stream(&mut cursor);
        let added = self.feed(len, abs_off);
        self.exchange_stream(&mut cursor);
        self.streams[index] = cursor;
        added
    }

    /// Close stream `id` and return its cron events and unmatched sample:
    /// `[cron wire length: u32 LE][cron wire][unmatched wire]`.
    pub fn end_stream(&mut self, id: u32) -> Vec<u8> {
        let mut cursor = match self.streams.iter().position(|cursor| cursor.id == id) {
            Some(index) => self.streams.remove(index),
            None => StreamCursor::default(),
        };
        self.exchange_stream(&mut cursor);
        self.flush_carry();
        self.exchange_stream(&mut cursor);
        let cron = encode_cron_vec(&cursor.cron_events);
        let unmatched = encode_unmatched_vec(&cursor.unmatched_sample);
        let mut out = Vec::with_capacity(4 + cron.len() + unmatched.len());
        out.extend_from_slice(&(cron.len() as u32).to_le_bytes());
        out.extend_from_slice(&cron);
        out.extend_from_slice(&unmatched);
        out
    }

    /// Normalize new paths for `mode` and summarize new entries while other streams
    /// are still decoding, so `finish_streams` and the first reaggregate only see the rest.
    pub fn settle_streams(&mut self, mode: u8) {
        self.ensure_mode(mode);
        self.accumulate_summary();
        self.settle_endpoints(NormalizeMode::from_u8(mode) as usize);
    }

    /// Summarize what is left once every stream has ended.
    pub fn finish_streams(&mut self) {
        self.parsing = false;
        self.ingest = Vec::new();
        self.accumulate_summary();
    }

    /// Get ready for `parse_lines` calls with about `bytes` bytes of log in total.
    pub fn begin_lines(&mut self, bytes: usize) {
        self.begin_shard(0, bytes as u64, 0);
        self.shard_end = u64::MAX;
    }

    /// Parse whole lines from anywhere in a log. Their cron events and unmatched samples
    /// are returned, because only the caller knows how they are ordered.
    pub fn parse_lines(&mut self, lines: &[u8]) -> (Vec<super::CronEv>, Vec<Vec<u8>>) {
        self.feed_slice(lines, 0);
        (
            std::mem::take(&mut self.cron_events),
            std::mem::take(&mut self.unmatched_sample),
        )
    }

    /// Keep the ordered cron events and unmatched samples of a log.
    pub fn set_ordered(&mut self, cron_events: Vec<super::CronEv>, unmatched_sample: Vec<Vec<u8>>) {
        self.cron_events = cron_events;
        self.unmatched_sample = unmatched_sample;
    }

    /// Parse the lines that start in `[shard_start, shard_end)`. Past the start of the file,
    /// `buf` begins one byte before `shard_start`, which tells whether a line starts there.
    pub fn parse_shard(
        &mut self,
        buf: &[u8],
        shard_start: usize,
        shard_end: usize,
        file_size: usize,
    ) -> usize {
        self.begin_shard(shard_start as u64, shard_end as u64, file_size as u64);
        let buf_start = shard_start.saturating_sub(1);
        let read_end = (shard_end + LINE_EXTEND).min(file_size);
        let end = read_end.saturating_sub(buf_start).min(buf.len());
        self.feed_slice(&buf[..end], buf_start as u64);
        self.end_shard();
        self.entries.len()
    }

    #[inline(always)]
    fn accept_line(&mut self, buf: &[u8], line_start: usize, line_end: usize) {
        match parse_line_bytes(buf, line_start, line_end) {
            LineKind::Empty => {}
            LineKind::Cron {
                event,
                name,
                ts,
                duration_ms,
            } => self.cron_events.push(super::CronEv {
                event,
                name,
                ts,
                duration_ms,
            }),
            LineKind::Http {
                method,
                path_start,
                path_end,
                status,
                duration_ms,
                stamp,
            } => self.accept_http_line(
                buf,
                method,
                path_start,
                path_end,
                status,
                duration_ms,
                stamp,
            ),
            LineKind::Unmatched => self.accept_unmatched_line(buf, line_start, line_end),
        }
    }

    #[inline(always)]
    fn accept_http_line(
        &mut self,
        buf: &[u8],
        method: Method,
        path_start: usize,
        path_end: usize,
        status: u16,
        duration_ms: f32,
        stamp: Option<usize>,
    ) {
        let path_id = self.intern_path(&buf[path_start..path_end]);
        let (hour, date_id) = self.intern_stamp(stamp.and_then(|at| buf[at..].first_chunk()));
        self.entries.push(super::PackedEntry::new(
            path_id,
            duration_ms,
            status,
            method as u8,
            hour,
            date_id,
        ));
        self.methods_mask |= 1u8 << (method as u8);
    }

    /// The hour and date id of a timestamp. Nearly every line repeats the hour before it.
    #[inline(always)]
    fn intern_stamp(&mut self, stamp: Option<&[u8; HOUR_STAMP_LEN]>) -> (u8, u16) {
        let Some(stamp) = stamp else {
            return UNDATED;
        };
        if *stamp != self.last_hour_stamp {
            let hour = (stamp[11] - b'0') * 10 + (stamp[12] - b'0');
            let date = *stamp.first_chunk().expect("a stamp starts with its date");
            let date_id = self.intern_date(date);
            self.last_hour_stamp = *stamp;
            self.last_hour = (if hour < 24 { hour } else { u8::MAX }, date_id);
        }
        self.last_hour
    }

    fn accept_unmatched_line(&mut self, buf: &[u8], line_start: usize, line_end: usize) {
        self.unmatched_count += 1;
        if self.unmatched_sample.len() < UNMATCHED_SAMPLE_LIMIT {
            let sample_end = (line_start + UNMATCHED_SAMPLE_LEN).min(line_end);
            self.unmatched_sample
                .push(buf[line_start..sample_end].to_vec());
        }
    }
}
