//! The JSON of the dashboard and detail reports.

use super::filter::{ISSUES, IssueTotals, issues_of};
use super::tally::Tally;
use super::write::Json;
use super::{
    Context, Groups, MAX_DETAIL_ROWS, MAX_OPERATIONS, ShapeTally, missing_indexes, shape_id,
    suggestions,
};
use crate::fingerprint::{MongoOp, create_index_command};
use crate::store::{Engine, MAX_EVENT_DETAILS, NONE};
use hashbrown::{HashMap, HashSet};

/// Clients listed in a report, busiest first.
const MAX_CLIENTS: usize = 300;
/// Details listed per event, most frequent first.
const LISTED_EVENT_DETAILS: usize = 50;

/// `map` as a list, most time first.
fn by_time<K: Ord + Copy>(map: HashMap<K, Tally>) -> Vec<(K, Tally)> {
    let mut list: Vec<_> = map.into_iter().collect();
    list.sort_unstable_by_key(|(key, tally)| (std::cmp::Reverse(tally.total_ms), *key));
    list
}

pub(super) fn write_report(
    context: &Context,
    mut groups: Groups,
    issues: &IssueTotals,
    order: &str,
) -> String {
    let engine = context.engine;
    let operations = groups.top_rows(engine, order, MAX_OPERATIONS);
    let mut shapes = groups.shapes();
    let suggested = suggestions(context, &shapes);

    let mut json = Json::with_capacity(512 * 1024);
    json.object(|json| {
        json.key("totalLines").number(engine.total_lines);
        json.key("summary")
            .object(|json| groups.summary().write(json));
        write_issues(json, issues);
        json.key("suggestions")
            .array(&suggested, |json, suggestion| {
                let collection = collection_of(engine.namespaces.name(suggestion.namespace));
                json.object(|json| {
                    json.key("ns")
                        .string(engine.namespaces.name(suggestion.namespace));
                    json.key("keys").string(&suggestion.pattern);
                    json.key("command")
                        .string(&create_index_command(collection, &suggestion.pattern));
                    json.key("plan")
                        .string(engine.plans.name(suggestion.current_plan));
                    json.key("count").number(suggestion.tally.count);
                    json.key("totalMs").number(suggestion.tally.total_ms);
                    json.key("docs").number(suggestion.tally.docs);
                    json.key("returned").number(suggestion.tally.returned);
                    json.key("shapes").array(&suggestion.shapes, |json, id| {
                        json.string(id);
                    });
                });
            });
        let collections = groups.by(|cell| cell.namespace);
        write_collections(json, context, &shapes, collections);
        write_indexes(json, context, &shapes, groups.indexes(context));
        write_shapes(json, context, &mut shapes);
        std::mem::take(&mut groups.hourly).write(json);
        groups.bins.write(json);
        write_operations(json, context, &operations);
        write_clients(json, engine, groups.by(|cell| cell.host));
        write_users(json, engine, groups.by(|cell| cell.user));
        write_drivers(json, engine);
        write_connections(json, engine);
        write_events(json, engine);
        write_options(json, engine);
    });
    json.finish()
}

pub(super) fn write_detail(context: &Context, mut groups: Groups) -> String {
    let engine = context.engine;
    let operations = groups.top_rows(engine, "duration", MAX_DETAIL_ROWS);
    let mut shapes = groups.shapes();
    let shape_count = shapes.len();
    shapes.truncate(MAX_DETAIL_ROWS);

    let ranking =
        |json: &mut Json, name: &str, list: Vec<(u32, Tally)>, label: &dyn Fn(u32) -> String| {
            json.key(&format!("{name}Count")).number(list.len());
            json.key(name).array(
                list.into_iter().take(MAX_DETAIL_ROWS),
                |json, (id, mut tally)| {
                    json.object(|json| {
                        json.key("name").string(&label(id));
                        tally.write(json);
                    });
                },
            );
        };

    let mut json = Json::with_capacity(64 * 1024);
    json.object(|json| {
        json.key("summary")
            .object(|json| groups.summary().write(json));
        std::mem::take(&mut groups.hourly).write(json);
        groups.bins.write(json);
        json.key("shapesCount").number(shape_count);
        write_shapes(json, context, &mut shapes);
        ranking(json, "plans", by_time(groups.by(|cell| cell.plan)), &|id| {
            engine.plans.name(id).to_string()
        });
        ranking(
            json,
            "collections",
            by_time(groups.by(|cell| cell.namespace)),
            &|id| engine.namespaces.name(id).to_string(),
        );
        ranking(
            json,
            "clients",
            by_time(groups.by(|cell| cell.host)),
            &|id| engine.hosts.name(id).to_string(),
        );
        ranking(json, "users", by_time(groups.by(|cell| cell.user)), &|id| {
            engine.users.name(id).to_string()
        });
        write_operations(json, context, &operations);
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
                json.key("count").number(count);
                json.key("totalMs").number(total_ms);
            });
        }
    });
}

fn write_shapes(json: &mut Json, context: &Context, shapes: &mut [ShapeTally]) {
    let engine = context.engine;
    json.key("shapes").array(shapes, |json, shape| {
        let known = &engine.shapes[shape.group as usize].shape;
        let collection = collection_of(engine.namespaces.name(shape.namespace));
        json.object(|json| {
            json.key("id").string(&shape.id());
            json.key("ns")
                .string(engine.namespaces.name(shape.namespace));
            json.key("op").string(MongoOp::from_u8(shape.op).as_str());
            json.key("text").string(&known.text);
            json.key("regex").string(&known.regex);
            json.key("plan")
                .string(engine.plans.name(shape.main_plan()));
            json.key("planCount").number(shape.plans.len());
            json.key("indexCommands")
                .array(missing_indexes(context, shape), |json, pattern| {
                    json.string(&create_index_command(collection, pattern));
                });
            shape.tally.write(json);
        });
    });
}

fn write_collections(
    json: &mut Json,
    context: &Context,
    shapes: &[ShapeTally],
    collections: HashMap<u32, Tally>,
) {
    let mut shape_counts: HashMap<u32, u32> = HashMap::new();
    for shape in shapes {
        *shape_counts.entry(shape.namespace).or_default() += 1;
    }
    json.key("collections")
        .array(by_time(collections), |json, (id, mut tally)| {
            json.object(|json| {
                json.key("ns").string(context.engine.namespaces.name(id));
                json.key("shapes").number(shape_counts[&id]);
                tally.write(json);
            });
        });
}

fn write_indexes(
    json: &mut Json,
    context: &Context,
    shapes: &[ShapeTally],
    indexes: HashMap<(u32, u32), Tally>,
) {
    let mut users: HashMap<(u32, u32), HashSet<(u8, u32)>> = HashMap::new();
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
        .array(by_time(indexes), |json, (key, mut tally)| {
            json.object(|json| {
                json.key("ns").string(context.engine.namespaces.name(key.0));
                json.key("keys").string(context.indexes.name(key.1));
                json.key("shapes").number(users[&key].len());
                tally.write(json);
            });
        });
}

fn write_operations(json: &mut Json, context: &Context, rows: &[u32]) {
    let engine = context.engine;
    json.key("operations").array(rows, |json, &index| {
        let row = &engine.rows[index as usize];
        let issues = issues_of(engine, row);
        json.object(|json| {
            json.key("row").number(index);
            json.key("at").number(row.time_ms);
            json.key("ns").string(engine.namespaces.name(row.namespace));
            json.key("op").string(row.op.as_str());
            json.key("shape").string(&shape_id(
                row.namespace,
                row.op as u8,
                context.group_of(row),
            ));
            json.key("plan").string(engine.plans.name(row.plan));
            json.key("client").string(engine.hosts.name(row.host));
            json.key("user")
                .string(engine.users.name(engine.user_of(row)));
            json.key("durationMs").number(row.duration_ms);
            json.key("planningMs").number(row.planning_ms);
            json.key("readMs").number(row.read_ms);
            json.key("readKb").number(row.read_kb);
            json.key("cpuMs").number(row.cpu_ms);
            json.key("docs").number(row.docs);
            json.key("keysRead").number(row.keys);
            json.key("returned").number(row.returned);
            json.key("responseBytes").number(row.response_bytes);
            let found = (0..ISSUES.len()).filter(|index| issues & (1 << index) != 0);
            json.key("issues").array(found, |json, index| {
                json.string(ISSUES[index]);
            });
        });
    });
}

fn write_clients(json: &mut Json, engine: &Engine, mut clients: HashMap<u32, Tally>) {
    // Clients that connected without a slow query are listed too.
    for id in 0..engine.hosts.names.len() as u32 {
        clients.entry(id).or_default();
    }
    let mut users: HashMap<u32, Vec<u32>> = HashMap::new();
    let mut drivers: HashMap<u32, Vec<u32>> = HashMap::new();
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
    json.key("clientCount").number(list.len());
    json.key("clients").array(
        list.into_iter().take(MAX_CLIENTS),
        |json, (id, mut tally)| {
            let info = &engine.host_info[id as usize];
            json.object(|json| {
                json.key("name").string(engine.hosts.name(id));
                json.key("opened").number(info.opened);
                json.key("logins").number(info.logins);
                json.key("failedLogins").number(info.failed_logins);
                json.key("users").array(names(&users, id), |json, user| {
                    json.string(engine.users.name(user));
                });
                json.key("drivers")
                    .array(names(&drivers, id), |json, driver| {
                        json.number(driver);
                    });
                tally.write(json);
            });
        },
    );
}

fn write_users(json: &mut Json, engine: &Engine, mut users: HashMap<u32, Tally>) {
    for id in 0..engine.users.names.len() as u32 {
        users.entry(id).or_default();
    }
    let mut hosts: HashMap<u32, HashSet<u32>> = HashMap::new();
    for context in &engine.context_info {
        if context.user != NONE && context.host != NONE {
            hosts.entry(context.user).or_default().insert(context.host);
        }
    }
    json.key("users")
        .array(by_time(users), |json, (id, mut tally)| {
            let info = engine
                .user_info
                .get(id as usize)
                .cloned()
                .unwrap_or_default();
            json.object(|json| {
                json.key("name").string(engine.users.name(id));
                json.key("db").string(&info.db);
                json.key("logins").number(info.logins);
                json.key("failedLogins").number(info.failed_logins);
                json.key("clients")
                    .number(hosts.get(&id).map_or(0, HashSet::len));
                tally.write(json);
            });
        });
}

/// In id order, because clients refer to drivers by position.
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
                json.key("name").string(&driver.name);
                json.key("version").string(&driver.version);
                json.key("platform").string(&driver.platform);
                json.key("os").string(&driver.os);
                json.key("app").string(&driver.app);
                json.key("connections").number(count);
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
        json.key("opened").number(total(|bucket| bucket.opened));
        json.key("closed").number(total(|bucket| bucket.closed));
        json.key("peak").number(
            hours
                .iter()
                .map(|(_, bucket)| bucket.peak)
                .max()
                .unwrap_or(0),
        );
        json.key("logins").number(logins);
        json.key("failedLogins").number(failed);
        json.key("hourly").array(&hours, |json, (hour, bucket)| {
            json.object(|json| {
                json.key("t").number(*hour * 3_600_000);
                json.key("opened").number(bucket.opened);
                json.key("closed").number(bucket.closed);
                json.key("peak").number(bucket.peak);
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
        let mut users: HashMap<u32, u32> = HashMap::new();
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
            json.key("index").number(index);
            json.key("severity")
                .string(std::str::from_utf8(&[event.severity]).unwrap_or("I"));
            json.key("id").number(event.id);
            json.key("component").string(&event.component);
            json.key("message").string(&event.message);
            json.key("code").string(&event.code);
            json.key("count").number(event.count);
            json.key("firstAt").number(event.first_ms);
            json.key("lastAt").number(event.last_ms);
            json.key("hourly").array(hours, |json, (hour, count)| {
                json.object(|json| {
                    json.key("t").number(hour * 3_600_000);
                    json.key("count").number(count);
                });
            });
            json.key("detailCount").number(details.len());
            json.key("detailsCut")
                .number(details.len() >= MAX_EVENT_DETAILS);
            json.key("details").array(
                details.into_iter().take(LISTED_EVENT_DETAILS),
                |json, (text, count)| {
                    json.object(|json| {
                        json.key("text").string(text);
                        json.key("count").number(count);
                    });
                },
            );
            json.key("users").array(users, |json, (user, count)| {
                json.object(|json| {
                    json.key("name").string(user);
                    json.key("count").number(count);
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
    let mut ops: Vec<(u32, MongoOp)> = ops.into_iter().zip(MongoOp::ALL).collect();
    ops.retain(|&(count, op)| count > 0 && op != MongoOp::Other);
    ops.sort_by_key(|&(count, _)| std::cmp::Reverse(count));
    json.key("options").object(|json| {
        json.key("operations").array(ops, |json, (_, op)| {
            json.string(op.as_str());
        });
        json.key("collections").array(collections, |json, name| {
            json.string(name);
        });
        // Start of each day in epoch ms.
        json.key("days").array(days, |json, day| {
            json.number(day * 86_400_000);
        });
    });
}
