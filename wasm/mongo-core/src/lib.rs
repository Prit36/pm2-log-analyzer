//! MongoDB logs: parsing them, and reporting on their slow queries, connections and problems.
//!
//! The parts of a log can be parsed by several [`Engine`]s, which are then merged in the order
//! of the parts: what a user did depends on logins that came earlier.

mod fingerprint;
mod json;
mod parse;
mod reagg;
mod store;

#[cfg(target_arch = "wasm32")]
mod bindings;

pub use reagg::{Filters, LogQuery, detail, log_line, report, user_log};
pub use store::{Engine, Records};
