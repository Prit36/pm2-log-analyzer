//! Filtered reports over the stored slow queries.

mod filter;
mod report;
mod tally;
mod users;

use simd_core::HashMap;
use std::hash::{Hash, Hasher};

use crate::fingerprint::{pattern_fields, plan_indexes};
use crate::store::{Engine, Interner, NONE, Row};
use filter::{IssueTotals, Selection};
use json_core::Json;
use tally::{Bucket, DurationBins, HOUR_MS, Ranked, Tally};

pub use filter::Filters;
pub use users::{LogQuery, log as user_log};

/// `each` of the items, on many threads.
#[cfg(not(target_family = "wasm"))]
use pool_core::{map, threads};

#[cfg(target_family = "wasm")]
fn map<I: IntoIterator, R>(items: I, each: impl Fn(I::Item) -> R) -> Vec<R> {
    items.into_iter().map(each).collect()
}

#[cfg(target_family = "wasm")]
fn threads() -> usize {
    1
}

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
#[derive(Clone, Copy, PartialEq, Eq)]
struct Cell {
    namespace: u32,
    group: u32,
    plan: u32,
    host: u32,
    user: u32,
    op: u8,
}

impl Hash for Cell {
    fn hash<H: Hasher>(&self, state: &mut H) {
        let pair = |high: u32, low: u32| u64::from(high) << 32 | u64::from(low);
        state.write_u64(pair(self.namespace, self.group));
        state.write_u64(pair(self.plan, self.host));
        state.write_u64(pair(self.user, u32::from(self.op)));
    }
}

/// A selected query: what the groupings need of its row.
#[derive(Clone, Copy)]
struct Query {
    time_ms: i64,
    index: u32,
    ctx: u32,
    duration_ms: u32,
    /// Positions in `Groups::cells` and `Groups::hours`.
    cell: u32,
    hour: u32,
}

/// The selected queries and their totals.
#[derive(Default)]
struct Groups {
    queries: Vec<Query>,
    cells: Vec<(Cell, Tally)>,
    places: HashMap<Cell, u32>,
    bins: DurationBins,
    /// By hour since the epoch, in the order they first appear.
    hours: Vec<(i64, Bucket)>,
    hour_places: HashMap<i64, u32>,
    last_hour: u32,
    issues: IssueTotals,
}

/// Rows that one thread takes at once.
const SHARE: usize = 8 * 1024;

impl Groups {
    /// The queries `takes` selects.
    fn new(context: &Context, takes: impl Fn(&mut IssueTotals, &Row) -> bool + Sync) -> Self {
        let rows = &context.engine.rows;
        let share = rows.len().div_ceil(threads()).max(SHARE);
        let parts = map(rows.chunks(share).enumerate(), |(part, rows)| {
            let mut groups = Self::default();
            for (index, row) in (part * share..).zip(rows) {
                if takes(&mut groups.issues, row) {
                    groups.record(context, index, row);
                }
            }
            groups
        });
        let mut parts = parts.into_iter();
        let mut all = parts.next().unwrap_or_default();
        all.queries
            .reserve(parts.as_slice().iter().map(|part| part.queries.len()).sum());
        parts.for_each(|part| all.merge(part));
        all
    }

    fn record(&mut self, context: &Context, index: usize, row: &Row) {
        self.bins.add(row.duration_ms);
        let cell = self.cell(Cell {
            namespace: row.namespace,
            group: context.group_of(row),
            plan: row.plan,
            host: row.host,
            user: context.engine.user_of(row),
            op: row.op as u8,
        });
        self.cells[cell as usize].1.add(row);
        // Lines without a timestamp stay out of the timelines.
        let mut hour = NONE;
        if row.time_ms > 0 {
            hour = self.hour(row.time_ms.div_euclid(HOUR_MS));
            self.hours[hour as usize].1.add(row);
        }
        self.queries.push(Query {
            time_ms: row.time_ms,
            index: index as u32,
            ctx: row.ctx,
            duration_ms: row.duration_ms,
            cell,
            hour,
        });
    }

    fn cell(&mut self, cell: Cell) -> u32 {
        *self.places.entry(cell).or_insert_with(|| {
            self.cells.push((cell, Tally::default()));
            self.cells.len() as u32 - 1
        })
    }

    fn hour(&mut self, hour: i64) -> u32 {
        // Logs are in time order, so it is nearly always that of the last query.
        if self
            .hours
            .get(self.last_hour as usize)
            .is_none_or(|last| last.0 != hour)
        {
            self.last_hour = *self.hour_places.entry(hour).or_insert_with(|| {
                self.hours.push((hour, Bucket::default()));
                self.hours.len() as u32 - 1
            });
        }
        self.last_hour
    }

    /// Adds the queries that come after these.
    fn merge(&mut self, other: Self) {
        self.bins.merge(&other.bins);
        self.issues.merge(&other.issues);
        let cells: Vec<u32> = other
            .cells
            .into_iter()
            .map(|(cell, tally)| {
                let place = self.cell(cell);
                self.cells[place as usize].1.merge(&tally);
                place
            })
            .collect();
        let hours: Vec<u32> = other
            .hours
            .into_iter()
            .map(|(hour, bucket)| {
                let place = self.hour(hour);
                self.hours[place as usize].1.merge(&bucket);
                place
            })
            .collect();
        self.queries
            .extend(other.queries.into_iter().map(|query| Query {
                cell: cells[query.cell as usize],
                hour: hours.get(query.hour as usize).copied().unwrap_or(NONE),
                ..query
            }));
    }

    fn ranks(&self) -> Ranks {
        const DIGIT: u32 = 11;
        let mut sorted: Vec<_> = self
            .queries
            .iter()
            .map(|query| (query.duration_ms, query.cell, query.hour))
            .collect();
        let longest = sorted.iter().map(|query| query.0).max().unwrap_or(0);
        let mut next = sorted.clone();
        for shift in (0..u32::BITS - longest.leading_zeros()).step_by(DIGIT as usize) {
            let digit = |query: &(u32, u32, u32)| (query.0 >> shift) as usize & ((1 << DIGIT) - 1);
            let mut places = [0u32; 1 << DIGIT];
            sorted.iter().for_each(|query| places[digit(query)] += 1);
            let mut start = 0;
            for place in &mut places {
                start += std::mem::replace(place, start);
            }
            for query in &sorted {
                let place = &mut places[digit(query)];
                next[*place as usize] = *query;
                *place += 1;
            }
            std::mem::swap(&mut sorted, &mut next);
        }
        Ranks(sorted)
    }

    fn summary(&self, ranks: &Ranks) -> Tally {
        self.by(ranks, |_| ())
            .pop()
            .map_or_else(Tally::default, |(_, tally)| tally)
    }

    /// Totals per `key`.
    fn by<K: Eq + Hash + Copy>(&self, ranks: &Ranks, key: impl Fn(&Cell) -> K) -> Vec<(K, Tally)> {
        let mut totals = Totals::default();
        let places: Vec<u32> = self
            .cells
            .iter()
            .map(|(cell, tally)| totals.add(key(cell), tally))
            .collect();
        ranks.set(&mut totals.list, |cell, _| [places[cell as usize]]);
        totals.list
    }

    /// Totals per namespace and index.
    fn indexes(&self, ranks: &Ranks, context: &Context) -> Vec<((u32, u32), Tally)> {
        let mut totals = Totals::default();
        let places: Vec<Vec<u32>> = self
            .cells
            .iter()
            .map(|(cell, tally)| {
                context.plan_indexes[cell.plan as usize]
                    .iter()
                    .map(|&index| totals.add((cell.namespace, index), tally))
                    .collect()
            })
            .collect();
        ranks.set(&mut totals.list, |cell, _| {
            places[cell as usize].iter().copied()
        });
        totals.list
    }

    /// Writes `hourly` and `daily`, in time order; `t` is the start of each in epoch ms.
    fn write_timeline(&self, ranks: &Ranks, json: &mut Json) {
        let mut hours = self.hours.clone();
        let mut days: Vec<(i64, Bucket)> = Vec::new();
        let day_of: Vec<u32> = hours
            .iter()
            .map(|(hour, bucket)| {
                let day = hour.div_euclid(24);
                let known = days.iter().rposition(|known| known.0 == day);
                let place = known.unwrap_or_else(|| {
                    days.push((day, Bucket::default()));
                    days.len() - 1
                });
                days[place].1.merge(bucket);
                place as u32
            })
            .collect();
        ranks.set(&mut hours, |_, hour| (hour != NONE).then_some(hour));
        ranks.set(&mut days, |_, hour| day_of.get(hour as usize).copied());
        for (name, mut buckets, span_ms) in
            [("hourly", hours, HOUR_MS), ("daily", days, 24 * HOUR_MS)]
        {
            buckets.sort_unstable_by_key(|&(start, _)| start);
            json.key(name).array(buckets, |json, (start, bucket)| {
                bucket.write(json, start * span_ms);
            });
        }
    }

    /// Every shape, most time first.
    fn shapes(&self, ranks: &Ranks) -> Vec<ShapeTally> {
        let mut totals = Totals::default();
        let mut plans: Vec<Vec<(u32, u64)>> = Vec::new();
        let places: Vec<u32> = self
            .cells
            .iter()
            .map(|(cell, tally)| {
                let place = totals.add((cell.namespace, cell.op, cell.group), tally);
                if plans.len() <= place as usize {
                    plans.push(Vec::new());
                }
                let plans = &mut plans[place as usize];
                match plans.iter_mut().find(|known| known.0 == cell.plan) {
                    Some(known) => known.1 += tally.total_ms,
                    None => plans.push((cell.plan, tally.total_ms)),
                }
                place
            })
            .collect();
        ranks.set(&mut totals.list, |cell, _| [places[cell as usize]]);
        let mut shapes: Vec<ShapeTally> = totals
            .list
            .into_iter()
            .zip(plans)
            .map(|(((namespace, op, group), tally), plans)| ShapeTally {
                namespace,
                op,
                group,
                tally,
                plans,
            })
            .collect();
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
        let value: fn(&Row) -> i64 = match order {
            "time" => |row| row.time_ms,
            "docs" => |row| i64::from(row.docs),
            "read" => |row| i64::from(row.read_kb),
            "planning" => |row| i64::from(row.planning_ms),
            _ => |row| i64::from(row.duration_ms),
        };
        let mut best = Vec::with_capacity(2 * limit);
        // What the last of `limit` better rows has.
        let mut bar = None;
        for query in &self.queries {
            let value = value(&engine.rows[query.index as usize]);
            let rank = (std::cmp::Reverse((value, query.duration_ms)), query.index);
            if bar.is_some_and(|bar| rank > bar) {
                continue;
            }
            best.push(rank);
            if best.len() == 2 * limit {
                bar = Some(*best.select_nth_unstable(limit - 1).1);
                best.truncate(limit);
            }
        }
        best.sort_unstable();
        best.truncate(limit);
        best.into_iter().map(|(_, index)| index).collect()
    }
}

/// The duration, cell and hour of every query, shortest first.
struct Ranks(Vec<(u32, u32, u32)>);

impl Ranks {
    /// Sets the percentiles of `totals`, given the positions of those that a cell and an hour
    /// belong to.
    ///
    /// Going through the queries in order of duration, a group's percentile is the duration of
    /// its nth query. So one pass serves all groups, and nothing has to be collected or sorted
    /// for each of them.
    fn set<K, T: Ranked, I: IntoIterator<Item = u32>>(
        &self,
        totals: &mut [(K, T)],
        members: impl Fn(u32, u32) -> I,
    ) {
        let ranks = |count: u32| {
            T::PERCENTS.map(|percent| {
                ((f64::from(count) * percent / 100.0).ceil() as u32).saturating_sub(1)
            })
        };
        // How many queries of a group were passed, and at which one to stop next.
        let mut states: Vec<(u32, u32)> = totals
            .iter()
            .map(|(_, total)| (0, ranks(total.count())[0]))
            .collect();
        for &(duration_ms, cell, hour) in &self.0 {
            for member in members(cell, hour) {
                let (passed, stop) = &mut states[member as usize];
                if passed == stop {
                    let total = &mut totals[member as usize].1;
                    let ranks = ranks(total.count());
                    for (rank, value) in ranks.iter().zip(total.percentiles()) {
                        if rank == passed {
                            *value = duration_ms;
                        }
                    }
                    *stop = ranks.into_iter().find(|rank| rank > passed).unwrap_or(NONE);
                }
                *passed += 1;
            }
        }
    }
}

/// Totals by key, in the order the keys first appear.
struct Totals<K> {
    list: Vec<(K, Tally)>,
    places: HashMap<K, u32>,
}

impl<K> Default for Totals<K> {
    fn default() -> Self {
        Self {
            list: Vec::new(),
            places: HashMap::default(),
        }
    }
}

impl<K: Eq + Hash + Copy> Totals<K> {
    /// Adds `tally` to that of `key`, and returns its position.
    fn add(&mut self, key: K, tally: &Tally) -> u32 {
        let place = *self.places.entry(key).or_insert_with(|| {
            self.list.push((key, Tally::default()));
            self.list.len() as u32 - 1
        });
        self.list[place as usize].1.merge(tally);
        place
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
    let groups = Groups::new(&context, |issues, row| {
        selection.matches(engine, row) && {
            let found = filter::issues_of(engine, row);
            issues.add(row, found);
            selection.issue_allows(found)
        }
    });
    report::write_report(&context, &selection, &groups, filters.order)
}

/// One shape, collection, client, user or index within the current filters; `null` when
/// nothing matches.
pub fn detail(engine: &Engine, filters: &Filters, kind: &str, key: &str) -> String {
    let context = Context::new(engine);
    let Some(focus) = Focus::parse(&context, kind, key) else {
        return "null".into();
    };
    let selection = Selection::new(&context, filters);
    let groups = Groups::new(&context, |_, row| {
        focus.covers(&context, row)
            && selection.matches(engine, row)
            && selection.issue_allows(filter::issues_of(engine, row))
    });
    let activities: Option<Vec<_>> = match focus {
        Focus::User(user) => Some(
            users::activities(engine, &selection)
                .filter(|(_, activity)| engine.actor_of(activity) == user)
                .collect(),
        ),
        _ => None,
    };
    if groups.queries.is_empty() && activities.as_ref().is_none_or(Vec::is_empty) {
        return "null".into();
    }
    report::write_detail(&context, &groups, activities.as_deref())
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
