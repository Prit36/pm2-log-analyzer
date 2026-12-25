//! What the browser's workers call: `src/wasm/pm2Core.ts` declares it.
//!
//! Filters come as JSON. What a worker sends to another one is in the format of `wire_core`,
//! and several of those answers come back as the list that `wireList` makes of them.

use wire_core::{decode, encode};

use crate::{Engine, Reporter};

/// [`Engine`]
pub struct Pm2Engine(Engine);

js_core::export! {
    impl Pm2Engine {
        pub fn new() -> Pm2Engine {
            Pm2Engine(Engine::default())
        }

        pub fn expect(&mut self, bytes: f64, filters: &str) -> Result<(), String> {
            let filters: crate::Filters = json_core::parse(filters)?;
            self.0.expect(bytes as usize, filters.normalize_mode);
            Ok(())
        }

        pub fn feed(&mut self, bytes: &[u8]) {
            self.0.feed(bytes);
        }

        pub fn end_part(&mut self) -> Vec<u8> {
            self.0.end_log();
            encode(&self.0.take_events())
        }

        pub fn overview(&mut self) -> Vec<u8> {
            encode(&self.0.overview())
        }

        pub fn endpoints(&mut self, filters: &str) -> Result<Vec<u8>, String> {
            Ok(encode(&self.0.endpoints(&json_core::parse(filters)?)))
        }

        pub fn endpoint_hours(&mut self, query: &str) -> Result<Vec<u8>, String> {
            Ok(encode(&self.0.endpoint_hours(&json_core::parse(query)?)))
        }

        pub fn endpoint_detail(&mut self, query: &str) -> Result<Vec<u8>, String> {
            Ok(encode(&self.0.endpoint_detail(&json_core::parse(query)?)))
        }
    }
}

/// [`Reporter`]
pub struct Pm2Reporter(Reporter);

js_core::export! {
    impl Pm2Reporter {
        pub fn new() -> Pm2Reporter {
            Pm2Reporter(Reporter::default())
        }

        pub fn add(&mut self, overviews: &[u8], events: &[u8]) -> Result<(), &'static str> {
            self.0.add(decode(overviews)?, decode(events)?);
            Ok(())
        }

        pub fn report(&self, endpoints: &[u8], filters: &str) -> Result<Vec<u8>, String> {
            let endpoints: Vec<crate::Endpoints> = decode(endpoints)?;
            Ok(self.0.report(&endpoints, &json_core::parse(filters)?))
        }
    }
}

js_core::export! {
    pub fn endpoint_timeline(hours: &[u8]) -> Result<String, &'static str> {
        Ok(json_core::to_string(&crate::endpoint_timeline(decode(hours)?)))
    }
}

js_core::export! {
    pub fn endpoint_detail(details: &[u8]) -> Result<Vec<u8>, &'static str> {
        let details: Vec<crate::EndpointDetail> = decode(details)?;
        Ok(crate::endpoint_detail(&details))
    }
}
