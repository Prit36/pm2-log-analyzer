//! The JSON of the dashboard and detail reports.

use super::filter::{ISSUES, IssueTotals, Selection, issues_of};
use super::tally::Tally;
use super::users::{write_activity, write_users};
use super::{
    Context, Groups, MAX_DETAIL_ROWS, MAX_OPERATIONS, ShapeTally, map, missing_indexes, shape_id,
    suggestions,
};
use crate::fingerprint::{MongoOp, create_index_command};
use crate::store::{Activity, Engine, MAX_EVENT_DETAILS, NONE};
use json_core::Json;
use simd_core::{HashMap, HashSet};

/// Clients listed in a report, busiest first.
const MAX_CLIENTS: usize = 300;
/// Details listed per event, most frequent first.
const LISTED_EVENT_DETAILS: usize = 50;

/// `list` with most time first.
fn by_time<K: Ord + Copy>(mut list: Vec<(K, Tally)>) -> Vec<(K, Tally)> {
    list.sort_unstable_by_key(|(key, tally)| (std::cmp::Reverse(tally.total_ms), *key));
    list
}

/// Writes members of the report.
type Section<'a> = &'a (dyn Fn(&mut Json) + Sync);

/// What each of the `sections` writes.
fn write_sections<const N: usize>(sections: [Section; N]) -> Vec<String> {
    map(sections, |section| {
        let mut json = Json::default();
        section(&mut json);
        json.finish()
    })
}

pub(super) fn write_report(
    context: &Context,
    selection: &Selection,
    groups: &Groups,
    order: &str,
) -> String {
    let engine = context.engine;
    let ranked = || {
        let ranks = &groups.ranks();
        let shapes = &groups.shapes(ranks);
        write_sections([
            &|json| {
                json.key("totalLines").value(engine.total_lines);
                json.key("summary")
                    .object(|json| groups.summary(ranks).write(json));
                write_issues(json, &groups.issues);
                write_suggestions(json, context, shapes);
            },
            &|json| {
                let collections = groups.by(ranks, |cell| cell.namespace);
                write_collections(json, context, shapes, collections);
            },
            &|json| write_indexes(json, context, shapes, groups.indexes(ranks, context)),
            &|json| write_shapes(json, context, shapes),
            &|json| {
                groups.write_timeline(ranks, json);
                groups.bins.write(json);
            },
            &|json| write_clients(json, engine, groups.by(ranks, |cell| cell.host)),
            &|json| write_users(json, engine, selection, groups, ranks),
        ])
    };
    // Ranking takes about as long as these.
    let others = || {
        write_sections([
            &|json| {
                let operations = groups.top_rows(engine, order, MAX_OPERATIONS);
                write_operations(json, context, &operations);
            },
            &|json| {
                write_drivers(json, engine);
                write_connections(json, engine);
                write_events(json, engine);
                write_options(json, engine);
            },
        ])
    };
    let parts: [&(dyn Fn() -> Vec<String> + Sync); 2] = [&ranked, &others];
    let mut sections: Vec<String> = map(parts, |write| write()).into_iter().flatten().collect();
    // The operations come before the clients.
    sections[5..8].rotate_right(1);
    format!("{{{}}}", sections.join(","))
}

fn write_suggestions(json: &mut Json, context: &Context, shapes: &[ShapeTally]) {
    let engine = context.engine;
    json.key("suggestions")
        .array(suggestions(context, shapes), |json, suggestion| {
            let namespace = engine.namespaces.name(suggestion.namespace);
            let command = create_index_command(collection_of(namespace), &suggestion.pattern);
            json.object(|json| {
                json.key("ns").value(namespace);
                json.key("keys").value(&suggestion.pattern);
                json.key("command").value(command);
                json.key("plan")
                    .value(engine.plans.name(suggestion.current_plan));
                json.key("count").value(suggestion.tally.count);
                json.key("totalMs").value(suggestion.tally.total_ms);
                json.key("docs").value(suggestion.tally.docs);
                json.key("returned").value(suggestion.tally.returned);
                json.key("shapes").array(&suggestion.shapes, |json, id| {
                    json.value(id);
                });
            });
        });
}

/// `activities` are those of the user the detail is about, with their positions.
pub(super) fn write_detail(
    context: &Context,
    groups: &Groups,
    activities: Option<&[(u32, &Activity)]>,
) -> String {
    let engine = context.engine;
    let operations = groups.top_rows(engine, "duration", MAX_DETAIL_ROWS);
    let ranks = &groups.ranks();
    let mut shapes = groups.shapes(ranks);
    let shape_count = shapes.len();
    shapes.truncate(MAX_DETAIL_ROWS);

    let ranking =
        |json: &mut Json, name: &str, list: Vec<(u32, Tally)>, label: &dyn Fn(u32) -> String| {
            json.key(&format!("{name}Count")).value(list.len());
            json.key(name).array(
                list.into_iter().take(MAX_DETAIL_ROWS),
                |json, (id, tally)| {
                    json.object(|json| {
                        json.key("name").value(label(id));
                        tally.write(json);
                    });
                },
            );
        };

    let mut json = Json::with_capacity(64 * 1024);
    json.object(|json| {
        json.key("summary")
            .object(|json| groups.summary(ranks).write(json));
        groups.write_timeline(ranks, json);
        groups.bins.write(json);
        json.key("shapesCount").value(shape_count);
        write_shapes(json, context, &shapes);
        ranking(
            json,
            "plans",
            by_time(groups.by(ranks, |cell| cell.plan)),
            &|id| engine.plans.name(id).to_string(),
        );
        ranking(
            json,
            "collections",
            by_time(groups.by(ranks, |cell| cell.namespace)),
            &|id| engine.namespaces.name(id).to_string(),
        );
        ranking(
            json,
            "clients",
            by_time(groups.by(ranks, |cell| cell.host)),
            &|id| engine.hosts.name(id).to_string(),
        );
        ranking(
            json,
            "users",
            by_time(groups.by(ranks, |cell| cell.user)),
            &|id| engine.users.name(id).to_string(),
        );
        write_operations(json, context, &operations);
        if let Some(activities) = activities {
            write_activity(json, engine, groups, activities);
        }
    });
    json.finish()
}

/// The collection part of `db.collection`.
fn collection_of(namespace: &str) -> &str {
    namespace
        .split_once('.')
        .map_or(namespace, |(_, name)| name)
}

fn write_issues(json: &mut Json, issues: &IssueTotals) {
    let named = std::iter::once(("all", issues.all)).chain(ISSUES.into_iter().zip(issues.each));
    json.key("issues").object(|json| {
        for (name, (count, total_ms)) in named {
            json.key(name).object(|json| {
                json.key("count").value(count);
                json.key("totalMs").value(total_ms);
            });
        }
    });
}

fn write_shapes(json: &mut Json, context: &Context, shapes: &[ShapeTally]) {
    let engine = context.engine;
    json.key("shapes").array(shapes, |json, shape| {
        let known = &engine.shapes[shape.group as usize].shape;
        let collection = collection_of(engine.namespaces.name(shape.namespace));
        json.object(|json| {
            json.key("id").value(shape.id());
            json.key("ns")
                .value(engine.namespaces.name(shape.namespace));
            json.key("op").value(MongoOp::from_u8(shape.op).as_str());
            json.key("text").value(&known.text);
            json.key("regex").value(&known.regex);
            json.key("plan").value(engine.plans.name(shape.main_plan()));
            json.key("planCount").value(shape.plans.len());
            json.key("indexCommands")
                .array(missing_indexes(context, shape), |json, pattern| {
                    json.value(create_index_command(collection, pattern));
                });
            shape.tally.write(json);
        });
    });
}

fn write_collections(
    json: &mut Json,
    context: &Context,
    shapes: &[ShapeTally],
    collections: Vec<(u32, Tally)>,
) {
    let mut shape_counts: HashMap<u32, u32> = HashMap::default();
    for shape in shapes {
        *shape_counts.entry(shape.namespace).or_default() += 1;
    }
    json.key("collections")
        .array(by_time(collections), |json, (id, tally)| {
            json.object(|json| {
                json.key("ns").value(context.engine.namespaces.name(id));
                json.key("shapes").value(shape_counts[&id]);
                tally.write(json);
            });
        });
}

fn write_indexes(
    json: &mut Json,
    context: &Context,
    shapes: &[ShapeTally],
    indexes: Vec<((u32, u32), Tally)>,
) {
    let mut users: HashMap<(u32, u32), HashSet<(u8, u32)>> = HashMap::default();
    for shape in shapes {
        for &(plan, ..) in &shape.plans {
            for &index in &context.plan_indexes[plan as usize] {
                users
                    .entry((shape.namespace, index))
                    .or_default()
                    .insert((shape.op, shape.group));
            }
        }
    }
    json.key("indexes")
        .array(by_time(indexes), |json, (key, tally)| {
            json.object(|json| {
                json.key("ns").value(context.engine.namespaces.name(key.0));
                json.key("keys").value(context.indexes.name(key.1));
                json.key("shapes").value(users[&key].len());
                tally.write(json);
            });
        });
}

fn write_operations(json: &mut Json, context: &Context, rows: &[u32]) {
    json.key("operations").array(rows, |json, &index| {
        write_operation(json, context, index);
    });
}

/// The query stored as row `index`.
pub(super) fn write_operation(json: &mut Json, context: &Context, index: u32) {
    let engine = context.engine;
    let row = &engine.rows[index as usize];
    let issues = issues_of(engine, row);
    json.object(|json| {
        json.key("row").value(index);
        json.key("at").value(row.time_ms);
        json.key("ns").value(engine.namespaces.name(row.namespace));
        json.key("op").value(row.op.as_str());
        json.key("shape")
            .value(shape_id(row.namespace, row.op as u8, context.group_of(row)));
        json.key("plan").value(engine.plans.name(row.plan));
        json.key("client").value(engine.hosts.name(row.host));
        json.key("user")
            .value(engine.users.name(engine.user_of(row)));
        json.key("durationMs").value(row.duration_ms);
        json.key("planningMs").value(row.planning_ms);
        json.key("readMs").value(row.read_ms);
        json.key("readKb").value(row.read_kb);
        json.key("cpuMs").value(row.cpu_ms);
        json.key("docs").value(row.docs);
        json.key("keysRead").value(row.keys);
        json.key("returned").value(row.returned);
        json.key("responseBytes").value(row.response_bytes);
        let found = (0..ISSUES.len()).filter(|index| issues & (1 << index) != 0);
        json.key("issues").array(found, |json, index| {
            json.value(ISSUES[index]);
        });
    });
}

fn write_clients(json: &mut Json, engine: &Engine, mut clients: Vec<(u32, Tally)>) {
    // Clients that connected without a slow query are listed too.
    let mut is_listed = vec![false; engine.hosts.names.len()];
    clients
        .iter()
        .for_each(|&(id, _)| is_listed[id as usize] = true);
    let others = (0..).zip(is_listed).filter(|&(_, is_listed)| !is_listed);
    clients.extend(others.map(|(id, _)| (id, Tally::default())));
    let mut users: HashMap<u32, Vec<u32>> = HashMap::default();
    let mut drivers: HashMap<u32, Vec<u32>> = HashMap::default();
    for context in &engine.context_info {
        for (map, id) in [(&mut users, context.user), (&mut drivers, context.driver)] {
            if id != NONE && context.host != NONE {
                let known = map.entry(context.host).or_default();
                if !known.contains(&id) {
                    known.push(id);
                }
            }
        }
    }
    let mut list = by_time(clients);
    list.sort_by_key(|(id, tally)| {
        let opened = engine.host_info[*id as usize].opened;
        std::cmp::Reverse((tally.total_ms, opened))
    });
    let names = |map: &HashMap<u32, Vec<u32>>, id: u32| map.get(&id).cloned().unwrap_or_default();
    json.key("clientCount").value(list.len());
    json.key("clients")
        .array(list.into_iter().take(MAX_CLIENTS), |json, (id, tally)| {
            let info = &engine.host_info[id as usize];
            json.object(|json| {
                json.key("name").value(engine.hosts.name(id));
                json.key("opened").value(info.opened);
                json.key("logins").value(info.logins);
                json.key("failedLogins").value(info.failed_logins);
                json.key("users").array(names(&users, id), |json, user| {
                    json.value(engine.users.name(user));
                });
                json.key("drivers")
                    .array(names(&drivers, id), |json, driver| {
                        json.value(driver);
                    });
                tally.write(json);
            });
        });
}

/// In id order, because clients and users refer to drivers by position.
fn write_drivers(json: &mut Json, engine: &Engine) {
    let mut connections = vec![0u32; engine.drivers.len()];
    for context in &engine.context_info {
        if let Some(count) = connections.get_mut(context.driver as usize) {
            *count += 1;
        }
    }
    json.key("drivers").array(
        engine.drivers.iter().zip(connections),
        |json, (driver, count)| {
            json.object(|json| {
                json.key("name").value(&driver.name);
                json.key("version").value(&driver.version);
                json.key("platform").value(&driver.platform);
                json.key("os").value(&driver.os);
                json.key("app").value(&driver.app);
                json.key("connections").value(count);
            });
        },
    );
}

fn write_connections(json: &mut Json, engine: &Engine) {
    let mut hours: Vec<_> = engine.connection_hours.iter().collect();
    hours.sort_unstable_by_key(|&(&hour, _)| hour);
    let total = |count: fn(&crate::store::ConnectionHour) -> u32| -> u64 {
        hours
            .iter()
            .map(|(_, bucket)| u64::from(count(bucket)))
            .sum()
    };
    let logins: u64 = engine
        .host_info
        .iter()
        .map(|host| u64::from(host.logins))
        .sum();
    let failed: u64 = engine
        .host_info
        .iter()
        .map(|host| u64::from(host.failed_logins))
        .sum();
    json.key("connections").object(|json| {
        json.key("opened").value(total(|bucket| bucket.opened));
        json.key("closed").value(total(|bucket| bucket.closed));
        json.key("peak").value(
            hours
                .iter()
                .map(|(_, bucket)| bucket.peak)
                .max()
                .unwrap_or(0),
        );
        json.key("logins").value(logins);
        json.key("failedLogins").value(failed);
        json.key("hourly").array(&hours, |json, (hour, bucket)| {
            json.object(|json| {
                json.key("t").value(*hour * 3_600_000);
                json.key("opened").value(bucket.opened);
                json.key("closed").value(bucket.closed);
                json.key("peak").value(bucket.peak);
            });
        });
    });
}

/// Most frequent first, then by name.
fn by_count<'a>(items: impl Iterator<Item = (&'a str, u32)>) -> Vec<(&'a str, u32)> {
    let mut list: Vec<_> = items.collect();
    list.sort_unstable_by_key(|&(name, count)| (std::cmp::Reverse(count), name));
    list
}

fn write_events(json: &mut Json, engine: &Engine) {
    let severity_rank = |severity: u8| match severity {
        b'F' => 0,
        b'E' => 1,
        b'W' => 2,
        _ => 3,
    };
    let mut order: Vec<usize> = (0..engine.events.len()).collect();
    order.sort_by_key(|&index| {
        let event = &engine.events[index];
        (
            severity_rank(event.severity),
            std::cmp::Reverse(event.count),
        )
    });
    json.key("events").array(order, |json, index| {
        let event = &engine.events[index];
        let mut hours: Vec<_> = event.hours.iter().collect();
        hours.sort_unstable();
        let details = by_count(
            event
                .details
                .iter()
                .map(|(text, &count)| (&text[..], count)),
        );
        let mut users: HashMap<u32, u32> = HashMap::default();
        for (&context, count) in &event.contexts {
            *users
                .entry(engine.context_info[context as usize].user)
                .or_default() += count;
        }
        let users = by_count(
            users
                .into_iter()
                .map(|(user, count)| (engine.users.name(user), count)),
        );
        json.object(|json| {
            json.key("index").value(index);
            json.key("severity")
                .value(std::str::from_utf8(&[event.severity]).unwrap_or("I"));
            json.key("id").value(event.id);
            json.key("component").value(&event.component);
            json.key("message").value(&event.message);
            json.key("code").value(&event.code);
            json.key("count").value(event.count);
            json.key("firstAt").value(event.first_ms);
            json.key("lastAt").value(event.last_ms);
            json.key("hourly").array(hours, |json, (hour, count)| {
                json.object(|json| {
                    json.key("t").value(hour * 3_600_000);
                    json.key("count").value(count);
                });
            });
            json.key("detailCount").value(details.len());
            json.key("detailsCut")
                .value(details.len() >= MAX_EVENT_DETAILS);
            json.key("details").array(
                details.into_iter().take(LISTED_EVENT_DETAILS),
                |json, (text, count)| {
                    json.object(|json| {
                        json.key("text").value(text);
                        json.key("count").value(count);
                    });
                },
            );
            json.key("users").array(users, |json, (user, count)| {
                json.object(|json| {
                    json.key("name").value(user);
                    json.key("count").value(count);
                });
            });
        });
    });
}

/// What the filter menus offer, whatever the current filters are.
fn write_options(json: &mut Json, engine: &Engine) {
    let mut ops = [0u32; MongoOp::ALL.len()];
    let mut days: Vec<i64> = Vec::new();
    for row in &engine.rows {
        ops[row.op as usize] += 1;
        let day = row.time_ms.div_euclid(86_400_000);
        if row.time_ms > 0 && days.last() != Some(&day) && !days.contains(&day) {
            days.push(day);
        }
    }
    days.sort_unstable();
    let mut collections: Vec<&String> = engine.namespaces.names.iter().collect();
    collections.sort_unstable();
    let mut users: Vec<&String> = engine.users.names.iter().collect();
    users.sort_unstable();
    let mut ops: Vec<(u32, MongoOp)> = ops.into_iter().zip(MongoOp::ALL).collect();
    ops.retain(|&(count, op)| count > 0 && op != MongoOp::Other);
    ops.sort_by_key(|&(count, _)| std::cmp::Reverse(count));
    json.key("options").object(|json| {
        json.key("operations").array(ops, |json, (_, op)| {
            json.value(op.as_str());
        });
        json.key("collections").array(collections, |json, name| {
            json.value(name);
        });
        json.key("users").array(users, |json, name| {
            json.value(name);
        });
        // Start of each day in epoch ms.
        json.key("days").array(days, |json, day| {
            json.value(day * 86_400_000);
        });
    });
}
