//! The desktop app: finds, parses and keeps logs on Rust threads, and shows the frontend in a
//! window.

mod allocator;
mod archive;
mod blocks;
mod commands;
mod file_map;
mod gzip;
mod import;
mod kind;
mod log_bytes;
mod mongo;
mod nginx;
mod par_inflate;
mod payload;
mod pm2;
mod shell;
mod win32;
mod zip;

use std::sync::Arc;

pub use commands::{App, Request};
use import::LogContent;

#[global_allocator]
static ALLOCATOR: allocator::Allocator = allocator::Allocator;

/// Everything that is loaded, by kind of log.
#[derive(Default)]
struct AppState {
    imports: import::Imports,
    pm2: pm2::State,
    mongo: mongo::State,
    nginx: nginx::State,
}

/// The loaded logs of one kind: their data, and which logs it is from.
#[derive(Default)]
struct Loaded<Data> {
    data: Data,
    logs: Vec<Arc<LogContent>>,
}

pub fn run() {
    payload::start();
    shell::run();
}
