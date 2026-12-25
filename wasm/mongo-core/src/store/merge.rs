//! Merging decoded shards into the coordinator engine.

use super::{Activity, Engine, EventGroup, Interner, MAX_EVENT_GROUPS, NONE, entry};
use crate::parse::Address;

impl Engine {
    /// Decodes a serialized shard and merges it into `self`.
    pub fn merge_shard_bytes(&mut self, data: &[u8]) -> Result<(), &'static str> {
        self.merge(Self::decode_shard(data)?);
        Ok(())
    }

    /// Appends another engine's rows and folds its names, connections and events in.
    pub fn merge(&mut self, other: Engine) {
        if other.total_lines == 0 {
            return;
        }
        if self.total_lines == 0 {
            *self = other;
            return;
        }
        self.total_lines += other.total_lines;

        let namespaces = remap(&mut self.namespaces, &other.namespaces);
        let plans = remap(&mut self.plans, &other.plans);
        let shapes: Vec<u32> = other
            .shapes
            .into_iter()
            .map(|shape| self.add_shape(shape))
            .collect();
        let drivers: Vec<u32> = other
            .drivers
            .into_iter()
            .map(|driver| self.driver_id(driver))
            .collect();
        let mut hosts = Vec::with_capacity(other.hosts.names.len());
        for (name, info) in other.hosts.names.iter().zip(&other.host_info) {
            let (id, known) = entry(&mut self.hosts, &mut self.host_info, name);
            known.opened += info.opened;
            known.logins += info.logins;
            known.failed_logins += info.failed_logins;
            hosts.push(id);
        }
        let mut users = Vec::with_capacity(other.users.names.len());
        for (name, db) in other.users.names.iter().zip(other.user_dbs) {
            let (id, known) = entry(&mut self.users, &mut self.user_dbs, name);
            if known.is_empty() {
                *known = db;
            }
            users.push(id);
        }
        let mut contexts = Vec::with_capacity(other.contexts.names.len());
        for (name, info) in other.contexts.names.iter().zip(&other.context_info) {
            let (host, remote) = match hosts.get(info.host as usize) {
                Some(&host) => (
                    host,
                    Address {
                        host: other.hosts.name(info.host),
                        port: info.port,
                    },
                ),
                None => (NONE, Address::default()),
            };
            let (id, known) = self.connection(name, host, remote);
            for (target, source, ids) in [
                (&mut known.user, info.user, &users),
                (&mut known.driver, info.driver, &drivers),
            ] {
                if source != NONE {
                    *target = ids[source as usize];
                }
            }
            contexts.push(id);
        }

        // Where each row of `other` went; `None` for a command whose statements end `self`.
        let mut places = Vec::with_capacity(other.rows.len());
        self.rows.reserve(other.rows.len());
        for mut row in other.rows {
            row.namespace = namespaces[row.namespace as usize];
            row.plan = plans[row.plan as usize];
            row.shape = shapes[row.shape as usize];
            row.host = hosts[row.host as usize];
            row.ctx = contexts[row.ctx as usize];
            let repeated = self.repeats_statements(&row);
            places.push((!repeated).then_some(self.rows.len() as u32));
            if !repeated {
                self.rows.push(row);
            }
        }
        self.samples
            .append(other.samples.lines, &places, &self.rows, &self.shapes);

        let texts = remap(&mut self.texts, &other.texts);
        let moved = |ids: &[u32], id: u32| ids.get(id as usize).copied().unwrap_or(NONE);
        self.activities
            .extend(other.activities.into_iter().map(|activity| Activity {
                ctx: contexts[activity.ctx as usize],
                user: moved(&users, activity.user),
                name: moved(&texts, activity.name),
                target: moved(&texts, activity.target),
                detail: moved(&texts, activity.detail),
                ..activity
            }));

        for (hour, bucket) in other.connection_hours {
            let known = self.connection_hours.entry(hour).or_default();
            known.opened += bucket.opened;
            known.closed += bucket.closed;
            known.peak = known.peak.max(bucket.peak);
        }
        for mut event in other.events {
            event.contexts = event
                .contexts
                .into_iter()
                .map(|(id, count)| (contexts[id as usize], count))
                .collect();
            self.add_event(event);
        }
    }

    /// Adds a merged engine's event to the group it repeats, or as a new group.
    fn add_event(&mut self, event: EventGroup) {
        let Some(index) = self.find_event(event.id, &event.code, &event.message) else {
            if self.events.len() < MAX_EVENT_GROUPS {
                self.events.push(event);
            }
            return;
        };
        let group = &mut self.events[index];
        group.count += event.count;
        group.first_ms = group.first_ms.min(event.first_ms);
        group.last_ms = group.last_ms.max(event.last_ms);
        for (hour, count) in event.hours {
            *group.hours.entry(hour).or_default() += count;
        }
        for (detail, count) in event.details {
            group.add_detail(detail, count);
        }
        for (context, count) in event.contexts {
            *group.contexts.entry(context).or_default() += count;
        }
    }
}

/// Interns every name of `source`; the result maps its ids to the target's.
fn remap(target: &mut Interner, source: &Interner) -> Vec<u32> {
    source
        .names
        .iter()
        .map(|name| target.intern(name))
        .collect()
}
