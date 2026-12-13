//! Merging decoded shards into the coordinator engine.

use super::{Engine, EventGroup, Interner, MAX_EVENT_DETAILS, MAX_EVENT_GROUPS, NONE, entry};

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
        for (name, info) in other.users.names.iter().zip(&other.user_info) {
            let (id, known) = entry(&mut self.users, &mut self.user_info, name);
            known.logins += info.logins;
            known.failed_logins += info.failed_logins;
            if known.db.is_empty() {
                known.db.clone_from(&info.db);
            }
            users.push(id);
        }
        let mut contexts = Vec::with_capacity(other.contexts.names.len());
        for (name, info) in other.contexts.names.iter().zip(&other.context_info) {
            let (id, known) = entry(&mut self.contexts, &mut self.context_info, name);
            for (target, source, ids) in [
                (&mut known.user, info.user, &users),
                (&mut known.host, info.host, &hosts),
                (&mut known.driver, info.driver, &drivers),
            ] {
                if source != NONE {
                    *target = ids[source as usize];
                }
            }
            contexts.push(id);
        }

        let offset = self.rows.len() as u32;
        self.rows.extend(other.rows.into_iter().map(|mut row| {
            row.namespace = namespaces[row.namespace as usize];
            row.plan = plans[row.plan as usize];
            row.shape = shapes[row.shape as usize];
            row.host = hosts[row.host as usize];
            row.ctx = contexts[row.ctx as usize];
            row
        }));
        self.samples
            .append(other.samples.lines, offset, &self.rows, &self.shapes);

        for (hour, bucket) in other.connection_hours {
            let known = self.connection_hours.entry(hour).or_default();
            known.opened += bucket.opened;
            known.closed += bucket.closed;
            known.peak = known.peak.max(bucket.peak);
        }
        for event in other.events {
            self.add_event(event);
        }
    }

    /// Adds an event to the group it repeats, or as a new group.
    pub(super) fn add_event(&mut self, event: EventGroup) {
        let known = self.events.iter_mut().find(|group| {
            group.id == event.id && group.code == event.code && group.message == event.message
        });
        let Some(group) = known else {
            if self.events.len() < MAX_EVENT_GROUPS {
                self.events.push(event);
            }
            return;
        };
        group.count += event.count;
        group.first_ms = group.first_ms.min(event.first_ms);
        group.last_ms = group.last_ms.max(event.last_ms);
        for (hour, count) in event.hours {
            *group.hours.entry(hour).or_default() += count;
        }
        for (detail, count) in event.details {
            if let Some(known) = group.details.iter_mut().find(|known| known.0 == detail) {
                known.1 += count;
            } else if group.details.len() < MAX_EVENT_DETAILS {
                group.details.push((detail, count));
            }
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
