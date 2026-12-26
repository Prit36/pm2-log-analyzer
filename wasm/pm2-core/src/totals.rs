//! What sets of requests add up to.

use request_core::Latencies;
use wire_core::wire;

/// Requests that take this long are slow.
const SLOW_MS: f32 = 3000.0;
/// The latency bucket of a request that logged no usable duration.
pub(crate) const NO_LATENCY: i16 = i16::MIN;

#[derive(Clone, Debug, Default)]
pub struct Totals {
    pub count: u32,
    pub errors: u32,
    pub slow: u32,
    pub sum: f64,
    pub max: f32,
    pub latencies: Latencies,
}
wire!(Totals {
    count,
    errors,
    slow,
    sum,
    max,
    latencies
});

impl Totals {
    #[inline(always)]
    pub(crate) fn add(&mut self, status: u16, duration: f32, latency_key: i16) {
        self.count += 1;
        self.errors += u32::from(status >= 400);
        self.slow += u32::from(duration >= SLOW_MS);
        self.sum += f64::from(duration);
        // Faster on Wasm than `f32::max`.
        if duration > self.max {
            self.max = duration;
        }
        if latency_key != NO_LATENCY {
            self.latencies.add(latency_key, 1);
        }
    }

    pub(crate) fn merge(&mut self, other: &Self) {
        self.count += other.count;
        self.errors += other.errors;
        self.slow += other.slow;
        self.sum += other.sum;
        self.max = self.max.max(other.max);
        self.latencies.merge(&other.latencies);
    }

    pub(crate) fn average(&self) -> f64 {
        average(self.sum, self.count)
    }
}

pub(crate) fn average(sum: f64, count: u32) -> f64 {
    if count > 0 {
        sum / f64::from(count)
    } else {
        0.0
    }
}

/// `YYYY-MM-DD`
pub type Date = [u8; 10];

/// The requests of one hour of one day.
#[derive(Clone, Debug)]
pub struct Hour {
    /// `None` if their lines have no timestamp.
    pub date: Option<Date>,
    /// Above 23 if they have none, or an impossible one.
    pub hour: u8,
    pub totals: Totals,
}
wire!(Hour { date, hour, totals });
