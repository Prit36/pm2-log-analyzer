//! In-memory store for MongoDB log data: one row per slow query plus interned names.

use crate::fingerprint::{MongoOp, Shape};
use crate::parse::{ActionKind, Address, flag};
use hashbrown::HashMap;

mod ingest;
mod merge;
mod samples;
mod wire;

pub use samples::Records;

const INGEST_CAP: usize = 128 * 1024 * 1024; // 128MB streaming ingest window
pub const MONGO_LINE_EXTEND: usize = 256 * 1024; // 256KB lookahead to complete trailing line crossing shard boundary

/// An id that points at nothing.
pub const NONE: u32 = u32::MAX;

/// One slow query. Names are ids into the engine's interners.
#[derive(Clone, Copy, Default)]
pub struct Row {
    /// Milliseconds since the epoch in the server's own time.
    pub time_ms: i64,
    pub duration_ms: u32,
    pub planning_ms: u32,
    pub read_ms: u32,
    pub read_kb: u32,
    pub cpu_ms: u32,
    pub docs: u32,
    pub keys: u32,
    pub returned: u32,
    pub response_bytes: u32,
    pub namespace: u32,
    pub plan: u32,
    pub shape: u32,
    pub host: u32,
    pub ctx: u32,
    /// `parse::flag` bits.
    pub flags: u16,
    pub op: MongoOp,
}

/// Distinct strings, numbered in the order they first appear.
#[derive(Default)]
pub struct Interner {
    pub names: Vec<String>,
    table: HashMap<String, u32>,
    last: u32,
}

impl Interner {
    /// The id of `name`. Log lines repeat names in runs, so the last one is checked first.
    #[inline]
    pub fn intern(&mut self, name: &str) -> u32 {
        if self
            .names
            .get(self.last as usize)
            .is_some_and(|known| known == name)
        {
            return self.last;
        }
        self.last = match self.table.get(name) {
            Some(&id) => id,
            None => {
                let id = self.names.len() as u32;
                self.names.push(name.to_string());
                self.table.insert(name.to_string(), id);
                id
            }
        };
        self.last
    }

    /// A new id for a known name, which the name stands for from now on.
    fn renew(&mut self, name: &str) -> u32 {
        self.last = self.names.len() as u32;
        self.names.push(name.to_string());
        self.table.insert(name.to_string(), self.last);
        self.last
    }

    pub fn find(&self, name: &str) -> Option<u32> {
        self.table.get(name).copied()
    }

    /// The name of `id`, or an empty string for [`NONE`].
    pub fn name(&self, id: u32) -> &str {
        self.names.get(id as usize).map_or("", String::as_str)
    }
}

/// A shape together with how it was found.
#[derive(Clone)]
pub struct ShapeEntry {
    pub shape: Shape,
    /// Hash of the server's shape hash, or of the shape's own text when the log has none.
    pub key: u64,
    /// Hash of the shape's text: the server tells shapes apart that read the same.
    pub text_key: u64,
    /// False while it was only read from commands the server cut short.
    pub complete: bool,
}

/// What is known about a connection, filled in as its lines appear.
#[derive(Clone, Copy)]
pub struct Context {
    pub user: u32,
    pub host: u32,
    /// The client's port, or 0 while it is unknown.
    pub port: u16,
    pub driver: u32,
}

impl Default for Context {
    fn default() -> Self {
        Self {
            user: NONE,
            host: NONE,
            port: 0,
            driver: NONE,
        }
    }
}

#[derive(Clone, PartialEq, Eq, Default)]
pub struct Driver {
    pub name: String,
    pub version: String,
    pub platform: String,
    pub os: String,
    pub app: String,
}

#[derive(Clone, Default)]
pub struct Host {
    pub opened: u32,
    pub logins: u32,
    pub failed_logins: u32,
}

/// Something a client did, apart from its slow queries. Names are ids into `texts`.
#[derive(Clone, Copy)]
pub struct Activity {
    pub time_ms: i64,
    pub ctx: u32,
    /// The user a login names, or [`NONE`] for the one its connection logged in as.
    pub user: u32,
    pub kind: ActionKind,
    /// The command, or what went wrong with a login or a change.
    pub name: u32,
    pub target: u32,
    pub detail: u32,
}

/// Connections of one hour.
#[derive(Clone, Copy, Default)]
pub struct ConnectionHour {
    pub opened: u32,
    pub closed: u32,
    /// Most connections open at once, as reported by the server.
    pub peak: u32,
}

/// Repeats of one problem.
#[derive(Clone, Default)]
pub struct EventGroup {
    pub severity: u8,
    pub id: u32,
    pub component: String,
    pub message: String,
    /// The error's code name, or empty.
    pub code: String,
    pub count: u32,
    pub first_ms: i64,
    pub last_ms: i64,
    /// Occurrences per hour since the epoch.
    pub hours: HashMap<i64, u32>,
    /// Distinct details with their counts, capped at [`MAX_EVENT_DETAILS`].
    pub details: HashMap<String, u32>,
    /// Occurrences per client connection, by context id.
    pub contexts: HashMap<u32, u32>,
    /// The first line, as written to the log.
    pub sample: Vec<u8>,
}

impl EventGroup {
    fn add_detail(&mut self, detail: String, count: u32) {
        if let Some(known) = self.details.get_mut(&detail) {
            *known += count;
        } else if self.details.len() < MAX_EVENT_DETAILS {
            self.details.insert(detail, count);
        }
    }
}

const MAX_EVENT_GROUPS: usize = 300;
pub const MAX_EVENT_DETAILS: usize = 2000;

/// Everything parsed from one or more MongoDB logs.
#[derive(Default)]
pub struct Engine {
    ingest: Vec<u8>,
    carry: Vec<u8>,

    pub rows: Vec<Row>,
    pub namespaces: Interner,
    pub plans: Interner,
    pub hosts: Interner,
    pub users: Interner,
    pub contexts: Interner,
    /// Commands, targets and errors of `activities`.
    pub texts: Interner,
    pub shapes: Vec<ShapeEntry>,
    shape_ids: HashMap<u64, u32>,
    last_shape: Option<(u64, u32)>,

    /// Parallel to `contexts`, `hosts` and `users`.
    pub context_info: Vec<Context>,
    pub host_info: Vec<Host>,
    /// The database each user logs in to.
    pub user_dbs: Vec<String>,
    pub drivers: Vec<Driver>,
    /// In log order within each file.
    pub activities: Vec<Activity>,

    /// Keyed by hour since the epoch.
    pub connection_hours: HashMap<i64, ConnectionHour>,
    pub events: Vec<EventGroup>,
    pub samples: samples::Samples,

    pub total_lines: usize,
}

impl Engine {
    /// A fresh engine with the rows pre-sized.
    pub fn new() -> Self {
        let mut engine = Self::default();
        engine.rows.reserve(16_384);
        engine
    }

    /// Drop every parse result, keeping the engine ready for the next shard.
    pub fn clear(&mut self) {
        *self = Self::new();
    }

    pub fn slow_query_count(&self) -> u32 {
        self.rows.len() as u32
    }

    /// The user a row ran as, through its connection.
    pub fn user_of(&self, row: &Row) -> u32 {
        self.context_info
            .get(row.ctx as usize)
            .map_or(NONE, |info| info.user)
    }

    pub fn actor_of(&self, activity: &Activity) -> u32 {
        match activity.user {
            NONE => self.context_info[activity.ctx as usize].user,
            user => user,
        }
    }

    fn find_event(&self, id: u32, code: &str, message: &str) -> Option<usize> {
        self.events
            .iter()
            .position(|group| group.id == id && group.code == code && group.message == message)
    }

    /// Whether `row` is a whole command whose time the statements logged before it already
    /// cover. A command keeps its row when most of its time went to statements too fast to
    /// be logged.
    fn repeats_statements(&self, row: &Row) -> bool {
        if row.flags & flag::WHOLE_COMMAND == 0 {
            return false;
        }
        // One connection runs one command at a time, so its statements are the ones logged on
        // the connection while the command ran. The extra millisecond is for rounding.
        let started = row.time_ms - i64::from(row.duration_ms) - 1;
        let mut statements = 0;
        self.rows
            .iter()
            .rev()
            .take_while(|known| (started..=row.time_ms).contains(&known.time_ms))
            .filter(|known| known.ctx == row.ctx && known.flags & flag::STATEMENT != 0)
            // The last statement is nearly always the row before, which ends the search.
            .any(|known| {
                statements += u64::from(known.duration_ms);
                statements * 2 >= u64::from(row.duration_ms)
            })
    }

    fn context(&mut self, name: &str) -> (u32, &mut Context) {
        entry(&mut self.contexts, &mut self.context_info, name)
    }

    /// The connection `name` from `remote`, whose host is `host`. Servers number their
    /// connections from 1 after a restart, so a name seen from another address is another
    /// connection.
    fn connection(&mut self, name: &str, host: u32, remote: Address) -> (u32, &mut Context) {
        let (mut id, known) = self.context(name);
        let seen = known.port != 0 && remote.port != 0;
        if seen && (known.host, known.port) != (host, remote.port) {
            id = self.contexts.renew(name);
            self.context_info.push(Context::default());
        }
        let context = &mut self.context_info[id as usize];
        if !remote.host.is_empty() {
            context.host = host;
            context.port = remote.port;
        }
        (id, context)
    }

    fn host(&mut self, name: &str) -> (u32, &mut Host) {
        entry(&mut self.hosts, &mut self.host_info, name)
    }

    fn user(&mut self, name: &str) -> (u32, &mut String) {
        entry(&mut self.users, &mut self.user_dbs, name)
    }

    fn driver_id(&mut self, driver: Driver) -> u32 {
        if let Some(id) = self.drivers.iter().position(|known| *known == driver) {
            return id as u32;
        }
        self.drivers.push(driver);
        (self.drivers.len() - 1) as u32
    }

    /// Adds a shape under its key. A complete reading replaces one from a cut-short command.
    fn add_shape(&mut self, entry: ShapeEntry) -> u32 {
        if let Some(&id) = self.shape_ids.get(&entry.key) {
            let known = &mut self.shapes[id as usize];
            if entry.complete && !known.complete {
                *known = entry;
            }
            return id;
        }
        let id = self.shapes.len() as u32;
        self.shape_ids.insert(entry.key, id);
        self.shapes.push(entry);
        id
    }
}

/// The id of `name` and its record, which is added when the name is new.
fn entry<'a, T: Default + Clone>(
    names: &mut Interner,
    records: &'a mut Vec<T>,
    name: &str,
) -> (u32, &'a mut T) {
    let id = names.intern(name);
    if records.len() < names.names.len() {
        records.resize(names.names.len(), T::default());
    }
    (id, &mut records[id as usize])
}
