//! Runs imports without a window for `tests/contract/native.mjs`: each line of the input is one
//! import as JSON, each line of the output its result, whose payloads stay fetchable meanwhile.

use std::io::stdin;

use app_lib::{import_files, AppState};
use json_core::{parse, to_string};

fn main() {
    let state = AppState::default();
    for line in stdin().lines() {
        let request = parse(&line.unwrap()).unwrap();
        match import_files(&request, None, &state) {
            Ok(report) => println!("{}", to_string(&report)),
            Err(error) => println!("{{\"error\":{}}}", to_string(&error)),
        }
    }
}
