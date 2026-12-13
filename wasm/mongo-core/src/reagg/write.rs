//! JSON and percentile helpers for the report.

use std::fmt::{Display, Write};

/// A JSON text under construction. Commas are placed by looking at what was written last.
pub(super) struct Json(String);

impl Json {
    pub fn with_capacity(capacity: usize) -> Self {
        Self(String::with_capacity(capacity))
    }

    pub fn finish(self) -> String {
        self.0
    }

    fn separate(&mut self) {
        if !matches!(self.0.as_bytes().last(), None | Some(b'{' | b'[' | b':')) {
            self.0.push(',');
        }
    }

    pub fn key(&mut self, name: &str) -> &mut Self {
        self.separate();
        self.0.push('"');
        self.0.push_str(name);
        self.0.push_str("\":");
        self
    }

    pub fn number(&mut self, value: impl Display) -> &mut Self {
        self.separate();
        let _ = write!(self.0, "{value}");
        self
    }

    pub fn string(&mut self, value: &str) -> &mut Self {
        self.separate();
        self.0.push('"');
        let mut written = 0;
        for (index, byte) in value.bytes().enumerate() {
            if byte >= 0x20 && byte != b'"' && byte != b'\\' {
                continue;
            }
            self.0.push_str(&value[written..index]);
            let _ = match byte {
                b'"' => self.0.write_str("\\\""),
                b'\\' => self.0.write_str("\\\\"),
                _ => write!(self.0, "\\u{byte:04x}"),
            };
            written = index + 1;
        }
        self.0.push_str(&value[written..]);
        self.0.push('"');
        self
    }

    pub fn object(&mut self, body: impl FnOnce(&mut Self)) -> &mut Self {
        self.separate();
        self.0.push('{');
        body(self);
        self.0.push('}');
        self
    }

    pub fn array<T>(
        &mut self,
        items: impl IntoIterator<Item = T>,
        mut item: impl FnMut(&mut Self, T),
    ) -> &mut Self {
        self.separate();
        self.0.push('[');
        for value in items {
            item(self, value);
        }
        self.0.push(']');
        self
    }
}

/// Nearest-rank percentiles in ascending order of `percents`, without a full sort.
pub(super) fn percentiles<const N: usize>(values: &mut [u32], percents: [f64; N]) -> [u32; N] {
    let mut result = [0; N];
    if values.is_empty() {
        return result;
    }
    let ranks = percents
        .map(|percent| ((values.len() as f64 * percent / 100.0).ceil() as usize).saturating_sub(1));
    let mut end = values.len();
    for index in (0..N).rev() {
        if index + 1 < N && ranks[index] == ranks[index + 1] {
            result[index] = result[index + 1];
            continue;
        }
        result[index] = *values[..end].select_nth_unstable(ranks[index]).1;
        end = ranks[index];
    }
    result
}
