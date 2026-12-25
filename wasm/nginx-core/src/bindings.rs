//! Engine and aggregator handles for JS.

use crate::{Engine, Filters, Partial};

pub struct NginxEngine {
    inner: Engine,
}

js_core::export! {
    impl NginxEngine {
        pub fn new() -> NginxEngine {
            Self {
                inner: Engine::new(),
            }
        }
        pub fn clear(&mut self) {
            self.inner.clear();
        }
        pub fn ingest_ptr(&mut self, len: u32) -> u32 {
            self.inner.ingest_ptr(len)
        }
        pub fn feed(&mut self, len: u32) {
            self.inner.feed(len);
        }
        pub fn end_source(&mut self) {
            self.inner.end_source();
        }
        pub fn hit_count(&self) -> u32 {
            self.inner.hit_count() as u32
        }
        pub fn partial(&mut self, filters_json: &str) -> Result<Vec<u8>, String> {
            let filters: Filters = json_core::parse(filters_json)?;
            Ok(wire_core::encode(&self.inner.aggregate(&filters)))
        }
    }
}

pub struct NginxAggregator {
    inner: Partial,
}

js_core::export! {
    impl NginxAggregator {
        pub fn new() -> NginxAggregator {
            Self {
                inner: Partial::default(),
            }
        }
        pub fn add_partial(&mut self, bytes: &[u8]) -> Result<(), &'static str> {
            self.inner.merge(wire_core::decode(bytes)?);
            Ok(())
        }
        pub fn finish(&mut self, filters_json: &str) -> Result<String, String> {
            let filters: Filters = json_core::parse(filters_json)?;
            let report = std::mem::take(&mut self.inner).finish(&filters);
            Ok(json_core::to_string(&report))
        }
    }
}
