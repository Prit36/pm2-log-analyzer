//! What the browser's workers call: `src/wasm/mongoCore.ts` declares it. Filters come as JSON,
//! and all answers but parts are JSON.

use crate::Engine;

/// [`Engine`]
pub struct MongoEngine(Engine);

js_core::export! {
    impl MongoEngine {
        pub fn new() -> MongoEngine {
            MongoEngine(Engine::default())
        }

        pub fn feed(&mut self, bytes: &[u8]) {
            self.0.feed(bytes);
        }

        pub fn end_part(&mut self) -> Vec<u8> {
            self.0.end_log();
            std::mem::take(&mut self.0).encode()
        }

        pub fn add(&mut self, part: &[u8]) -> Result<(), &'static str> {
            self.0.merge(wire_core::decode(part)?);
            Ok(())
        }

        pub fn merge(&mut self, other: MongoEngine) {
            self.0.merge(other.0);
        }

        pub fn report(&self, filters: &str) -> Result<Vec<u8>, String> {
            Ok(crate::report(&self.0, &json_core::parse(filters)?).into_bytes())
        }

        pub fn detail(&self, filters: &str, kind: &str, key: &str) -> Result<String, String> {
            Ok(crate::detail(&self.0, &json_core::parse(filters)?, kind, key))
        }

        pub fn user_log(&self, filters: &str, query: &str) -> Result<String, String> {
            let (filters, query) = (json_core::parse(filters)?, json_core::parse(query)?);
            Ok(crate::user_log(&self.0, &filters, &query))
        }

        pub fn log_line(&self, kind: &str, index: u32) -> String {
            crate::log_line(&self.0, kind, index)
        }
    }
}
