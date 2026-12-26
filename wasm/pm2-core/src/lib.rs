//! PM2 logs: parsing them, and reporting on their HTTP requests and cron jobs.
//!
//! An [`Engine`] keeps the requests of some of the logs. All reports are made by a [`Reporter`]
//! from what every engine has. The desktop app has an engine for each thread, and the browser
//! one for each worker, which sends its answers as bytes: see `bindings`.

mod cron;
mod engine;
mod filters;
mod parse;
mod report;
mod totals;

#[cfg(target_arch = "wasm32")]
mod bindings;

pub use engine::{EndpointDetail, Endpoints, Engine, Events, Overview};
pub use filters::{EndpointQuery, Filters};
pub use report::{EndpointTimeline, Reporter, endpoint_detail, endpoint_timeline};
pub use totals::Hour;
