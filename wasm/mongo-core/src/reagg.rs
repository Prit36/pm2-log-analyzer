//! Filtered reports over the stored slow queries.

mod filter;
mod report;
mod tally;
mod users;

use simd_core::HashMap;
use std::hash::Hash;

use crate::fingerprint::{pattern_fields, plan_indexes};
use crate::store::{Engine, Interner, NONE, Row};
use filter::Selection;
use tally::{DurationBins, Tally, Timeline};

pub use filter::Filters;
pub use users::{LogQuery, log as user_log};

/// Queries listed in a report's `operations`.
const MAX_OPERATIONS: usize = 300;
/// Rows of each ranking in a detail report.
const MAX_DETAIL_ROWS: usize = 8;

/// What a detail report is about.
enum Focus {
    Shape { namespace: u32, op: u8, group: u32 },
    Collection(u32),
    Client(u32),
    User(u32),
    Index { namespace: u32, index: u32 },
}

impl Focus {
    /// `None` when `key` names nothing in the log.
    fn parse(context: &Context, kind: &str, key: &str) -> Option<Self> {
        let engine = context.engine;
        Some(match kind {
            "shape" => {
                let mut parts = key.split('.').map(|part| part.parse().ok());
                Focus::Shape {
                    namespace: parts.next()??,
                    op: parts.next()?? as u8,
                    group: parts.next()??,
                }
            }
            "collection" => Focus::Collection(engine.namespaces.find(key)?),
            "client" => Focus::Client(engine.hosts.find(key)?),
            "user" if key.is_empty() => Focus::User(NONE),
            "user" => Focus::User(engine.users.find(key)?),
            "index" => {
                let (namespace, index) = key.split_once('|')?;
                Focus::Index {
                    namespace: engine.namespaces.find(namespace)?,
                    index: context.indexes.find(index)?,
                }
            }
            _ => return None,
        })
    }

    fn covers(&self, context: &Context, row: &Row) -> bool {
        match *self {
            Focus::Shape {
                namespace,
                op,
                group,
            } => row.namespace == namespace && row.op as u8 == op && context.group_of(row) == group,
            Focus::Collection(namespace) => row.namespace == namespace,
            Focus::Client(host) => row.host == host,
            Focus::User(user) => context.engine.user_of(row) == user,
            Focus::Index { namespace, index } => {
                row.namespace == namespace
                    && context.plan_indexes[row.plan as usize].contains(&index)
            }
        }
    }
}

/// Lookups shared by every row of one report.
struct Context<'a> {
    engine: &'a Engine,
    /// Shape id → the first shape with the same text. The server tells shapes apart that
    /// look the same here, such as an `$in` with one value and one with many.
    groups: Vec<u32>,
    /// The distinct key patterns plans name.
    indexes: Interner,
    /// Plan id → ids into `indexes`.
    plan_indexes: Vec<Vec<u32>>,
}

impl<'a> Context<'a> {
    fn new(engine: &'a Engine) -> Self {
        let mut first: HashMap<&str, u32> = HashMap::default();
        let groups = engine
            .shapes
            .iter()
            .enumerate()
            .map(|(id, entry)| *first.entry(&entry.shape.text).or_insert(id as u32))
            .collect();
        let mut indexes = Interner::default();
        let plan_indexes = engine
            .plans
            .names
            .iter()
            .map(|plan| {
                plan_indexes(plan)
                    .into_iter()
                    .map(|pattern| indexes.intern(pattern))
                    .collect()
            })
            .collect();
        Self {
            engine,
            groups,
            indexes,
            plan_indexes,
        }
    }

    fn group_of(&self, row: &Row) -> u32 {
        self.groups[row.shape as usize]
    }
}

/// Queries of one collection, operation and shape.
struct ShapeTally {
    namespace: u32,
    op: u8,
    group: u32,
    tally: Tally,
    /// `(plan, total ms)`, few enough for a linear search.
    plans: Vec<(u32, u64)>,
}

impl ShapeTally {
    fn id(&self) -> String {
        shape_id(self.namespace, self.op, self.group)
    }

    /// The plan that took the most time.
    fn main_plan(&self) -> u32 {
        self.plans
            .iter()
            .max_by_key(|&&(plan, total)| (total, std::cmp::Reverse(plan)))
            .map_or(NONE, |&(plan, ..)| plan)
    }
}

fn shape_id(namespace: u32, op: u8, group: u32) -> String {
    format!("{namespace}.{op}.{group}")
}

/// What queries are grouped by. A log has far fewer combinations than queries, so each
/// query is counted once, and every grouping adds up its combinations.
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
struct Cell {
    namespace: u32,
    group: u32,
    plan: u32,
    host: u32,
    user: u32,
    op: u8,
}

/// The selected rows and their totals.
#[derive(Default)]
struct Groups {
    cells: HashMap<Cell, Tally>,
    bins: DurationBins,
    hourly: Timeline,
    rows: Vec<u32>,
}

impl Groups {
    fn record(&mut self, context: &Context, index: usize, row: &Row) {
        self.rows.push(index as u32);
        self.bins.add(row.duration_ms);
        // Lines without a timestamp stay out of the timelines.
        if row.time_ms > 0 {
            self.hourly.add(row);
        }
        let cell = Cell {
            namespace: row.namespace,
            group: context.group_of(row),
            plan: row.plan,
            host: row.host,
            user: context.engine.user_of(row),
            op: row.op as u8,
        };
        self.cells.entry(cell).or_default().add(row);
    }

    fn summary(&self) -> Tally {
        let mut summary = Tally::default();
        self.cells.values().for_each(|tally| summary.merge(tally));
        summary
    }

    /// Totals per `key`.
    fn by<K: Eq + Hash>(&self, key: impl Fn(&Cell) -> K) -> HashMap<K, Tally> {
        let mut totals: HashMap<K, Tally> = HashMap::default();
        for (cell, tally) in &self.cells {
            totals.entry(key(cell)).or_default().merge(tally);
        }
        totals
    }

    /// Totals per namespace and index.
    fn indexes(&self, context: &Context) -> HashMap<(u32, u32), Tally> {
        let mut totals: HashMap<(u32, u32), Tally> = HashMap::default();
        for (cell, tally) in &self.cells {
            for &index in &context.plan_indexes[cell.plan as usize] {
                let total = totals.entry((cell.namespace, index)).or_default();
                total.merge(tally);
            }
        }
        totals
    }

    /// Every shape, most time first.
    fn shapes(&self) -> Vec<ShapeTally> {
        let mut shapes: HashMap<(u32, u8, u32), ShapeTally> = HashMap::default();
        for (cell, tally) in &self.cells {
            let shape = shapes
                .entry((cell.namespace, cell.op, cell.group))
                .or_insert_with(|| ShapeTally {
                    namespace: cell.namespace,
                    op: cell.op,
                    group: cell.group,
                    tally: Tally::default(),
                    plans: Vec::new(),
                });
            shape.tally.merge(tally);
            match shape.plans.iter_mut().find(|known| known.0 == cell.plan) {
                Some(known) => known.1 += tally.total_ms,
                None => shape.plans.push((cell.plan, tally.total_ms)),
            }
        }
        let mut shapes: Vec<ShapeTally> = shapes.into_values().collect();
        shapes.sort_unstable_by_key(|shape| {
            (
                std::cmp::Reverse(shape.tally.total_ms),
                shape.namespace,
                shape.op,
                shape.group,
            )
        });
        shapes
    }

    /// The `limit` rows that come first by `order`.
    fn top_rows(&self, engine: &Engine, order: &str, limit: usize) -> Vec<u32> {
        let rank = |&index: &u32| {
            let row = &engine.rows[index as usize];
            let value = match order {
                "time" => row.time_ms,
                "docs" => i64::from(row.docs),
                "read" => i64::from(row.read_kb),
                "planning" => i64::from(row.planning_ms),
                _ => i64::from(row.duration_ms),
            };
            (std::cmp::Reverse((value, row.duration_ms)), index)
        };
        let mut rows = self.rows.clone();
        if rows.len() > limit {
            rows.select_nth_unstable_by_key(limit - 1, rank);
            rows.truncate(limit);
        }
        rows.sort_unstable_by_key(rank);
        rows
    }
}

/// An index that would serve queries which now read far more than they return.
struct Suggestion {
    namespace: u32,
    pattern: String,
    tally: SuggestionTally,
    /// Ids of the shapes it serves, slowest first.
    shapes: Vec<String>,
    /// The plan those queries use now.
    current_plan: u32,
}

#[derive(Default)]
struct SuggestionTally {
    count: u32,
    total_ms: u64,
    docs: u64,
    returned: u64,
}

/// Shapes examining this many documents per query, and this many per returned one, are
/// worth an index.
const WASTEFUL_DOCS: u64 = 1000;
const WASTEFUL_RATIO: u64 = 100;

/// The key patterns that would serve a shape which now scans, sorts in memory or reads far
/// more than it returns. Empty when the indexes it uses already cover them.
fn missing_indexes<'a>(context: &Context<'a>, shape: &ShapeTally) -> Vec<&'a str> {
    let tally = &shape.tally;
    let reads_too_much = tally.docs >= WASTEFUL_DOCS * u64::from(tally.count)
        && tally.docs >= WASTEFUL_RATIO * tally.returned.max(1);
    if tally.collscans == 0 && tally.sorts == 0 && !reads_too_much {
        return Vec::new();
    }
    let used: Vec<Vec<&str>> = shape
        .plans
        .iter()
        .flat_map(|&(plan, ..)| &context.plan_indexes[plan as usize])
        .map(|&index| pattern_fields(context.indexes.name(index)))
        .collect();
    let wanted = &context.engine.shapes[shape.group as usize].shape.indexes;
    wanted
        .lines()
        .filter(|pattern| {
            let fields = pattern_fields(pattern);
            !used.iter().any(|index| index.starts_with(&fields))
        })
        .collect()
}

fn suggestions(context: &Context, shapes: &[ShapeTally]) -> Vec<Suggestion> {
    let mut found: Vec<Suggestion> = Vec::new();
    // `shapes` come slowest first, which orders each suggestion's shapes too.
    for shape in shapes {
        let tally = &shape.tally;
        for pattern in missing_indexes(context, shape) {
            let known = found
                .iter_mut()
                .find(|known| known.namespace == shape.namespace && known.pattern == pattern);
            let suggestion = match known {
                Some(known) => known,
                None => {
                    found.push(Suggestion {
                        namespace: shape.namespace,
                        pattern: pattern.to_string(),
                        tally: SuggestionTally::default(),
                        shapes: Vec::new(),
                        current_plan: shape.main_plan(),
                    });
                    found.last_mut().expect("just pushed")
                }
            };
            suggestion.tally.count += tally.count;
            suggestion.tally.total_ms += tally.total_ms;
            suggestion.tally.docs += tally.docs;
            suggestion.tally.returned += tally.returned;
            suggestion.shapes.push(shape.id());
        }
    }
    fold_prefixes(&mut found);
    found.sort_by(|left, right| {
        right
            .tally
            .total_ms
            .cmp(&left.tally.total_ms)
            .then_with(|| left.pattern.cmp(&right.pattern))
    });
    found
}

/// An index also serves queries on its leading fields, so a suggestion that is the start of
/// a longer one for the same collection is folded into it.
fn fold_prefixes(found: &mut Vec<Suggestion>) {
    let mut index = 0;
    while index < found.len() {
        let start = found[index].pattern.trim_end_matches(" }").to_string() + ", ";
        let namespace = found[index].namespace;
        let longer = found
            .iter()
            .position(|other| other.namespace == namespace && other.pattern.starts_with(&start));
        let Some(longer) = longer else {
            index += 1;
            continue;
        };
        let shorter = found.remove(index);
        let longer = if longer > index { longer - 1 } else { longer };
        let target = &mut found[longer];
        target.tally.count += shorter.tally.count;
        target.tally.total_ms += shorter.tally.total_ms;
        target.tally.docs += shorter.tally.docs;
        target.tally.returned += shorter.tally.returned;
        target.shapes.extend(shorter.shapes);
    }
}

/// The dashboard's data for the queries that pass `filters`.
pub fn reaggregate(engine: &Engine, filters: &Filters) -> String {
    let context = Context::new(engine);
    let selection = Selection::new(&context, filters);
    let mut groups = Groups::default();
    let mut issues = filter::IssueTotals::default();
    for (index, row) in engine.rows.iter().enumerate() {
        if !selection.matches(engine, row) {
            continue;
        }
        let found = filter::issues_of(engine, row);
        issues.add(row, found);
        if selection.issue_allows(found) {
            groups.record(&context, index, row);
        }
    }
    report::write_report(&context, &selection, groups, &issues, filters.order)
}

/// One shape, collection, client, user or index within the current filters; `null` when
/// nothing matches.
pub fn detail(engine: &Engine, filters: &Filters, kind: &str, key: &str) -> String {
    let context = Context::new(engine);
    let Some(focus) = Focus::parse(&context, kind, key) else {
        return "null".into();
    };
    let selection = Selection::new(&context, filters);
    let mut groups = Groups::default();
    for (index, row) in engine.rows.iter().enumerate() {
        if focus.covers(&context, row)
            && selection.matches(engine, row)
            && selection.issue_allows(filter::issues_of(engine, row))
        {
            groups.record(&context, index, row);
        }
    }
    let activities: Option<Vec<_>> = match focus {
        Focus::User(user) => Some(
            users::activities(engine, &selection)
                .filter(|(_, activity)| engine.actor_of(activity) == user)
                .collect(),
        ),
        _ => None,
    };
    if groups.rows.is_empty() && activities.as_ref().is_none_or(Vec::is_empty) {
        return "null".into();
    }
    report::write_detail(&context, groups, activities.as_deref())
}

/// The log line of a query or event: `{"exact":…,"line":…}`, or `null`.
///
/// Only the slowest queries keep their line; for any other one this is the slowest query of
/// the same shape, with `exact` false.
pub fn log_line(engine: &Engine, kind: &str, index: u32) -> String {
    let line = match kind {
        "event" => engine
            .events
            .get(index as usize)
            .map(|event| (true, &event.sample[..])),
        _ => query_line(engine, index),
    };
    let Some((exact, line)) = line else {
        return "null".into();
    };
    let mut json = json_core::Json::with_capacity(line.len() + 64);
    json.object(|json| {
        json.key("exact").value(exact);
        json.key("line").value(&*String::from_utf8_lossy(line));
    });
    json.finish()
}

fn query_line(engine: &Engine, index: u32) -> Option<(bool, &[u8])> {
    if let Some(line) = engine.samples.lines.get(&index) {
        return Some((true, line));
    }
    let wanted = engine.rows.get(index as usize)?;
    let text = |row: &Row| &engine.shapes[row.shape as usize].shape.text;
    engine
        .samples
        .lines
        .iter()
        .map(|(&index, line)| (&engine.rows[index as usize], line))
        .filter(|(row, _)| row.namespace == wanted.namespace && text(row) == text(wanted))
        .max_by_key(|(row, _)| (row.duration_ms, std::cmp::Reverse(row.time_ms)))
        .map(|(_, line)| (false, &line[..]))
}
