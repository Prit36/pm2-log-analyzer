//! An engine as a browser shard worker hands it to the coordinator.

use wire_core::{Reader, Wire, wire};

use super::{
    Activity, ConnectionHour, Context, Driver, Engine, EventGroup, Host, Interner, Row, ShapeEntry,
};
use crate::fingerprint::{MongoOp, Shape};
use crate::parse::ActionKind;

wire! {
    Row {
        time_ms, duration_ms, planning_ms, read_ms, read_kb, cpu_ms, docs, keys, returned,
        response_bytes, namespace, plan, shape, host, ctx, flags, op,
    }
    Shape { text, indexes, regex }
    ShapeEntry { shape, key, text_key, complete }
    Context { user, host, port, driver }
    Driver { name, version, platform, os, app }
    Host { opened, logins, failed_logins }
    Activity { time_ms, ctx, user, kind, name, target, detail }
    ConnectionHour { opened, closed, peak }
    EventGroup {
        severity, id, component, message, code, count, first_ms, last_ms, hours, details,
        contexts, sample,
    }
}

impl Wire for MongoOp {
    fn write(&self, out: &mut Vec<u8>) {
        (*self as u8).write(out);
    }
    fn read(reader: &mut Reader) -> Option<Self> {
        u8::read(reader).map(Self::from_u8)
    }
}

impl Wire for ActionKind {
    fn write(&self, out: &mut Vec<u8>) {
        (*self as u8).write(out);
    }
    fn read(reader: &mut Reader) -> Option<Self> {
        u8::read(reader).map(Self::from_u8)
    }
}

impl Wire for Interner {
    fn write(&self, out: &mut Vec<u8>) {
        self.names.write(out);
    }
    fn read(reader: &mut Reader) -> Option<Self> {
        let names: Vec<String> = Wire::read(reader)?;
        let table = names
            .iter()
            .enumerate()
            .map(|(id, name)| (name.clone(), id as u32))
            .collect();
        Some(Self {
            names,
            table,
            last: 0,
        })
    }
}

/// Everything but what only parsing needs.
impl Wire for Engine {
    fn write(&self, out: &mut Vec<u8>) {
        self.total_lines.write(out);
        self.rows.write(out);
        self.namespaces.write(out);
        self.plans.write(out);
        self.hosts.write(out);
        self.users.write(out);
        self.contexts.write(out);
        self.texts.write(out);
        self.shapes.write(out);
        self.context_info.write(out);
        self.host_info.write(out);
        self.user_dbs.write(out);
        self.drivers.write(out);
        self.activities.write(out);
        self.connection_hours.write(out);
        self.events.write(out);
        self.samples.lines.write(out);
    }
    fn read(reader: &mut Reader) -> Option<Self> {
        let mut engine = Self {
            total_lines: Wire::read(reader)?,
            rows: Wire::read(reader)?,
            namespaces: Wire::read(reader)?,
            plans: Wire::read(reader)?,
            hosts: Wire::read(reader)?,
            users: Wire::read(reader)?,
            contexts: Wire::read(reader)?,
            texts: Wire::read(reader)?,
            shapes: Wire::read(reader)?,
            context_info: Wire::read(reader)?,
            host_info: Wire::read(reader)?,
            user_dbs: Wire::read(reader)?,
            drivers: Wire::read(reader)?,
            activities: Wire::read(reader)?,
            connection_hours: Wire::read(reader)?,
            events: Wire::read(reader)?,
            ..Self::default()
        };
        for (id, entry) in engine.shapes.iter().enumerate() {
            engine.shape_ids.insert(entry.key, id as u32);
        }
        engine.samples.lines = Wire::read(reader)?;
        Some(engine)
    }
}

impl Engine {
    /// The engine in the format of `wire_core`.
    pub fn encode(&mut self) -> Vec<u8> {
        self.samples.prune(&self.rows, &self.shapes);
        let lines: usize = self.samples.lines.values().map(|line| line.len() + 8).sum();
        // Wasm memory never shrinks, so the buffer should not have to grow.
        let mut out = Vec::with_capacity(256 * 1024 + self.rows.len() * size_of::<Row>() + lines);
        self.write(&mut out);
        out
    }
}
