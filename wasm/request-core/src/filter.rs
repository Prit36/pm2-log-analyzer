//! Filters that the dashboards of several servers have.

use json_core::{FromJson, Value};

use crate::NormalizeMode;

/// The statuses to count: all, or those of one family such as 4xx.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StatusFamily {
    first: u16,
    last: u16,
}

impl StatusFamily {
    pub const ALL: Self = Self {
        first: 0,
        last: u16::MAX,
    };

    #[inline(always)]
    pub fn has(self, status: u16) -> bool {
        self.first <= status && status <= self.last
    }
}

/// `StatusFamily` in `src/logs/requests.ts`.
impl FromJson for StatusFamily {
    fn from_json(value: Value) -> Result<Self, String> {
        let name = String::from_json(value)?;
        let family = |digit: u16| Self {
            first: digit * 100,
            last: digit * 100 + 99,
        };
        match name.as_str() {
            "all" => Ok(Self::ALL),
            "2xx" => Ok(family(2)),
            "3xx" => Ok(family(3)),
            "4xx" => Ok(family(4)),
            "5xx" => Ok(family(5)),
            _ => Err(format!("unknown status family {name}")),
        }
    }
}

/// `NormalizeMode` in `src/logs/requests.ts`.
impl FromJson for NormalizeMode {
    fn from_json(value: Value) -> Result<Self, String> {
        let name = String::from_json(value)?;
        match name.as_str() {
            "exact" => Ok(Self::Exact),
            "stripQuery" => Ok(Self::StripQuery),
            "collapseIds" => Ok(Self::CollapseIds),
            _ => Err(format!("unknown normalize mode {name}")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn families_have_their_statuses() {
        let family = |name: &str| json_core::parse::<StatusFamily>(&format!("\"{name}\""));
        let all = family("all").unwrap();
        assert!(all.has(0) && all.has(1023));
        let client_errors = family("4xx").unwrap();
        assert!(client_errors.has(400) && client_errors.has(499));
        assert!(!client_errors.has(399) && !client_errors.has(500));
        assert!(family("6xx").is_err());
    }
}
