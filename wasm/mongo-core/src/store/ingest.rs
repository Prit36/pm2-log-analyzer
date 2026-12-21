//! Shard ingest: byte windows, carry handling, and line acceptance.

use super::{
    Activity, Driver, Engine, EventGroup, INGEST_CAP, MAX_EVENT_GROUPS, NONE, Row, ShapeEntry,
};

use memchr::memchr;
use rapidhash::v3::rapidhash_v3;

use crate::fingerprint::{MongoOp, describe, detect_op};
use crate::json::{members, text};
use crate::parse::{
    Action, ActionKind, ClientMetadata, Event, Head, Login, ParsedLine, SlowQuery, parse_event,
    parse_line,
};

const HOUR_MS: i64 = 3_600_000;

impl Engine {
    pub fn ingest_ptr(&mut self, len: u32) -> u32 {
        let n = (len as usize).min(INGEST_CAP);
        if self.ingest.len() < n {
            self.ingest.resize(n, 0);
        }
        self.ingest.as_mut_ptr() as u32
    }

    pub fn feed(&mut self, len: u32, abs_off: u64) -> u32 {
        let len = (len as usize).min(self.ingest.len());
        if self.carry.is_empty() {
            self.feed_direct(len)
        } else {
            self.feed_with_carry(len, abs_off)
        }
    }

    fn feed_direct(&mut self, len: usize) -> u32 {
        let before = self.rows.len();
        let ingest = std::mem::take(&mut self.ingest);
        let view = &ingest[..len];
        let cursor = self.consume_lines(view, 0);
        if cursor < view.len() {
            self.carry.extend_from_slice(&view[cursor..]);
        }
        self.ingest = ingest;
        (self.rows.len() - before) as u32
    }

    fn feed_with_carry(&mut self, len: usize, _abs_off: u64) -> u32 {
        let before = self.rows.len();
        let ingest = std::mem::take(&mut self.ingest);
        let view = &ingest[..len];
        self.consume_lines_with_carry(view);
        self.ingest = ingest;
        (self.rows.len() - before) as u32
    }

    pub fn feed_slice(&mut self, slice: &[u8]) -> u32 {
        let before = self.rows.len();
        if self.carry.is_empty() {
            let cursor = self.consume_lines(slice, 0);
            if cursor < slice.len() {
                self.carry.extend_from_slice(&slice[cursor..]);
            }
        } else {
            self.consume_lines_with_carry(slice);
        }
        (self.rows.len() - before) as u32
    }

    /// Parse complete lines from `from` on; returns the index of the trailing
    /// partial line, or `view.len()` when the view ends on a newline.
    fn consume_lines(&mut self, view: &[u8], from: usize) -> usize {
        let mut cursor = from;
        while let Some(pos) = memchr(b'\n', &view[cursor..]) {
            let line_end = cursor + pos;
            self.accept_line(view, cursor, line_end);
            cursor = line_end + 1;
        }
        self.end_window(view);
        cursor
    }

    fn end_window(&mut self, window: &[u8]) {
        self.samples
            .end_window(window, &self.rows, &self.shapes, &self.namespaces);
    }

    /// Finish the carry's partial line, then parse the rest of the view.
    fn consume_lines_with_carry(&mut self, view: &[u8]) {
        let Some(pos) = memchr(b'\n', view) else {
            self.carry.extend_from_slice(view);
            return;
        };
        self.carry.extend_from_slice(&view[..pos]);
        self.accept_carry();
        let cursor = self.consume_lines(view, pos + 1);
        if cursor < view.len() {
            self.carry.extend_from_slice(&view[cursor..]);
        }
    }

    fn accept_carry(&mut self) {
        let carry = std::mem::take(&mut self.carry);
        self.accept_line(&carry, 0, carry.len());
        self.end_window(&carry);
    }

    pub fn end_shard(&mut self) {
        if !self.carry.is_empty() {
            self.accept_carry();
        }
    }

    /// High-performance multi-core shard ingestion: parses the lines that start in
    /// [shard_start..shard_end], with lookahead into [shard_end..shard_end + MONGO_LINE_EXTEND].
    /// Past the start of the file, `slice` begins one byte before `shard_start`, which tells
    /// whether a line starts exactly there, so each line is parsed by exactly one shard.
    pub fn parse_shard(
        &mut self,
        slice: &[u8],
        shard_start: usize,
        shard_end: usize,
        file_size: usize,
    ) -> usize {
        let before = self.rows.len();
        let slice_start = shard_start.saturating_sub(1);
        let mut cursor = 0usize;

        // If not the first shard, skip the partial line at the start (parsed by previous shard)
        if shard_start > 0 {
            let Some(position) = memchr(b'\n', slice) else {
                return 0;
            };
            cursor = position + 1;
        }

        while cursor < slice.len() {
            let abs_line_start = slice_start + cursor;
            if abs_line_start >= shard_end {
                // Line starts at or beyond this shard's boundary; next shard owns it
                break;
            }
            let line_end = match memchr(b'\n', &slice[cursor..]) {
                Some(position) => cursor + position,
                None => {
                    if slice_start + slice.len() >= file_size {
                        slice.len()
                    } else {
                        break;
                    }
                }
            };
            self.accept_line(slice, cursor, line_end);
            cursor = line_end + 1;
        }
        self.end_window(slice);

        self.rows.len() - before
    }

    fn accept_line(&mut self, window: &[u8], start: usize, end: usize) {
        self.total_lines += 1;
        let line = window[start..end].trim_ascii_start();
        let start = end - line.len();
        let line = line.trim_ascii_end();
        if line.is_empty() {
            return;
        }
        let head = Head::read(line);
        match parse_line(&head, line) {
            ParsedLine::SlowQuery(query) => {
                self.accept_slow_query(query, line, start);
                return;
            }
            ParsedLine::Connection {
                epoch_ms,
                remote,
                opened,
                open_now,
            } => self.accept_connection(epoch_ms, remote, opened, open_now),
            ParsedLine::Login(login) => self.accept_login(login),
            ParsedLine::ClientMetadata(metadata) => self.accept_client_metadata(metadata),
            ParsedLine::Action(action) => self.accept_action(action),
            ParsedLine::Other => {}
        }
        if let Some(event) = parse_event(&head, line) {
            self.accept_event(event, line);
        }
    }

    /// `line` starts at `start` in the window being parsed.
    fn accept_slow_query(&mut self, query: SlowQuery, line: &[u8], start: usize) {
        let metrics = &query.metrics;
        let (op, shape) = self.resolve_shape(&query, line);
        let host = self.host(metrics.remote.host).0;
        let user = (!query.user.is_empty()).then(|| self.user(query.user).0);
        let (ctx, context) = self.connection(query.ctx, host, metrics.remote);
        if let Some(user) = user {
            context.user = user;
        }
        let row = Row {
            time_ms: query.epoch_ms,
            duration_ms: metrics.duration_ms.unwrap_or(0),
            planning_ms: metrics.planning_ms,
            read_ms: metrics.read_ms,
            read_kb: metrics.read_kb,
            cpu_ms: metrics.cpu_ms,
            docs: metrics.docs_examined,
            keys: metrics.keys_examined,
            returned: metrics.returned,
            response_bytes: metrics.response_bytes,
            namespace: self.namespace_of(query.namespace, query.command),
            plan: self.plans.intern(metrics.plan),
            shape,
            host,
            ctx,
            flags: metrics.flags,
            op,
        };
        if self.repeats_statements(&row) {
            return;
        }
        self.rows.push(row);
        self.samples
            .offer(&self.rows, &self.shapes, start, line.len());
    }

    /// Whole write commands are logged under `db.$cmd`; their collection is in the command.
    fn namespace_of(&mut self, namespace: &str, command: &[u8]) -> u32 {
        let collection = namespace.strip_suffix(".$cmd").and_then(|db| {
            let (_, value) = members(command).next()?;
            (value.first() == Some(&b'"')).then(|| format!("{db}.{}", text(value)))
        });
        self.namespaces
            .intern(collection.as_deref().unwrap_or(namespace))
    }

    /// The operation and shape of a query. The server's shape hash stands for the whole
    /// command without its values, so the command is only read once per hash.
    fn resolve_shape(&mut self, query: &SlowQuery, line: &[u8]) -> (MongoOp, u32) {
        let metrics = &query.metrics;
        let op = detect_op(query.command);
        if metrics.shape_hash.is_empty() {
            let shape = describe(op, query.command, line);
            let text_key = rapidhash_v3(shape.text.as_bytes());
            let id = self.add_shape(ShapeEntry {
                shape,
                key: text_key ^ op as u64,
                text_key,
                complete: true,
            });
            return (op, id);
        }
        let key = rapidhash_v3(metrics.shape_hash);
        if let Some((last_key, id)) = self.last_shape
            && last_key == key
        {
            return (op, id);
        }
        let known = self.shape_ids.get(&key).copied();
        let id = match known {
            Some(id) if self.shapes[id as usize].complete || metrics.truncated => id,
            _ => {
                let shape = describe(op, query.command, line);
                self.add_shape(ShapeEntry {
                    text_key: rapidhash_v3(shape.text.as_bytes()),
                    shape,
                    key,
                    complete: !metrics.truncated,
                })
            }
        };
        if self.shapes[id as usize].complete {
            self.last_shape = Some((key, id));
        }
        (op, id)
    }

    fn accept_connection(&mut self, epoch_ms: i64, remote: &str, opened: bool, now: Option<u32>) {
        let hour = self
            .connection_hours
            .entry(epoch_ms.div_euclid(HOUR_MS))
            .or_default();
        if opened {
            hour.opened += 1;
        } else {
            hour.closed += 1;
        }
        hour.peak = hour.peak.max(now.unwrap_or(0));
        if opened {
            self.host(remote).1.opened += 1;
        }
    }

    fn accept_login(&mut self, login: Login) {
        let (host, host_info) = self.host(login.remote.host);
        if login.succeeded {
            host_info.logins += 1;
        } else {
            host_info.failed_logins += 1;
        }
        if login.user.is_empty() {
            return;
        }
        let (user, db) = self.user(login.user);
        if db.is_empty() {
            *db = login.db.to_string();
        }
        let (ctx, context) = self.connection(login.ctx, host, login.remote);
        if login.succeeded {
            context.user = user;
        }
        self.activities.push(Activity {
            time_ms: login.epoch_ms,
            ctx,
            user,
            kind: if login.succeeded {
                ActionKind::Login
            } else {
                ActionKind::FailedLogin
            },
            name: match login.error {
                "" => NONE,
                error => self.texts.intern(error),
            },
            target: NONE,
            detail: NONE,
        });
    }

    fn accept_action(&mut self, action: Action) {
        let ctx = self.context(action.ctx).0;
        self.activities.push(Activity {
            time_ms: action.epoch_ms,
            ctx,
            user: NONE,
            kind: action.kind,
            name: self.texts.intern(action.name),
            target: self.texts.intern(&action.target),
            detail: self.texts.intern(&action.detail),
        });
    }

    fn accept_client_metadata(&mut self, metadata: ClientMetadata) {
        let host = self.host(metadata.remote.host).0;
        let driver = self.driver_id(Driver {
            name: metadata.driver,
            version: metadata.version,
            platform: metadata.platform,
            os: metadata.os,
            app: metadata.app,
        });
        let context = self.connection(metadata.ctx, host, metadata.remote).1;
        context.driver = driver;
    }

    fn accept_event(&mut self, event: Event, line: &[u8]) {
        let connection = event
            .ctx
            .starts_with("conn")
            .then(|| self.context(event.ctx).0);
        let index = match self.find_event(event.id, event.code, event.message) {
            Some(index) => index,
            None if self.events.len() < MAX_EVENT_GROUPS => {
                self.events.push(EventGroup {
                    severity: event.severity,
                    id: event.id,
                    component: event.component.to_string(),
                    message: event.message.to_string(),
                    code: event.code.to_string(),
                    first_ms: event.epoch_ms,
                    last_ms: event.epoch_ms,
                    sample: line.to_vec(),
                    ..EventGroup::default()
                });
                self.events.len() - 1
            }
            None => return,
        };
        let group = &mut self.events[index];
        group.count += 1;
        group.first_ms = group.first_ms.min(event.epoch_ms);
        group.last_ms = group.last_ms.max(event.epoch_ms);
        let hour = event.epoch_ms.div_euclid(HOUR_MS);
        *group.hours.entry(hour).or_default() += 1;
        if !event.detail.is_empty() {
            group.add_detail(event.detail, 1);
        }
        if let Some(id) = connection {
            *group.contexts.entry(id).or_default() += 1;
        }
    }
}
