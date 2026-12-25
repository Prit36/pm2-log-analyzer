//! Runs imports without a window for `tests/contract/native.mjs`: each line of the input is one
//! import as JSON, each line of the output its result, whose payloads stay fetchable meanwhile.

use std::io::{stdin, BufRead};
use std::sync::atomic::Ordering;

use app_lib::{ingest_native_internal, AppState, MongoFilterOptions, Pm2ParseOptions};
use json_core::{from_json, parse, to_string};

struct Import {
    paths: Vec<String>,
    upload_mode: Option<String>,
    pm2_options: Pm2ParseOptions,
    mongo_options: MongoFilterOptions,
    nginx_options: nginx_core::Filters,
}

from_json!(Import {
    paths,
    upload_mode,
    pm2_options,
    mongo_options,
    nginx_options
});

fn main() {
    let state = AppState::default();
    for line in stdin().lock().lines() {
        let import: Import = parse(&line.unwrap()).unwrap();
        let generation = state.nginx_generation.fetch_add(1, Ordering::AcqRel) + 1;
        let result = ingest_native_internal(
            &import.paths,
            &import.pm2_options,
            &import.mongo_options,
            &import.nginx_options,
            generation,
            import.upload_mode.as_deref(),
            None,
            &state,
        );
        match result {
            Ok(result) => println!("{}", to_string(&result)),
            Err(error) => println!("{{\"error\":{}}}", to_string(&error)),
        }
    }
}
