//! Engine and aggregator handles for JS.

use crate::{Engine, Filters, Partial};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub struct NginxEngine {
    inner: Engine,
}

#[wasm_bindgen]
impl NginxEngine {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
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
    pub fn partial(&mut self, filters_json: &str) -> Result<Vec<u8>, JsValue> {
        let filters: Filters =
            serde_json::from_str(filters_json).map_err(|e| JsValue::from_str(&e.to_string()))?;
        Ok(self.inner.aggregate(&filters).encode())
    }
}

#[wasm_bindgen]
pub struct NginxAggregator {
    inner: Partial,
}

#[wasm_bindgen]
impl NginxAggregator {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self {
            inner: Partial::default(),
        }
    }
    pub fn add_partial(&mut self, bytes: &[u8]) -> Result<(), JsValue> {
        self.inner
            .merge(Partial::decode(bytes).map_err(JsValue::from_str)?);
        Ok(())
    }
    pub fn finish(&mut self, filters_json: &str) -> Result<String, JsValue> {
        let filters: Filters =
            serde_json::from_str(filters_json).map_err(|e| JsValue::from_str(&e.to_string()))?;
        let report = std::mem::take(&mut self.inner).finish(&filters);
        serde_json::to_string(&report).map_err(|e| JsValue::from_str(&e.to_string()))
    }
}
