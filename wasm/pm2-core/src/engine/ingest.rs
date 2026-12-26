//! From bytes to requests.

use simd_core::positions;

use super::{Engine, Entry};
use crate::parse::{LineKind, parse_line_bytes};
use crate::totals::Date;

/// The engine settles after this many bytes.
const SETTLE_BYTES: usize = 8 << 20;
/// Unread lines that are kept as samples, and how much of each.
pub(crate) const SAMPLES: usize = 40;
const SAMPLE_LENGTH: usize = 500;
/// `YYYY-MM-DDTHH`
const HOUR_LENGTH: usize = 13;

/// The hour of the last request with a timestamp. Nearly every line repeats it.
#[derive(Default)]
pub(super) struct LastHour {
    stamp: [u8; HOUR_LENGTH],
    hour: u8,
    date: u16,
}

impl Engine {
    /// Parses the next bytes of a log, which may end anywhere.
    pub fn feed(&mut self, bytes: &[u8]) {
        let (cut, start) = self.cut_line.complete(bytes);
        if let Some(line) = cut {
            self.accept_line(&line, 0, line.len());
        }
        let mut line = start;
        for newline in positions(&bytes[start..], b'\n') {
            self.accept_line(bytes, line, start + newline);
            line = start + newline + 1;
        }
        self.cut_line.keep(&bytes[line..]);
        self.unsettled += bytes.len();
        if self.unsettled >= SETTLE_BYTES {
            self.settle();
        }
    }

    /// Ends a log, whose last line may lack a newline.
    pub fn end_log(&mut self) {
        if let Some(line) = self.cut_line.end() {
            self.accept_line(&line, 0, line.len());
        }
        self.settle();
    }

    #[inline(always)]
    fn accept_line(&mut self, bytes: &[u8], start: usize, end: usize) {
        match parse_line_bytes(bytes, start, end) {
            LineKind::Empty => {}
            LineKind::Cron(event) => self.events.cron.push(event),
            LineKind::Http {
                method,
                path_start,
                path_end,
                status,
                duration_ms,
                stamp,
            } => {
                let path = self.paths.intern(&bytes[path_start..path_end]);
                let stamp = stamp.and_then(|at| bytes[at..].first_chunk());
                let (hour, date) = stamp.map_or((u8::MAX, 0), |stamp| self.hour_of(stamp));
                let method = method as u8;
                self.entries
                    .push(Entry::new(path, duration_ms, status, method, hour, date));
                self.methods |= 1 << method;
            }
            LineKind::Unmatched => {
                self.unmatched += 1;
                if self.events.unmatched.len() < SAMPLES {
                    let sample = &bytes[start..end.min(start + SAMPLE_LENGTH)];
                    self.events.unmatched.push(sample.to_vec());
                }
            }
        }
    }

    /// The hour and date id of a timestamp.
    #[inline(always)]
    fn hour_of(&mut self, stamp: &[u8; HOUR_LENGTH]) -> (u8, u16) {
        if *stamp != self.last_hour.stamp {
            let hour = (stamp[11] - b'0') * 10 + (stamp[12] - b'0');
            let date: &Date = stamp.first_chunk().expect("a stamp starts with its date");
            self.last_hour = LastHour {
                stamp: *stamp,
                hour: if hour < 24 { hour } else { u8::MAX },
                date: self.date_id(date),
            };
        }
        (self.last_hour.hour, self.last_hour.date)
    }

    fn date_id(&mut self, date: &Date) -> u16 {
        let known = self.dates.iter().position(|known| known == date);
        let index = known.unwrap_or_else(|| {
            self.dates.push(*date);
            self.dates.len() - 1
        });
        index as u16 + 1
    }
}
