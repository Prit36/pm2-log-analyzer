//! Shard wire format: how a browser shard worker hands its engine to the coordinator.

use super::{
    Activity, ConnectionHour, Context, Driver, Engine, EventGroup, Host, Interner, Row, ShapeEntry,
};
use crate::fingerprint::{MongoOp, Shape};
use crate::parse::ActionKind;
use simd_core::HashMap;
use std::hash::Hash;

const MAGIC: &[u8; 6] = b"MGSH\x05\0";
const TRUNCATED: &str = "truncated MongoDB shard";

/// A value that writes itself to the wire and reads itself back, in field order.
trait Wire: Sized {
    fn write(&self, out: &mut Vec<u8>);
    fn read(reader: &mut Reader) -> Option<Self>;
}

struct Reader<'a> {
    data: &'a [u8],
}

impl<'a> Reader<'a> {
    fn take(&mut self, length: usize) -> Option<&'a [u8]> {
        let (taken, rest) = self.data.split_at_checked(length)?;
        self.data = rest;
        Some(taken)
    }
}

macro_rules! wire_numbers {
    ($($type:ty),*) => {
        $(impl Wire for $type {
            #[inline]
            fn write(&self, out: &mut Vec<u8>) {
                out.extend_from_slice(&self.to_le_bytes());
            }
            #[inline]
            fn read(reader: &mut Reader) -> Option<Self> {
                let bytes = reader.take(size_of::<Self>())?;
                Some(Self::from_le_bytes(bytes.try_into().ok()?))
            }
        })*
    };
}

wire_numbers!(u8, u16, u32, u64, i64);

macro_rules! wire_struct {
    ($($type:ident { $($field:ident),* $(,)? })*) => {
        $(impl Wire for $type {
            fn write(&self, out: &mut Vec<u8>) {
                $(self.$field.write(out);)*
            }
            fn read(reader: &mut Reader) -> Option<Self> {
                $(let $field = Wire::read(reader)?;)*
                Some(Self { $($field),* })
            }
        })*
    };
}

wire_struct! {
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
}

impl Wire for bool {
    fn write(&self, out: &mut Vec<u8>) {
        out.push(u8::from(*self));
    }
    fn read(reader: &mut Reader) -> Option<Self> {
        u8::read(reader).map(|value| value != 0)
    }
}

impl Wire for MongoOp {
    fn write(&self, out: &mut Vec<u8>) {
        out.push(*self as u8);
    }
    fn read(reader: &mut Reader) -> Option<Self> {
        u8::read(reader).map(MongoOp::from_u8)
    }
}

impl Wire for ActionKind {
    fn write(&self, out: &mut Vec<u8>) {
        out.push(*self as u8);
    }
    fn read(reader: &mut Reader) -> Option<Self> {
        u8::read(reader).map(ActionKind::from_u8)
    }
}

impl Wire for String {
    fn write(&self, out: &mut Vec<u8>) {
        write_bytes(out, self.as_bytes());
    }
    fn read(reader: &mut Reader) -> Option<Self> {
        let length = u32::read(reader)? as usize;
        String::from_utf8(reader.take(length)?.to_vec()).ok()
    }
}

fn write_bytes(out: &mut Vec<u8>, bytes: &[u8]) {
    (bytes.len() as u32).write(out);
    out.extend_from_slice(bytes);
}

fn read_bytes<'a>(reader: &mut Reader<'a>) -> Option<&'a [u8]> {
    let length = u32::read(reader)? as usize;
    reader.take(length)
}

impl<A: Wire, B: Wire> Wire for (A, B) {
    fn write(&self, out: &mut Vec<u8>) {
        self.0.write(out);
        self.1.write(out);
    }
    fn read(reader: &mut Reader) -> Option<Self> {
        Some((A::read(reader)?, B::read(reader)?))
    }
}

impl<T: Wire> Wire for Vec<T> {
    fn write(&self, out: &mut Vec<u8>) {
        (self.len() as u32).write(out);
        for value in self {
            value.write(out);
        }
    }
    fn read(reader: &mut Reader) -> Option<Self> {
        let count = u32::read(reader)? as usize;
        let mut values = Vec::with_capacity(count.min(reader.data.len()));
        for _ in 0..count {
            values.push(T::read(reader)?);
        }
        Some(values)
    }
}

fn write_map<K: Wire, V: Wire>(out: &mut Vec<u8>, map: &HashMap<K, V>) {
    (map.len() as u32).write(out);
    for (key, value) in map {
        key.write(out);
        value.write(out);
    }
}

fn read_map<K: Wire + Eq + Hash, V: Wire>(reader: &mut Reader) -> Option<HashMap<K, V>> {
    Some(Vec::<(K, V)>::read(reader)?.into_iter().collect())
}

impl Wire for EventGroup {
    fn write(&self, out: &mut Vec<u8>) {
        self.severity.write(out);
        self.id.write(out);
        self.component.write(out);
        self.message.write(out);
        self.code.write(out);
        self.count.write(out);
        self.first_ms.write(out);
        self.last_ms.write(out);
        write_map(out, &self.hours);
        write_map(out, &self.details);
        write_map(out, &self.contexts);
        write_bytes(out, &self.sample);
    }
    fn read(reader: &mut Reader) -> Option<Self> {
        Some(Self {
            severity: Wire::read(reader)?,
            id: Wire::read(reader)?,
            component: Wire::read(reader)?,
            message: Wire::read(reader)?,
            code: Wire::read(reader)?,
            count: Wire::read(reader)?,
            first_ms: Wire::read(reader)?,
            last_ms: Wire::read(reader)?,
            hours: read_map(reader)?,
            details: read_map(reader)?,
            contexts: read_map(reader)?,
            sample: read_bytes(reader)?.to_vec(),
        })
    }
}

impl Wire for Interner {
    fn write(&self, out: &mut Vec<u8>) {
        self.names.write(out);
    }
    fn read(reader: &mut Reader) -> Option<Self> {
        let names = Vec::<String>::read(reader)?;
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

impl Engine {
    pub fn encode_shard(&mut self) -> Vec<u8> {
        self.samples.prune(&self.rows, &self.shapes);
        let lines: usize = self.samples.lines.values().map(|line| line.len() + 8).sum();
        let mut out = Vec::with_capacity(256 * 1024 + self.rows.len() * size_of::<Row>() + lines);
        out.extend_from_slice(MAGIC);
        (self.total_lines as u64).write(&mut out);
        self.rows.write(&mut out);
        self.namespaces.write(&mut out);
        self.plans.write(&mut out);
        self.hosts.write(&mut out);
        self.users.write(&mut out);
        self.contexts.write(&mut out);
        self.texts.write(&mut out);
        self.shapes.write(&mut out);
        self.context_info.write(&mut out);
        self.host_info.write(&mut out);
        self.user_dbs.write(&mut out);
        self.drivers.write(&mut out);
        self.activities.write(&mut out);
        write_map(&mut out, &self.connection_hours);
        self.events.write(&mut out);
        (self.samples.lines.len() as u32).write(&mut out);
        for (index, line) in &self.samples.lines {
            index.write(&mut out);
            write_bytes(&mut out, line);
        }
        out
    }

    pub fn decode_shard(data: &[u8]) -> Result<Engine, &'static str> {
        let body = data
            .strip_prefix(MAGIC)
            .ok_or("unknown MongoDB shard format")?;
        Self::decode_body(&mut Reader { data: body }).ok_or(TRUNCATED)
    }

    fn decode_body(reader: &mut Reader) -> Option<Engine> {
        let mut engine = Engine {
            total_lines: u64::read(reader)? as usize,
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
            connection_hours: read_map(reader)?,
            events: Wire::read(reader)?,
            ..Engine::default()
        };
        for (id, entry) in engine.shapes.iter().enumerate() {
            engine.shape_ids.insert(entry.key, id as u32);
        }
        for _ in 0..u32::read(reader)? {
            let index = u32::read(reader)?;
            engine
                .samples
                .lines
                .insert(index, read_bytes(reader)?.into());
        }
        Some(engine)
    }
}
