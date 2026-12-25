//! What the browser's workers call: `src/wasm/nginxCore.ts` declares it.
//!
//! Filters come as JSON. What a worker sends to another one is in the format of `wire_core`,
//! and several of those answers come back as the list that `wireList` makes of them.

use wire_core::{decode, encode};

use crate::Engine;

/// [`Engine`]
pub struct NginxEngine(Engine);

js_core::export! {
    impl NginxEngine {
        pub fn new() -> NginxEngine {
            NginxEngine(Engine::default())
        }

        pub fn feed(&mut self, bytes: &[u8]) {
            self.0.feed(bytes);
        }

        pub fn end_part(&mut self) -> Vec<u8> {
            self.0.end_log();
            encode(&self.0.take_unread())
        }

        pub fn partial(&mut self, filters: &str) -> Result<Vec<u8>, String> {
            Ok(encode(&self.0.aggregate(&json_core::parse(filters)?)))
        }
    }
}

js_core::export! {
    pub fn report(partials: &[u8], unread: &[u8], filters: &str) -> Result<Vec<u8>, String> {
        let unread: Vec<Vec<String>> = decode(unread)?;
        let filters = json_core::parse(filters)?;
        let report = crate::report(decode(partials)?, &unread.concat(), &filters);
        Ok(json_core::to_string(&report).into_bytes())
    }
}
