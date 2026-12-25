//! What users did: their slow queries together with their logins, denied commands and changes
//! to collections.

use super::filter::{Filters, Selection, issues_of};
use super::report::write_operation;
use super::tally::{HOUR_MS, Tally};
use super::{Context, Groups, Ranks};
use crate::fingerprint::MongoOp;
use crate::parse::ActionKind;
use crate::store::{Activity, Engine, NONE};
use json_core::{Json, from_json};
use simd_core::HashMap;
use std::cmp::{Ordering, Reverse};

/// Parts the time span is cut into for the trend of each user.
const TREND_BINS: usize = 48;
/// Addresses listed per user, the one with the most connections first.
const LISTED_ADDRESSES: usize = 3;
/// Entries of the same kind this close together are one entry of the log.
const BURST_MS: i64 = 60_000;
/// Targets listed for one entry of the log.
const LISTED_TARGETS: usize = 3;

/// `list` in the order of `key`. Every short list here shares this one sort: the compiler
/// otherwise adds another copy of it, up to 20 KB of Wasm, for each type of element.
fn sorted<T, K: Ord>(list: impl IntoIterator<Item = T>, key: impl Fn(&T) -> K) -> Vec<T> {
    fn order(len: usize, compare: &dyn Fn(usize, usize) -> Ordering) -> Vec<usize> {
        let mut order: Vec<usize> = (0..len).collect();
        order.sort_unstable_by(|&left, &right| compare(left, right));
        order
    }
    let mut list: Vec<Option<T>> = list.into_iter().map(Some).collect();
    let keys: Vec<K> = list.iter().flatten().map(key).collect();
    order(list.len(), &|left, right| keys[left].cmp(&keys[right]))
        .into_iter()
        .filter_map(|index| list[index].take())
        .collect()
}

/// Activities per kind.
#[derive(Default)]
struct Counts {
    logins: u32,
    failed_logins: u32,
    denied: u32,
    changes: u32,
}

impl Counts {
    fn add(&mut self, kind: ActionKind) {
        *match kind {
            ActionKind::Login => &mut self.logins,
            ActionKind::FailedLogin => &mut self.failed_logins,
            ActionKind::Denied => &mut self.denied,
            ActionKind::Change | ActionKind::ChangeFailed => &mut self.changes,
        } += 1;
    }

    fn write(&self, json: &mut Json) {
        json.key("logins").value(self.logins);
        json.key("failedLogins").value(self.failed_logins);
        json.key("denied").value(self.denied);
        json.key("changes").value(self.changes);
    }
}

/// The first and last time seen; lines without a timestamp do not count.
#[derive(Clone, Copy, Default)]
struct Span {
    first: i64,
    last: i64,
}

impl Span {
    fn add(&mut self, time_ms: i64) {
        if time_ms > 0 && (self.first == 0 || time_ms < self.first) {
            self.first = time_ms;
        }
        self.last = self.last.max(time_ms);
    }

    fn write(&self, json: &mut Json) {
        json.key("from").value(self.first);
        json.key("to").value(self.last);
    }

    /// Finds which of the span's [`TREND_BINS`] parts a time falls in, without a division
    /// for each.
    fn bins(self) -> impl Fn(i64) -> usize {
        let per_ms = TREND_BINS as f64 / (self.last - self.first + 1) as f64;
        move |time_ms| ((time_ms - self.first) as f64 * per_ms) as usize
    }
}

/// The activities that pass the filters. The failure of a change is part of that change.
pub(super) fn activities<'a>(
    engine: &'a Engine,
    selection: &'a Selection,
) -> impl Iterator<Item = (u32, &'a Activity)> {
    (0..).zip(&engine.activities).filter(|(_, activity)| {
        activity.kind != ActionKind::ChangeFailed && selection.covers(engine, activity)
    })
}

#[derive(Default)]
struct UserTally {
    queries: Tally,
    counts: Counts,
    span: Span,
    trend: Vec<u32>,
    entries: u32,
    /// Connections per address.
    hosts: HashMap<u32, u32>,
    drivers: Vec<u32>,
}

/// Writes `span`, the time everything below falls in, and `users`.
pub(super) fn write_users(
    json: &mut Json,
    engine: &Engine,
    selection: &Selection,
    groups: &Groups,
    ranks: &Ranks,
) {
    let activities: Vec<&Activity> = activities(engine, selection)
        .map(|(_, activity)| activity)
        .collect();
    let queries = groups.queries.iter().map(|query| {
        let (cell, _) = &groups.cells[query.cell as usize];
        (query.time_ms, query.ctx, cell.user)
    });
    let actions = activities
        .iter()
        .map(|activity| (activity.time_ms, activity.ctx, engine.actor_of(activity)));
    let entries = queries.chain(actions);
    let mut whole = Span::default();
    entries.clone().for_each(|(time_ms, ..)| whole.add(time_ms));
    let bin = whole.bins();

    // By user id; the last one is for queries of connections whose login is not in the log.
    let known = engine.users.names.len();
    let place = |user: u32| (user as usize).min(known);
    let mut users: Vec<UserTally> = Vec::new();
    users.resize_with(known + 1, UserTally::default);
    // The user each connection was last counted for.
    let mut counted: Vec<Option<u32>> = vec![None; engine.context_info.len()];
    for (time_ms, ctx, user) in entries {
        let tally = &mut users[place(user)];
        if tally.entries == 0 {
            tally.trend.resize(TREND_BINS, 0);
        }
        tally.entries += 1;
        tally.span.add(time_ms);
        if time_ms > 0 {
            tally.trend[bin(time_ms)] += 1;
        }
        if counted[ctx as usize].replace(user) == Some(user) {
            continue;
        }
        let context = &engine.context_info[ctx as usize];
        if context.host != NONE {
            *tally.hosts.entry(context.host).or_default() += 1;
        }
        if context.driver != NONE && !tally.drivers.contains(&context.driver) {
            tally.drivers.push(context.driver);
        }
    }
    for activity in activities {
        users[place(engine.actor_of(activity))]
            .counts
            .add(activity.kind);
    }
    for (user, queries) in groups.by(ranks, |cell| cell.user) {
        users[place(user)].queries = queries;
    }
    let users = (0..)
        .map(|index| if index == known { NONE } else { index as u32 })
        .zip(users)
        .filter(|(_, tally)| tally.entries > 0);
    let users = sorted(users, |(user, tally)| {
        (Reverse((tally.queries.total_ms, tally.entries)), *user)
    });

    json.key("span").object(|json| whole.write(json));
    json.key("users").array(users, |json, (user, tally)| {
        let hosts = sorted(tally.hosts, |&(host, connections)| {
            (Reverse(connections), host)
        });
        json.object(|json| {
            json.key("name").value(engine.users.name(user));
            let db = engine.user_dbs.get(user as usize);
            json.key("db").value(db.map_or("", String::as_str));
            json.key("active").object(|json| tally.span.write(json));
            tally.counts.write(json);
            json.key("clientCount").value(hosts.len());
            let listed = hosts.into_iter().take(LISTED_ADDRESSES);
            json.key("clients").array(listed, |json, (host, _)| {
                json.value(engine.hosts.name(host));
            });
            json.key("drivers").array(tally.drivers, |json, driver| {
                json.value(driver);
            });
            json.key("trend").array(tally.trend, |json, count| {
                json.value(count);
            });
            tally.queries.write(json);
        });
    });
}

/// Why changes failed: the index of each failed one with the error. A connection runs one
/// command at a time, so a failure belongs to the last change on its connection.
fn change_errors(engine: &Engine) -> HashMap<u32, u32> {
    let is_change = |kind| matches!(kind, ActionKind::Change | ActionKind::ChangeFailed);
    let mut changes: Vec<(u32, &Activity)> = (0..)
        .zip(&engine.activities)
        .filter(|(_, activity)| is_change(activity.kind))
        .collect();
    changes.sort_by_key(|(_, activity)| activity.time_ms);
    let mut last: HashMap<u32, (u32, u32)> = HashMap::default();
    let mut errors = HashMap::default();
    for (index, activity) in changes {
        if activity.kind == ActionKind::Change {
            last.insert(activity.ctx, (index, activity.detail));
        } else if let Some(&(change, detail)) = last.get(&activity.ctx)
            && (activity.detail == detail || engine.texts.name(activity.detail).is_empty())
        {
            errors.insert(change, activity.name);
        }
    }
    errors
}

/// A collection the user queried, was kept out of or changed.
#[derive(Default)]
struct Touched {
    count: u32,
    total_ms: u64,
    ops: Vec<(u8, u32)>,
    denied: u32,
    changes: u32,
    last_at: i64,
}

#[derive(Default)]
struct DeniedCommand {
    count: u32,
    last_at: i64,
    targets: HashMap<u32, u32>,
}

#[derive(Default)]
struct Change {
    count: u32,
    failed: u32,
    /// Of the last one that failed.
    error: Option<u32>,
    last_at: i64,
}

/// Where the user connected from, and with what.
#[derive(Default)]
struct Origin {
    queries: u32,
    counts: Counts,
    last_at: i64,
}

#[derive(Default)]
struct Hour {
    queries: u32,
    counts: Counts,
}

/// Writes `activity`: what one user did. `groups` and `activities` hold only theirs.
pub(super) fn write_activity(
    json: &mut Json,
    engine: &Engine,
    groups: &Groups,
    activities: &[(u32, &Activity)],
) {
    let errors = change_errors(engine);
    let mut span = Span::default();
    let mut counts = Counts::default();
    let mut hours: HashMap<i64, Hour> = HashMap::default();
    let mut touched: HashMap<&str, Touched> = HashMap::default();
    let mut denied: HashMap<u32, DeniedCommand> = HashMap::default();
    let mut changes: HashMap<(u32, u32, u32), Change> = HashMap::default();
    let mut origins: HashMap<(u32, u32), Origin> = HashMap::default();

    for (cell, tally) in &groups.cells {
        let name = engine.namespaces.name(cell.namespace);
        let known = touched.entry(name).or_default();
        known.count += tally.count;
        known.total_ms += tally.total_ms;
        known.last_at = known.last_at.max(tally.last_at);
        match known.ops.iter_mut().find(|(op, _)| *op == cell.op) {
            Some((_, count)) => *count += tally.count,
            None => known.ops.push((cell.op, tally.count)),
        }
    }
    let origin_of = |ctx: u32| {
        let context = &engine.context_info[ctx as usize];
        (context.host, context.driver)
    };
    for query in &groups.queries {
        span.add(query.time_ms);
        if query.time_ms > 0 {
            let hour = hours.entry(query.time_ms.div_euclid(HOUR_MS)).or_default();
            hour.queries += 1;
        }
        let origin = origins.entry(origin_of(query.ctx)).or_default();
        origin.queries += 1;
        origin.last_at = origin.last_at.max(query.time_ms);
    }
    for &(index, activity) in activities {
        let at = activity.time_ms;
        span.add(at);
        counts.add(activity.kind);
        if at > 0 {
            let hour = hours.entry(at.div_euclid(HOUR_MS)).or_default();
            hour.counts.add(activity.kind);
        }
        let origin = origins.entry(origin_of(activity.ctx)).or_default();
        origin.counts.add(activity.kind);
        origin.last_at = origin.last_at.max(at);

        // A database alone is no collection.
        let target = engine.texts.name(activity.target);
        if target.contains('.') {
            let known = touched.entry(target).or_default();
            known.last_at = known.last_at.max(at);
            known.denied += u32::from(activity.kind == ActionKind::Denied);
            known.changes += u32::from(activity.kind == ActionKind::Change);
        }
        match activity.kind {
            ActionKind::Denied => {
                let known = denied.entry(activity.name).or_default();
                known.count += 1;
                known.last_at = known.last_at.max(at);
                *known.targets.entry(activity.target).or_default() += 1;
            }
            ActionKind::Change => {
                let key = (activity.name, activity.target, activity.detail);
                let known = changes.entry(key).or_default();
                let error = errors.get(&index).copied();
                known.count += 1;
                known.failed += u32::from(error.is_some());
                if at >= known.last_at {
                    known.last_at = at;
                    known.error = error.or(known.error);
                }
            }
            _ => {}
        }
    }

    let hours = sorted(hours, |&(hour, _)| hour);
    let touched = sorted(touched, |(name, known)| {
        (
            Reverse((known.total_ms, known.denied + known.changes)),
            *name,
        )
    });
    let denied = sorted(denied, |(name, known)| (Reverse(known.count), *name));
    let changes = sorted(changes, |(key, known)| (Reverse(known.last_at), *key));
    let failed: u32 = changes.iter().map(|(_, change)| change.failed).sum();
    let origins = sorted(origins, |(key, known)| (Reverse(known.last_at), *key));

    let text = |id: u32| engine.texts.name(id);
    json.key("activity").object(|json| {
        json.key("active").object(|json| span.write(json));
        counts.write(json);
        json.key("failedChanges").value(failed);
        json.key("hourly").array(hours, |json, (hour, known)| {
            json.object(|json| {
                json.key("t").value(hour * HOUR_MS);
                json.key("queries").value(known.queries);
                known.counts.write(json);
            });
        });
        json.key("touched").array(touched, |json, (name, known)| {
            let ops = sorted(known.ops, |&(op, count)| (Reverse(count), op));
            json.object(|json| {
                json.key("ns").value(name);
                json.key("count").value(known.count);
                json.key("totalMs").value(known.total_ms);
                json.key("ops").array(ops, |json, (op, count)| {
                    json.object(|json| {
                        json.key("name").value(MongoOp::from_u8(op).as_str());
                        json.key("count").value(count);
                    });
                });
                json.key("denied").value(known.denied);
                json.key("changes").value(known.changes);
                json.key("lastAt").value(known.last_at);
            });
        });
        json.key("deniedCommands")
            .array(denied, |json, (name, known)| {
                let targets = sorted(known.targets, |&(target, count)| {
                    (Reverse(count), text(target))
                });
                json.object(|json| {
                    json.key("name").value(text(name));
                    json.key("count").value(known.count);
                    json.key("lastAt").value(known.last_at);
                    json.key("targets").array(targets, |json, (target, count)| {
                        json.object(|json| {
                            json.key("name").value(text(target));
                            json.key("count").value(count);
                        });
                    });
                });
            });
        json.key("changed")
            .array(changes, |json, ((name, target, detail), known)| {
                json.object(|json| {
                    json.key("name").value(text(name));
                    json.key("target").value(text(target));
                    json.key("detail").value(text(detail));
                    json.key("count").value(known.count);
                    json.key("failed").value(known.failed);
                    json.key("error").value(text(known.error.unwrap_or(NONE)));
                    json.key("lastAt").value(known.last_at);
                });
            });
        json.key("origins")
            .array(origins, |json, ((host, driver), known)| {
                json.object(|json| {
                    json.key("client").value(engine.hosts.name(host));
                    write_driver(json, driver);
                    json.key("queries").value(known.queries);
                    known.counts.write(json);
                    json.key("lastAt").value(known.last_at);
                });
            });
    });
}

/// The position of a driver in the report's `drivers`, or -1.
fn write_driver(json: &mut Json, driver: u32) {
    let position = if driver == NONE {
        -1
    } else {
        i64::from(driver)
    };
    json.key("driver").value(position);
}

/// Which part of a user's log to show: `MongoLogQuery` in `src/mongo/types.ts`.
pub struct LogQuery {
    /// The user; empty for the queries of connections whose login is not in the log.
    name: String,
    /// `query`, `login`, `denied`, `change` or `all`.
    kind: String,
    oldest_first: bool,
    offset: usize,
    limit: usize,
}
from_json!(LogQuery {
    name,
    kind,
    oldest_first,
    offset,
    limit
});

/// One entry of a user's log: a single thing they did, or several of the same at once.
struct Burst {
    kind: &'static str,
    what: What,
    ctx: u32,
    at: i64,
    until: i64,
    count: u32,
    total_ms: u64,
    /// Targets of denied commands with their counts.
    targets: Vec<(u32, u32)>,
}

#[derive(Clone, Copy)]
enum What {
    /// The slowest of the runs.
    Query(u32),
    Activity {
        name: u32,
        target: u32,
        detail: u32,
        error: u32,
    },
}

/// What one user did in time order, as JSON; `null` for a user the log does not have.
pub fn user_log(engine: &Engine, filters: &Filters, query: &LogQuery) -> String {
    let context = Context::new(engine);
    let selection = Selection::new(&context, filters);
    let user = match &*query.name {
        "" => NONE,
        name => match engine.users.find(name) {
            Some(user) => user,
            None => return "null".into(),
        },
    };
    let wants = |kind: &str| query.kind == "all" || query.kind == kind;

    let mut counts = Counts::default();
    let mut queries = 0u32;
    let mut entries: Vec<(i64, Entry)> = Vec::new();
    for (index, row) in (0..).zip(&engine.rows) {
        if engine.user_of(row) == user
            && selection.matches(engine, row)
            && selection.issue_allows(issues_of(engine, row))
        {
            queries += 1;
            if wants("query") {
                entries.push((row.time_ms, Entry::Query(index)));
            }
        }
    }
    for (index, activity) in activities(engine, &selection) {
        if engine.actor_of(activity) == user {
            counts.add(activity.kind);
            let kind = match activity.kind {
                ActionKind::Login | ActionKind::FailedLogin => "login",
                ActionKind::Denied => "denied",
                ActionKind::Change | ActionKind::ChangeFailed => "change",
            };
            if wants(kind) {
                entries.push((activity.time_ms, Entry::Activity(index)));
            }
        }
    }
    entries.sort_by_key(|&(time_ms, _)| time_ms);
    let mut bursts = into_bursts(&context, &entries);
    if !query.oldest_first {
        bursts.reverse();
    }

    let mut json = Json::with_capacity(64 * 1024);
    json.object(|json| {
        json.key("queries").value(queries);
        counts.write(json);
        json.key("total").value(bursts.len());
        let shown = bursts.into_iter().skip(query.offset).take(query.limit);
        json.key("entries").array(shown, |json, burst| {
            json.object(|json| write_burst(json, &context, burst));
        });
    });
    json.finish()
}

/// A row or an activity of the engine.
#[derive(Clone, Copy)]
enum Entry {
    Query(u32),
    Activity(u32),
}

/// Puts entries of the same kind that start within a minute into one: an application opens
/// its connections at once and repeats its queries. `entries` are in time order.
fn into_bursts(context: &Context, entries: &[(i64, Entry)]) -> Vec<Burst> {
    let engine = context.engine;
    let errors = change_errors(engine);
    let mut bursts: Vec<Burst> = Vec::new();
    // The last burst of each kind.
    let mut last: HashMap<(&str, [u32; 4]), usize> = HashMap::default();
    for &(at, entry) in entries {
        let (kind, key, ctx, what) = match entry {
            Entry::Query(index) => {
                let row = &engine.rows[index as usize];
                let key = [row.namespace, row.op as u32, context.group_of(row), 0];
                ("query", key, row.ctx, What::Query(index))
            }
            Entry::Activity(index) => {
                let activity = &engine.activities[index as usize];
                let &Activity {
                    ctx,
                    name,
                    target,
                    detail,
                    ..
                } = activity;
                let error = errors.get(&index).copied().unwrap_or(NONE);
                let origin = &engine.context_info[ctx as usize];
                let by_origin = [name, origin.host, origin.driver, 0];
                let (kind, key) = match activity.kind {
                    ActionKind::Login => ("login", by_origin),
                    ActionKind::FailedLogin => ("failedLogin", by_origin),
                    ActionKind::Denied => ("denied", by_origin),
                    _ => ("change", [name, target, detail, error]),
                };
                let what = What::Activity {
                    name,
                    target,
                    detail,
                    error,
                };
                (kind, key, ctx, what)
            }
        };
        let index = last.entry((kind, key)).or_insert(bursts.len());
        if *index < bursts.len() && at - bursts[*index].at >= BURST_MS {
            *index = bursts.len();
        }
        if *index == bursts.len() {
            bursts.push(Burst {
                kind,
                what,
                ctx,
                at,
                until: at,
                count: 0,
                total_ms: 0,
                targets: Vec::new(),
            });
        }
        let burst = &mut bursts[*index];
        burst.until = at;
        burst.count += 1;
        match (&mut burst.what, what) {
            (What::Query(slowest), What::Query(row)) => {
                let duration = |row: u32| engine.rows[row as usize].duration_ms;
                burst.total_ms += u64::from(duration(row));
                if duration(row) > duration(*slowest) {
                    *slowest = row;
                }
            }
            (_, What::Activity { target, .. }) if kind == "denied" => {
                match burst.targets.iter_mut().find(|known| known.0 == target) {
                    Some(known) => known.1 += 1,
                    None => burst.targets.push((target, 1)),
                }
            }
            _ => {}
        }
    }
    bursts
}

fn write_burst(json: &mut Json, context: &Context, mut burst: Burst) {
    let engine = context.engine;
    let origin = &engine.context_info[burst.ctx as usize];
    json.key("kind").value(burst.kind);
    json.key("at").value(burst.at);
    json.key("until").value(burst.until);
    json.key("count").value(burst.count);
    json.key("client").value(engine.hosts.name(origin.host));
    write_driver(json, origin.driver);
    let text = |id: u32| engine.texts.name(id);
    match burst.what {
        What::Query(row) => {
            json.key("totalMs").value(burst.total_ms);
            json.key("run");
            write_operation(json, context, row);
        }
        What::Activity {
            name,
            target,
            detail,
            error,
        } => {
            json.key("name").value(text(name));
            json.key("target").value(text(target));
            json.key("detail").value(text(detail));
            json.key("error").value(text(error));
            burst.targets.sort_by_key(|&(_, count)| Reverse(count));
            json.key("targetCount").value(burst.targets.len());
            let listed = burst.targets.into_iter().take(LISTED_TARGETS);
            json.key("targets").array(listed, |json, (target, _)| {
                json.value(text(target));
            });
        }
    }
}
