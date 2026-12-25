//! Which rows a report covers.

use json_core::from_json;

use super::{Context, WASTEFUL_DOCS, WASTEFUL_RATIO};
use crate::fingerprint::MongoOp;
use crate::parse::{flag, parse_iso_epoch};
use crate::store::{Activity, Engine, Interner, NONE, Row};

/// The dashboard's filters: `MongoFilters` in `src/mongo/types.ts`. `"all"` and empty strings
/// leave a filter off.
pub struct Filters {
    pub operation: String,
    /// One of [`ISSUES`].
    pub issue: String,
    pub min_duration_ms: u32,
    /// `db.collection`.
    pub collection: String,
    pub search: String,
    pub user: String,
    pub client: String,
    /// `YYYY-MM-DD`.
    pub date: String,
    /// What a report's operations are ranked by: duration, time, docs, read or planning.
    pub order: String,
}
from_json!(Filters {
    operation,
    issue,
    min_duration_ms,
    collection,
    search,
    user,
    client,
    date,
    order,
});

/// Problems a query can have, by bit position.
pub(super) const ISSUES: [&str; 8] = [
    "collscan",
    "regex",
    "scan",
    "planning",
    "sort",
    "disk",
    "replanned",
    "failed",
];

/// Whether choosing a plan took at least half of a query's time.
pub(super) fn mostly_planning(row: &Row) -> bool {
    row.planning_ms > 0 && u64::from(row.planning_ms) * 2 >= u64::from(row.duration_ms)
}

/// The bits of every problem `row` has.
pub(super) fn issues_of(engine: &Engine, row: &Row) -> u8 {
    let docs = u64::from(row.docs);
    let has = |flag: u16| row.flags & flag != 0;
    let found = [
        has(flag::COLLSCAN),
        !engine.shapes[row.shape as usize].shape.regex.is_empty(),
        docs >= WASTEFUL_DOCS && docs >= WASTEFUL_RATIO * u64::from(row.returned.max(1)),
        mostly_planning(row),
        has(flag::SORT),
        has(flag::DISK),
        has(flag::REPLANNED),
        has(flag::FAILED),
    ];
    found
        .into_iter()
        .enumerate()
        .fold(0, |bits, (index, found)| bits | u8::from(found) << index)
}

/// Queries and time per problem, over the rows that pass every other filter.
#[derive(Default)]
pub(super) struct IssueTotals {
    pub all: (u32, u64),
    pub each: [(u32, u64); ISSUES.len()],
}

impl IssueTotals {
    pub fn add(&mut self, row: &Row, issues: u8) {
        self.all.0 += 1;
        self.all.1 += u64::from(row.duration_ms);
        for (index, total) in self.each.iter_mut().enumerate() {
            let found = u32::from(issues >> index & 1);
            total.0 += found;
            total.1 += u64::from(found * row.duration_ms);
        }
    }

    pub fn merge(&mut self, other: &Self) {
        let others = std::iter::once(&other.all).chain(&other.each);
        for (total, more) in std::iter::once(&mut self.all)
            .chain(&mut self.each)
            .zip(others)
        {
            total.0 += more.0;
            total.1 += more.1;
        }
    }
}

/// The filters resolved to ids, once per report.
pub(super) struct Selection {
    op: Option<MongoOp>,
    issue: u8,
    min_duration_ms: u32,
    /// `Some(None)` when the filter names something the log does not have.
    collection: Option<Option<u32>>,
    /// The same collection as the target of an activity.
    target: Option<Option<u32>>,
    user: Option<Option<u32>>,
    client: Option<Option<u32>>,
    /// Days since the epoch.
    date: Option<i64>,
    search: Option<Search>,
}

/// Which names contain the search text, per table.
struct Search {
    namespaces: Vec<bool>,
    shapes: Vec<bool>,
    plans: Vec<bool>,
    hosts: Vec<bool>,
    users: Vec<bool>,
    texts: Vec<bool>,
}

fn wanted(value: &str) -> Option<&str> {
    (!value.is_empty() && value != "all").then_some(value)
}

impl Selection {
    pub fn new(context: &Context, filters: &Filters) -> Self {
        let engine = context.engine;
        let id = |names: &Interner, value: &str| wanted(value).map(|name| names.find(name));
        let needle = filters.search.trim().to_lowercase();
        let contains = |name: &String| name.to_lowercase().contains(&needle);
        let names = |names: &Interner| names.names.iter().map(contains).collect();
        Self {
            op: wanted(&filters.operation).and_then(MongoOp::parse),
            issue: ISSUES
                .iter()
                .position(|&issue| issue == filters.issue)
                .map_or(0, |index| 1 << index),
            min_duration_ms: filters.min_duration_ms,
            collection: id(&engine.namespaces, &filters.collection),
            target: id(&engine.texts, &filters.collection),
            user: id(&engine.users, &filters.user),
            client: id(&engine.hosts, &filters.client),
            date: wanted(&filters.date)
                .map(|date| parse_iso_epoch(&format!("{date}T00:00:00")).div_euclid(86_400_000)),
            search: (!needle.is_empty()).then(|| Search {
                namespaces: names(&engine.namespaces),
                shapes: engine
                    .shapes
                    .iter()
                    .map(|entry| contains(&entry.shape.text))
                    .collect(),
                plans: names(&engine.plans),
                hosts: names(&engine.hosts),
                users: names(&engine.users),
                texts: names(&engine.texts),
            }),
        }
    }

    fn covers_day(&self, time_ms: i64) -> bool {
        self.date
            .is_none_or(|day| time_ms.div_euclid(86_400_000) == day)
    }

    /// Whether `activity` passes the filters that are not only about queries: all but the
    /// operation, the issue and the duration.
    pub fn covers(&self, engine: &Engine, activity: &Activity) -> bool {
        let is =
            |filter: Option<Option<u32>>, id: u32| filter.is_none_or(|wanted| wanted == Some(id));
        let host = engine.context_info[activity.ctx as usize].host;
        let user = engine.actor_of(activity);
        is(self.target, activity.target)
            && is(self.client, host)
            && is(self.user, user)
            && self.covers_day(activity.time_ms)
            && self.search.as_ref().is_none_or(|search| {
                let found = |names: &[bool], id: u32| names.get(id as usize) == Some(&true);
                found(&search.users, user)
                    || found(&search.hosts, host)
                    || [activity.name, activity.target, activity.detail]
                        .iter()
                        .any(|&id| found(&search.texts, id))
            })
    }

    /// Whether `row` passes every filter but the issue.
    pub fn matches(&self, engine: &Engine, row: &Row) -> bool {
        let is =
            |filter: Option<Option<u32>>, id: u32| filter.is_none_or(|wanted| wanted == Some(id));
        row.duration_ms >= self.min_duration_ms
            && self.op.is_none_or(|op| row.op == op)
            && is(self.collection, row.namespace)
            && is(self.client, row.host)
            && (self.user.is_none() || is(self.user, engine.user_of(row)))
            && self.covers_day(row.time_ms)
            && self.search.as_ref().is_none_or(|search| {
                let user = engine.user_of(row);
                search.namespaces[row.namespace as usize]
                    || search.shapes[row.shape as usize]
                    || search.plans[row.plan as usize]
                    || search.hosts[row.host as usize]
                    || (user != NONE && search.users[user as usize])
            })
    }

    pub fn issue_allows(&self, issues: u8) -> bool {
        self.issue == 0 || issues & self.issue != 0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Constants {
        mongo_issues: Vec<String>,
    }
    from_json!(Constants { mongo_issues });

    #[test]
    fn the_page_has_the_same_issues() {
        let file = include_str!("../../../../tests/unit/constants.json");
        let constants: Constants = json_core::parse(file).unwrap();
        assert_eq!(constants.mongo_issues, ISSUES);
    }
}
