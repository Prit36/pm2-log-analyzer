//! Zero-copy scanner for MongoDB 4.4+ JSON log lines.

use crate::json::{member, members, number, scan_balanced, text};
use memchr::memmem::{self, Finder};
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
    pub ctx: &'a str,
    pub user: &'a str,
    pub db: &'a str,
    pub remote: Address<'a>,
    pub succeeded: bool,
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
    Other,
}

macro_rules! finders {
    ($($name:ident = $needle:literal;)*) => {
        $(static $name: LazyLock<Finder<'static>> = LazyLock::new(|| Finder::new($needle));)*
    };
}

finders! {
    MESSAGE = b"\"msg\":\"";
    CONTEXT = b"\"ctx\":\"";
    NAMESPACE = b"\"ns\":\"";
    COMMAND = b"\"command\":{";
    PLAN = b"\"planSummary\":\"";
    USER = b"\"user\":\"";
    PRINCIPAL = b"\"principalName\":\"";
    ATTRIBUTES = b"\"attr\":{";
    COLLSCAN = b"COLLSCAN";
    DATE = b"\"$date\":\"";
}

/// The start of a line holds every header field; slow queries add their namespace there.
const HEADER_BYTES: usize = 512;
/// `planSummary` and the metrics after it nearly always fit in the end of a line.
const TAIL_BYTES: usize = 4800;

thread_local! {
    static LAST_DATE_CACHE: Cell<([u8; 10], i64)> = const { Cell::new(([0; 10], 0)) };
}

/// Log text as `str`; MongoDB writes valid UTF-8, anything else reads as empty.
#[inline]
fn as_str(bytes: &[u8]) -> &str {
    std::str::from_utf8(bytes).unwrap_or("")
}

/// The unescaped string that follows `finder`'s needle.
#[inline(always)]
fn find_str<'a>(haystack: &'a [u8], finder: &Finder) -> Option<&'a str> {
    let start = finder.find(haystack)? + finder.needle().len();
    let length = memchr::memchr(b'"', &haystack[start..])?;
    Some(as_str(&haystack[start..start + length]))
}

/// [`find_str`] for lines that are rare enough to build the needle's search each time.
fn find_rare<'a>(haystack: &'a [u8], prefix: &[u8]) -> &'a str {
    find_str(haystack, &Finder::new(prefix)).unwrap_or("")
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

/// The timestamp as milliseconds, in the server's own time: its UTC offset is ignored, so
/// every time shown matches the log.
#[inline]
pub fn epoch_of(line: &[u8]) -> i64 {
    const USUAL: &[u8] = b"{\"t\":{\"$date\":\"";
    let start = if line.starts_with(USUAL) {
        USUAL.len()
    } else if let Some(position) = DATE.find(line) {
        position + DATE.needle().len()
    } else {
        return 0;
    };
    match memchr::memchr(b'"', &line[start..]) {
        Some(length) => parse_iso_epoch(as_str(&line[start..start + length])),
        None => 0,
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

/// The `command` object of a slow query line.
pub fn command_of(line: &[u8]) -> &[u8] {
    match COMMAND.find(line) {
        Some(position) => scan_balanced(line, position + COMMAND.needle().len() - 1, b'{', b'}'),
        None => b"{}",
    }
}

/// The command that opened the cursor a `getMore` reads.
pub fn originating_command_of(line: &[u8]) -> Option<&[u8]> {
    const KEY: &[u8] = b"\"originatingCommand\":{";
    let position = memmem::find(line, KEY)?;
    Some(scan_balanced(line, position + KEY.len() - 1, b'{', b'}'))
}

/// The command from its first key on, without looking for its end.
pub fn command_start(line: &[u8]) -> &[u8] {
    let header = &line[..line.len().min(2 * HEADER_BYTES)];
    match COMMAND.find(header) {
        Some(position) => &line[position + COMMAND.needle().len() - 1..],
        None => command_of(line),
    }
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
    let tail = &line[line.len().saturating_sub(TAIL_BYTES)..];
    if let Some(position) = PLAN.find(tail) {
        return &tail[position..];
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
fn parse_slow_query<'a>(header: &'a [u8], line: &'a [u8]) -> Option<SlowQuery<'a>> {
    let mut metrics = read_metrics(line);
    metrics.duration_ms?;
    let mut namespace = "";
    let mut user = "";
    // Only up to the command, whose text can hold fields with the same names.
    if let Some(position) = ATTRIBUTES.find(header) {
        let mut attributes = members(&line[position + ATTRIBUTES.needle().len()..]);
        while !attributes.rest().starts_with(b",\"command\"") {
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
        namespace = find_str(line, &NAMESPACE).unwrap_or("");
    }
    if namespace.ends_with(".$cmd") {
        metrics.flags |= flag::WHOLE_COMMAND;
    }
    Some(SlowQuery {
        epoch_ms: epoch_of(line),
        ctx: find_str(header, &CONTEXT).unwrap_or(""),
        user,
        namespace,
        metrics,
    })
}

fn parse_client_metadata<'a>(header: &'a [u8], line: &'a [u8]) -> ClientMetadata<'a> {
    let document = memmem::find(line, b"\"doc\":{")
        .map(|position| scan_balanced(line, position + 6, b'{', b'}'))
        .unwrap_or(b"{}");
    let string = |object: Option<&[u8]>, key: &[u8]| {
        object
            .and_then(|object| member(object, key))
            .map(text)
            .unwrap_or_default()
    };
    let driver = member(document, b"driver");
    let os = member(document, b"os");
    let name = string(os, b"name");
    let version = string(os, b"version");
    ClientMetadata {
        ctx: find_str(header, &CONTEXT).unwrap_or(""),
        remote: address_of(find_rare(header, b"\"remote\":\"")),
        app: string(member(document, b"application"), b"name"),
        driver: string(driver, b"name"),
        version: string(driver, b"version"),
        platform: string(Some(document), b"platform"),
        os: format!("{name} {version}").trim().to_string(),
    }
}

fn parse_login<'a>(header: &'a [u8], line: &'a [u8], succeeded: bool) -> Login<'a> {
    let client = find_rare(line, b"\"client\":\"");
    Login {
        ctx: find_str(header, &CONTEXT).unwrap_or(""),
        user: find_str(line, &USER)
            .or_else(|| find_str(line, &PRINCIPAL))
            .unwrap_or(""),
        db: match find_rare(line, b"\"db\":\"") {
            "" => find_rare(line, b"\"authenticationDatabase\":\""),
            db => db,
        },
        remote: address_of(if client.is_empty() {
            find_rare(line, b"\"remote\":\"")
        } else {
            client
        }),
        succeeded,
    }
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
    let namespace = find_rare(line, b"\"namespace\":\"");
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

/// Words that mark an informational line as a failure.
const FAILURES: [&str; 7] = [
    "failed",
    "Failed",
    "error",
    "Error",
    "Interrupted",
    "Exception",
    "abort",
];

/// The line as an event, when it reports a problem.
pub fn parse_event(line: &[u8]) -> Option<Event<'_>> {
    let header = &line[..line.len().min(HEADER_BYTES)];
    let message = find_str(header, &MESSAGE)?;
    let severity = find_rare(header, b"\"s\":\"").as_bytes().first().copied()?;
    let is_problem = matches!(severity, b'W' | b'E' | b'F')
        || FAILURES.iter().any(|word| message.contains(word));
    if !is_problem {
        return None;
    }
    Some(Event {
        epoch_ms: epoch_of(line),
        ctx: find_str(header, &CONTEXT).unwrap_or(""),
        severity,
        component: find_rare(header, b"\"c\":\""),
        id: find_number(header, b"\"id\":").unwrap_or(0),
        message: message.trim_end(),
        code: find_rare(line, b"\"codeName\":\""),
        detail: event_detail(line),
    })
}

/// Parse a single line.
pub fn parse_line(line: &[u8]) -> ParsedLine<'_> {
    if line.len() < 10 || line[0] != b'{' {
        return ParsedLine::Other;
    }
    let header = &line[..line.len().min(HEADER_BYTES)];
    match find_str(header, &MESSAGE).unwrap_or("") {
        "Slow query" => match parse_slow_query(header, line) {
            Some(query) => ParsedLine::SlowQuery(query),
            None => ParsedLine::Other,
        },
        message @ ("Connection accepted" | "Connection ended") => ParsedLine::Connection {
            epoch_ms: epoch_of(line),
            remote: address_of(find_rare(line, b"\"remote\":\"")).host,
            opened: message == "Connection accepted",
            open_now: find_number(line, b"\"connectionCount\":"),
        },
        "Authentication succeeded" | "Successfully authenticated" => {
            ParsedLine::Login(parse_login(header, line, true))
        }
        "Authentication failed" | "Failed to authenticate" => {
            ParsedLine::Login(parse_login(header, line, false))
        }
        "client metadata" => ParsedLine::ClientMetadata(parse_client_metadata(header, line)),
        _ => ParsedLine::Other,
    }
}
