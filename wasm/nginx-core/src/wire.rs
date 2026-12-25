//! A shard's aggregate as its worker hands it on. Whole group maps cross over, so that rankings
//! and distinct counts are exact once all shards are merged.

use wire_core::{Reader, Wire, wire};

use crate::Partial;
use crate::aggregate::{
    Counts, Diagnostics, ErrorAcc, Histogram, Metrics, Request, Table, TimingAcc,
};

wire! {
    Partial {
        summary, endpoints, times, clients, referrers, agents, statuses, families, errors,
        any_status, requests, dates, methods, diagnostics,
    }
    Metrics { counts, request, upstream }
    Counts { count, errors, server_errors, bytes }
    TimingAcc { count, sum, min, max, hist }
    ErrorAcc { count, first, last, clients }
    Request {
        rank, t, status, body_bytes, request_ms, upstream_ms, method, path, client, referrer,
        agent,
    }
    Diagnostics {
        total_lines, matched_lines, unmatched_count, invalid_timing_count, unmatched_sample,
    }
}

impl Wire for Histogram {
    fn write(&self, out: &mut Vec<u8>) {
        self.buckets().write(out);
    }
    fn read(reader: &mut Reader) -> Option<Self> {
        let mut histogram = Self::default();
        for _ in 0..reader.length()? {
            histogram.add(Wire::read(reader)?, Wire::read(reader)?);
        }
        Some(histogram)
    }
}

impl<V: Wire + Default> Wire for Table<V> {
    fn write(&self, out: &mut Vec<u8>) {
        (self.len() as u32).write(out);
        for (name, value) in self.iter() {
            (name.len() as u32).write(out);
            out.extend_from_slice(name.as_bytes());
            value.write(out);
        }
    }
    fn read(reader: &mut Reader) -> Option<Self> {
        let mut table = Self::default();
        for _ in 0..reader.length()? {
            let length = reader.length()?;
            let name = str::from_utf8(reader.take(length)?).ok()?;
            *table.value(name.as_bytes()) = V::read(reader)?;
        }
        Some(table)
    }
}
