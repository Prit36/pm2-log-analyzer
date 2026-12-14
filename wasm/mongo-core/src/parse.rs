//! Zero-copy scanner for MongoDB 4.4+ JSON log lines.

use crate::json::{member, members, number, scan_balanced, text};
use memchr::memmem::{self, Finder};
use simd_core::find_any;
use std::borrow::Cow;
use std::cell::Cell;
use std::sync::LazyLock;

/// Row flags of a slow query.
pub mod flag {
    pub const COLLSCAN: u16 = 1;
    /// Sorted in memory instead of reading an index in order.
    pub const SORT: u16 = 1 << 1;
    /// A stage spilled to disk.
    pub const DISK: u16 = 1 << 2;
    pub const REPLANNED: u16 = 1 << 3;
    pub const FAILED: u16 = 1 << 4;
    /// One update or delete statement of a write command.
    pub const STATEMENT: u16 = 1 << 5;
    /// A whole command logged under `db.$cmd`, which repeats its slow statements.
    pub const WHOLE_COMMAND: u16 = 1 << 6;
}

/// The numbers of a slow query line.
#[derive(Default)]
pub struct Metrics<'a> {
    pub duration_ms: Option<u32>,
    pub planning_ms: u32,
    pub read_ms: u32,
    pub read_kb: u32,
    pub cpu_ms: u32,
    pub docs_examined: u32,
    pub keys_examined: u32,
    pub returned: u32,
    pub response_bytes: u32,
    pub flags: u16,
    pub plan: &'a str,
    pub remote: Address<'a>,
    pub shape_hash: &'a [u8],
    /// The server cut the command short to fit its log line limit.
    pub truncated: bool,
}

pub struct SlowQuery<'a> {
    pub epoch_ms: i64,
    pub ctx: &'a str,
    pub user: &'a str,
    pub namespace: &'a str,
    /// From its opening brace on; it runs on past its end.
    pub command: &'a [u8],
    pub metrics: Metrics<'a>,
}

/// A `client metadata` line.
pub struct ClientMetadata<'a> {
    pub ctx: &'a str,
    pub remote: Address<'a>,
    pub app: String,
    pub driver: String,
    pub version: String,
    pub platform: String,
    pub os: String,
}

/// A login attempt.
pub struct Login<'a> {
    pub epoch_ms: i64,
    pub ctx: &'a str,
    pub user: &'a str,
    pub db: &'a str,
    pub remote: Address<'a>,
    pub succeeded: bool,
    /// Why it failed, such as `AuthenticationFailed`.
    pub error: &'a str,
}

/// What a client did, apart from its slow queries.
#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum ActionKind {
    Login,
    FailedLogin,
    /// A command the user has no right to run.
    Denied,
    /// A change to collections or indexes.
    Change,
    /// The connection's last change did not go through.
    ChangeFailed,
}

impl ActionKind {
    pub fn from_u8(value: u8) -> Self {
        match value {
            0 => Self::Login,
            1 => Self::FailedLogin,
            2 => Self::Denied,
            3 => Self::Change,
            _ => Self::ChangeFailed,
        }
    }
}

/// A denied command, a change, or the failure of one.
pub struct Action<'a> {
    pub epoch_ms: i64,
    pub ctx: &'a str,
    pub kind: ActionKind,
    /// The command, or what went wrong with it.
    pub name: &'a str,
    /// A namespace, or a database where the command names no collection.
    pub target: Cow<'a, str>,
    /// The index or the new name.
    pub detail: Cow<'a, str>,
}

/// A warning, an error, or an informational line about something that failed.
pub struct Event<'a> {
    pub epoch_ms: i64,
    pub ctx: &'a str,
    pub severity: u8,
    pub component: &'a str,
    pub id: u32,
    pub message: &'a str,
    /// The error's code name, such as `DuplicateKey`.
    pub code: &'a str,
    pub detail: String,
}

pub enum ParsedLine<'a> {
    SlowQuery(SlowQuery<'a>),
    Connection {
        epoch_ms: i64,
        remote: &'a str,
        opened: bool,
        open_now: Option<u32>,
    },
    Login(Login<'a>),
    ClientMetadata(ClientMetadata<'a>),
    Action(Action<'a>),
    Other,
}

macro_rules! finders {
    ($($name:ident = $needle:literal;)*) => {
        $(static $name: LazyLock<Finder<'static>> = LazyLock::new(|| Finder::new($needle));)*
    };
}

finders! {
    REFUSED = b"not authorized on ";
    TO_EXECUTE = b" to execute command { ";
    COMMAND = b"\"command\":{";
    PLAN = b"\"planSummary\":\"";
    COLLSCAN = b"COLLSCAN";
}

/// The start of a line holds every header field; slow queries add their namespace there.
const HEADER_BYTES: usize = 512;
/// `planSummary` and the metrics after it fit in the end of a line: most of them in the
/// first length, nearly all in the second.
const TAIL_BYTES: [usize; 2] = [1536, 4800];

thread_local! {
    static LAST_DATE_CACHE: Cell<([u8; 10], i64)> = const { Cell::new(([0; 10], 0)) };
}

/// Log text as `str`; MongoDB writes valid UTF-8, anything else reads as empty.
#[inline]
fn as_str(bytes: &[u8]) -> &str {
    std::str::from_utf8(bytes).unwrap_or("")
}

/// Everything from the end of `prefix` to the next quote.
fn quoted_after<'a>(haystack: &'a [u8], prefix: &[u8]) -> Option<&'a [u8]> {
    let start = memmem::find(haystack, prefix)? + prefix.len();
    let length = memchr::memchr(b'"', &haystack[start..])?;
    Some(&haystack[start..start + length])
}

fn find_str<'a>(haystack: &'a [u8], prefix: &[u8]) -> &'a str {
    as_str(quoted_after(haystack, prefix).unwrap_or_default())
}

fn find_number(haystack: &[u8], prefix: &[u8]) -> Option<u32> {
    let start = memmem::find(haystack, prefix)? + prefix.len();
    Some(number(&haystack[start..]) as u32)
}

/// Where a client connected from.
#[derive(Clone, Copy, Default)]
pub struct Address<'a> {
    pub host: &'a str,
    /// 0 when the address has none.
    pub port: u16,
}

/// Splits a `host:port` address.
fn address_of(address: &str) -> Address<'_> {
    let (host, port) = address.rsplit_once(':').unwrap_or((address, ""));
    Address {
        host,
        port: port.parse().unwrap_or(0),
    }
}

/// The fields every line starts with.
pub struct Head<'a> {
    /// ISO 8601, in the server's own time.
    date: &'a [u8],
    severity: &'a [u8],
    component: &'a [u8],
    id: u32,
    ctx: &'a [u8],
    message: Option<&'a [u8]>,
    /// Index of the first attribute.
    attributes: Option<usize>,
}

/// Steps through the start of a line as MongoDB writes it.
struct Cursor<'a> {
    bytes: &'a [u8],
    at: usize,
}

impl<'a> Cursor<'a> {
    #[inline(always)]
    fn skip(&mut self, expected: &[u8]) -> Option<()> {
        self.bytes[self.at..].starts_with(expected).then(|| {
            self.at += expected.len();
        })
    }

    #[inline(always)]
    fn skip_spaces(&mut self) {
        while self.bytes.get(self.at) == Some(&b' ') {
            self.at += 1;
        }
    }

    /// Everything before the next quote.
    #[inline(always)]
    fn until_quote(&mut self) -> Option<&'a [u8]> {
        let end = find_any(self.bytes, self.at, [b'"'])?;
        let text = &self.bytes[self.at..end];
        self.at = end;
        Some(text)
    }
}

impl<'a> Head<'a> {
    pub fn read(line: &'a [u8]) -> Self {
        Self::read_usual(line).unwrap_or_else(|| Self::search(line))
    }

    /// The usual layout, read in one pass:
    /// `{"t":{"$date":"…"},"s":"I",  "c":"COMMAND",  "id":51803,   "ctx":"…","msg":"…","attr":{`
    #[inline]
    fn read_usual(line: &'a [u8]) -> Option<Self> {
        let mut cursor = Cursor {
            bytes: &line[..line.len().min(HEADER_BYTES)],
            at: 0,
        };
        cursor.skip(b"{\"t\":{\"$date\":\"")?;
        let date = cursor.until_quote()?;
        cursor.skip(b"\"},\"s\":\"")?;
        let severity = cursor.until_quote()?;
        cursor.skip(b"\",")?;
        cursor.skip_spaces();
        cursor.skip(b"\"c\":\"")?;
        let component = cursor.until_quote()?;
        cursor.skip(b"\",")?;
        cursor.skip_spaces();
        cursor.skip(b"\"id\":")?;
        let digits = cursor.until_quote()?;
        let id = number(digits) as u32;
        // Newer servers name the service here.
        if cursor.skip(b"\"svc\":\"").is_some() {
            cursor.until_quote()?;
            cursor.skip(b"\",")?;
            cursor.skip_spaces();
        }
        cursor.skip(b"\"ctx\":\"")?;
        let ctx = cursor.until_quote()?;
        cursor.skip(b"\",\"msg\":\"")?;
        let message = cursor.until_quote()?;
        cursor.skip(b"\",\"attr\":{")?;
        Some(Self {
            date,
            severity,
            component,
            id,
            ctx,
            message: Some(message),
            attributes: Some(cursor.at),
        })
    }

    /// Any other layout, with every field looked up by name.
    #[cold]
    fn search(line: &'a [u8]) -> Self {
        let header = &line[..line.len().min(HEADER_BYTES)];
        let field = |name: &[u8]| quoted_after(header, name);
        Self {
            date: quoted_after(line, b"\"$date\":\"").unwrap_or_default(),
            severity: field(b"\"s\":\"").unwrap_or_default(),
            component: field(b"\"c\":\"").unwrap_or_default(),
            id: find_number(header, b"\"id\":").unwrap_or(0),
            ctx: field(b"\"ctx\":\"").unwrap_or_default(),
            message: field(b"\"msg\":\""),
            attributes: memmem::find(header, b"\"attr\":{").map(|position| position + 8),
        }
    }

    /// The timestamp as milliseconds, in the server's own time: its UTC offset is ignored,
    /// so every time shown matches the log.
    fn epoch_ms(&self) -> i64 {
        parse_iso_epoch(as_str(self.date))
    }
}

/// Seconds since the epoch for a UTC calendar date, ignoring leap seconds.
fn date_to_epoch_seconds(year: i64, month: i64, day: i64) -> i64 {
    let mut days = (year - 1970) * 365 + ((year - 1969) / 4);
    let month_days = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334];
    if (1..=12).contains(&month) {
        days += month_days[(month - 1) as usize];
        if month > 2 && (year % 4 == 0 && (year % 100 != 0 || year % 400 == 0)) {
            days += 1;
        }
    }
    days += day - 1;
    days * 86400
}

#[inline(always)]
fn parse_2digits(slice: &[u8]) -> i64 {
    ((slice[0] - b'0') as i64) * 10 + ((slice[1] - b'0') as i64)
}

#[inline(always)]
fn parse_4digits(slice: &[u8]) -> i64 {
    ((slice[0] - b'0') as i64) * 1000
        + ((slice[1] - b'0') as i64) * 100
        + ((slice[2] - b'0') as i64) * 10
        + ((slice[3] - b'0') as i64)
}

#[inline(always)]
fn parse_3digits(slice: &[u8]) -> i64 {
    ((slice[0] - b'0') as i64) * 100 + ((slice[1] - b'0') as i64) * 10 + ((slice[2] - b'0') as i64)
}

/// Approximate ISO date string to epoch ms without external chrono crate.
#[inline(always)]
pub fn parse_iso_epoch(iso: &str) -> i64 {
    let bytes = iso.as_bytes();
    if bytes.len() < 19 {
        return 0;
    }
    let date_slice: [u8; 10] = match bytes[..10].try_into() {
        Ok(slice) => slice,
        Err(_) => return 0,
    };
    let (cached_date, base_days_sec) = LAST_DATE_CACHE.get();
    let days_sec = if cached_date == date_slice {
        base_days_sec
    } else {
        let seconds = date_to_epoch_seconds(
            parse_4digits(&bytes[0..4]),
            parse_2digits(&bytes[5..7]),
            parse_2digits(&bytes[8..10]),
        );
        LAST_DATE_CACHE.set((date_slice, seconds));
        seconds
    };

    let hour = parse_2digits(&bytes[11..13]);
    let minute = parse_2digits(&bytes[14..16]);
    let second = parse_2digits(&bytes[17..19]);
    let millis = if bytes.len() >= 23 && bytes[19] == b'.' {
        parse_3digits(&bytes[20..23])
    } else {
        0
    };

    (days_sec + hour * 3600 + minute * 60 + second) * 1000 + millis
}

/// The command of a slow query whose attributes could not be walked up to it.
#[cold]
fn find_command(line: &[u8]) -> &[u8] {
    match COMMAND.find(line) {
        Some(position) => &line[position + COMMAND.needle().len() - 1..],
        None => b"{}",
    }
}

/// The command that opened the cursor a `getMore` reads.
pub fn originating_command_of(line: &[u8]) -> Option<&[u8]> {
    const KEY: &[u8] = b"\"originatingCommand\":{";
    let position = memmem::find(line, KEY)?;
    Some(scan_balanced(line, position + KEY.len() - 1, b'{', b'}'))
}

fn clamp(value: u64) -> u32 {
    value.min(u64::from(u32::MAX)) as u32
}

fn string_value(value: &[u8]) -> &[u8] {
    let inner = value.strip_prefix(b"\"").unwrap_or(value);
    inner.strip_suffix(b"\"").unwrap_or(inner)
}

/// The members of a slow query's attributes from its plan summary on, or after its command
/// when it has no plan (inserts and other writes).
pub fn metric_bytes(line: &[u8]) -> &[u8] {
    for length in TAIL_BYTES {
        let tail = &line[line.len().saturating_sub(length)..];
        if let Some(position) = PLAN.find(tail) {
            return &tail[position..];
        }
    }
    if let Some(position) = memmem::rfind(line, PLAN.needle()) {
        return &line[position..];
    }
    match COMMAND.find(line) {
        Some(position) => {
            let start = position + COMMAND.needle().len() - 1;
            &line[start + scan_balanced(line, start, b'{', b'}').len()..]
        }
        None => line,
    }
}

pub fn read_metrics(line: &[u8]) -> Metrics<'_> {
    let mut metrics = Metrics::default();
    let mut attributes = members(metric_bytes(line));
    for (key, value) in attributes.by_ref() {
        let is_true = value == b"true";
        match key {
            b"planSummary" => {
                metrics.plan = as_str(string_value(value));
                if COLLSCAN.find(metrics.plan.as_bytes()).is_some() {
                    metrics.flags |= flag::COLLSCAN;
                }
            }
            b"durationMillis" => metrics.duration_ms = Some(clamp(number(value))),
            b"planningTimeMicros" => metrics.planning_ms = clamp(number(value) / 1000),
            b"cpuNanos" => metrics.cpu_ms = clamp(number(value) / 1_000_000),
            b"docsExamined" => metrics.docs_examined = clamp(number(value)),
            b"keysExamined" => metrics.keys_examined = clamp(number(value)),
            b"nreturned" => metrics.returned = clamp(number(value)),
            b"reslen" => metrics.response_bytes = clamp(number(value)),
            b"remote" => metrics.remote = address_of(as_str(string_value(value))),
            b"queryShapeHash" => metrics.shape_hash = string_value(value),
            b"hasSortStage" if is_true => metrics.flags |= flag::SORT,
            b"usedDisk" if is_true => metrics.flags |= flag::DISK,
            b"replanned" if is_true => metrics.flags |= flag::REPLANNED,
            b"errName" | b"errCode" => metrics.flags |= flag::FAILED,
            b"storage" => {
                if let Some(data) = member(value, b"data") {
                    let read = |key| member(data, key).map_or(0, number);
                    metrics.read_kb = clamp(read(b"bytesRead") / 1024);
                    metrics.read_ms = clamp(read(b"timeReadingMicros") / 1000);
                }
            }
            _ => {}
        }
    }
    metrics.truncated = attributes.rest().starts_with(b"},\"truncated\"");
    metrics
}

/// `None` when the line carries no duration.
fn parse_slow_query<'a>(head: &Head<'a>, line: &'a [u8]) -> Option<SlowQuery<'a>> {
    let mut metrics = read_metrics(line);
    metrics.duration_ms?;
    let mut namespace = "";
    let mut user = "";
    let mut command = None;
    // Only up to the command, whose text can hold fields with the same names.
    if let Some(position) = head.attributes {
        let mut attributes = members(&line[position..]);
        loop {
            let rest = attributes.rest();
            if rest.starts_with(b",\"command\"") {
                command = rest.starts_with(b",\"command\":{").then(|| &rest[11..]);
                break;
            }
            let Some((key, value)) = attributes.next() else {
                break;
            };
            match key {
                b"type" if matches!(string_value(value), b"update" | b"remove") => {
                    metrics.flags |= flag::STATEMENT;
                }
                b"ns" => namespace = as_str(string_value(value)),
                b"user" | b"principalName" => user = as_str(string_value(value)),
                b"queryShapeHash" => metrics.shape_hash = string_value(value),
                _ => {}
            }
        }
    }
    if namespace.is_empty() {
        namespace = find_str(line, b"\"ns\":\"");
    }
    if namespace.ends_with(".$cmd") {
        metrics.flags |= flag::WHOLE_COMMAND;
    }
    Some(SlowQuery {
        epoch_ms: head.epoch_ms(),
        ctx: as_str(head.ctx),
        user,
        namespace,
        command: command.unwrap_or_else(|| find_command(line)),
        metrics,
    })
}

fn parse_client_metadata<'a>(head: &Head<'a>, line: &'a [u8]) -> ClientMetadata<'a> {
    let document = memmem::find(line, b"\"doc\":{")
        .map(|position| scan_balanced(line, position + 6, b'{', b'}'))
        .unwrap_or(b"{}");
    let string = |object: Option<&[u8]>, key: &[u8]| {
        object
            .and_then(|object| member(object, key))
            .map(text)
            .unwrap_or_default()
            .into_owned()
    };
    let driver = member(document, b"driver");
    let os = member(document, b"os");
    let name = string(os, b"name");
    let version = string(os, b"version");
    ClientMetadata {
        ctx: as_str(head.ctx),
        remote: address_of(find_str(
            &line[..line.len().min(HEADER_BYTES)],
            b"\"remote\":\"",
        )),
        app: string(member(document, b"application"), b"name"),
        driver: string(driver, b"name"),
        version: string(driver, b"version"),
        platform: string(Some(document), b"platform"),
        os: format!("{name} {version}").trim().to_string(),
    }
}

fn parse_login<'a>(head: &Head<'a>, line: &'a [u8], succeeded: bool) -> Login<'a> {
    let either = |name, other| match find_str(line, name) {
        "" => find_str(line, other),
        found => found,
    };
    let error = if succeeded {
        ""
    } else {
        find_str(line, b"\"error\":\"")
    };
    Login {
        epoch_ms: head.epoch_ms(),
        ctx: as_str(head.ctx),
        user: either(b"\"user\":\"", b"\"principalName\":\""),
        db: either(b"\"db\":\"", b"\"authenticationDatabase\":\""),
        remote: address_of(either(b"\"client\":\"", b"\"remote\":\"")),
        succeeded,
        error: error.split(':').next().unwrap_or(""),
    }
}

/// `database.collection`, or the database alone.
fn namespace_of<'a>(database: &'a str, collection: &str) -> Cow<'a, str> {
    if collection.is_empty() {
        return database.into();
    }
    [database, ".", collection].concat().into()
}

/// The command a user was refused, from
/// `not authorized on DATABASE to execute command { COMMAND: "COLLECTION", …`.
fn parse_denied(line: &[u8]) -> Option<(&str, Cow<'_, str>)> {
    let error = &line[REFUSED.find(line)? + 18..];
    let end = TO_EXECUTE.find(error)?;
    let command = &error[end + 22..];
    let name = command.split(|&byte| byte == b':').next()?;
    // The quotes are escaped, because the command is part of a string.
    let collection = command[name.len()..]
        .strip_prefix(b": \\\"")
        .and_then(|value| value.split(|&byte| byte == b'\\').next())
        .unwrap_or_default();
    let target = namespace_of(as_str(&error[..end]), as_str(collection));
    Some((as_str(name), target))
}

/// A command a client was refused, or a change it made to collections or indexes. `None`
/// for anything else, and for what the server does on its own.
fn parse_action<'a>(head: &Head<'a>, line: &'a [u8], message: &str) -> Option<Action<'a>> {
    if !head.ctx.starts_with(b"conn") {
        return None;
    }
    let field = |name: &[u8]| find_str(line, name);
    let none = || Cow::Borrowed("");
    let namespace = || Cow::Borrowed(field(b"\"namespace\":\""));
    let change = |name, target, detail| Some((ActionKind::Change, name, target, detail));
    let (kind, name, target, detail) = match message {
        "Checking authorization failed" => {
            let (name, target) = parse_denied(line)?;
            Some((ActionKind::Denied, name, target, none()))
        }
        "Index build: registering" => {
            let first = field(b"\"firstIndex\":{\"name\":\"");
            let indexes = match find_number(line, b"\"indexes\":") {
                Some(count) if count > 1 => format!("{first} +{}", count - 1).into(),
                _ => first.into(),
            };
            change("createIndexes", namespace(), indexes)
        }
        // Indexes of a collection without documents are built at once, without registering.
        "Index build: done building" => match field(b"\"index\":\"") {
            "_id_" => None,
            index => change("createIndexes", namespace(), index.into()),
        },
        "Index build: failed" => {
            let error = field(b"\"codeName\":\"");
            Some((ActionKind::ChangeFailed, error, none(), none()))
        }
        "CMD: dropIndexes" => {
            let indexes = field(b"\"indexes\":\"");
            change("dropIndexes", namespace(), indexes.into())
        }
        "Index not found during dropIndexes, skipping" => {
            let index = field(b"\"indexName\":\"");
            Some((
                ActionKind::ChangeFailed,
                "IndexNotFound",
                none(),
                index.into(),
            ))
        }
        "createCollection" => change("create", namespace(), none()),
        "CMD: drop" => change("drop", namespace(), none()),
        "dropDatabase - starting" => {
            let database = field(b"\"db\":\"");
            change("dropDatabase", database.into(), none())
        }
        "renameCollectionForCommand" => change(
            "renameCollection",
            field(b"\"sourceNamespace\":\"").into(),
            field(b"\"targetNamespace\":\"").into(),
        ),
        _ => None,
    }?;
    // `$out` and the like write to collections of their own first.
    if target.contains(".tmp.") {
        return None;
    }
    Some(Action {
        epoch_ms: head.epoch_ms(),
        ctx: as_str(head.ctx),
        kind,
        name,
        target,
        detail,
    })
}

/// Longest detail kept for an event.
const MAX_DETAIL: usize = 300;

/// What went wrong: the namespace, then the error text without its session id.
fn event_detail(line: &[u8]) -> String {
    // The needle ends with the opening quote, which belongs to the value.
    let string_after = |needle: &[u8]| {
        let start = memmem::find(line, needle)?;
        members(&line[start..]).next().map(|(_, value)| text(value))
    };
    let error = string_after(b"\"errmsg\":\"")
        .or_else(|| string_after(b"\"error\":\""))
        .or_else(|| string_after(b"\"reason\":\""))
        .unwrap_or_default();
    let error = error.split(", lsid:").next().unwrap_or("").trim();
    let namespace = find_str(line, b"\"namespace\":\"");
    let mut detail = match (namespace, error) {
        ("", error) => error.to_string(),
        (namespace, "") => namespace.to_string(),
        (namespace, error) if error.contains(namespace) => error.to_string(),
        (namespace, error) => format!("{namespace}: {error}"),
    };
    if detail.len() > MAX_DETAIL {
        let end = (0..=MAX_DETAIL)
            .rev()
            .find(|&index| detail.is_char_boundary(index))
            .unwrap_or(0);
        detail.truncate(end);
        detail.push('…');
    }
    detail
}

/// Whether an informational message tells of a failure.
fn tells_failure(message: &[u8]) -> bool {
    (0..message.len()).any(|at| {
        let rest = &message[at..];
        match rest[0] {
            b'f' => rest.starts_with(b"failed"),
            b'F' => rest.starts_with(b"Failed"),
            b'e' => rest.starts_with(b"error"),
            b'E' => rest.starts_with(b"Error") || rest.starts_with(b"Exception"),
            b'I' => rest.starts_with(b"Interrupted"),
            b'a' => rest.starts_with(b"abort"),
            _ => false,
        }
    })
}

/// The line as an event, when it reports a problem.
pub fn parse_event<'a>(head: &Head<'a>, line: &'a [u8]) -> Option<Event<'a>> {
    let message = as_str(head.message?);
    let severity = as_str(head.severity).as_bytes().first().copied()?;
    let is_problem = matches!(severity, b'W' | b'E' | b'F') || tells_failure(message.as_bytes());
    if !is_problem {
        return None;
    }
    Some(Event {
        epoch_ms: head.epoch_ms(),
        ctx: as_str(head.ctx),
        severity,
        component: as_str(head.component),
        id: head.id,
        message: message.trim_end(),
        code: find_str(line, b"\"codeName\":\""),
        detail: event_detail(line),
    })
}

/// Parse a single line.
pub fn parse_line<'a>(head: &Head<'a>, line: &'a [u8]) -> ParsedLine<'a> {
    if line.len() < 10 || line[0] != b'{' {
        return ParsedLine::Other;
    }
    match as_str(head.message.unwrap_or_default()) {
        "Slow query" => match parse_slow_query(head, line) {
            Some(query) => ParsedLine::SlowQuery(query),
            None => ParsedLine::Other,
        },
        message @ ("Connection accepted" | "Connection ended") => ParsedLine::Connection {
            epoch_ms: head.epoch_ms(),
            remote: address_of(find_str(line, b"\"remote\":\"")).host,
            opened: message == "Connection accepted",
            open_now: find_number(line, b"\"connectionCount\":"),
        },
        "Authentication succeeded" | "Successfully authenticated" => {
            ParsedLine::Login(parse_login(head, line, true))
        }
        "Authentication failed" | "Failed to authenticate" => {
            ParsedLine::Login(parse_login(head, line, false))
        }
        "client metadata" => ParsedLine::ClientMetadata(parse_client_metadata(head, line)),
        message => parse_action(head, line, message).map_or(ParsedLine::Other, ParsedLine::Action),
    }
}
