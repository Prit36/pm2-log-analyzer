//! What the page asks for.

use json_core::from_json;
use request_core::{NormalizeMode, StatusFamily};

use crate::parse::Method;

/// Which requests and cron runs to report on: `Pm2Filters` in `src/pm2/types.ts`.
pub struct Filters {
    pub normalize_mode: NormalizeMode,
    pub status_family: StatusFamily,
    pub min_ms: f32,
    /// One day, or "all".
    pub date_filter: String,
    pub cron_query: String,
    pub cron_min_ms: f32,
    pub cron_show_failed_only: bool,
}
from_json!(Filters {
    normalize_mode,
    status_family,
    min_ms,
    date_filter,
    cron_query,
    cron_min_ms,
    cron_show_failed_only,
});

impl Filters {
    pub(crate) fn date(&self) -> Option<&str> {
        Some(&*self.date_filter).filter(|&date| date != "all")
    }
}

/// The filtered requests of one endpoint, whose path is as the normalize mode shows it.
pub struct EndpointQuery {
    pub filters: Filters,
    pub method: Method,
    pub path: String,
}
from_json!(EndpointQuery {
    filters,
    method,
    path
});
