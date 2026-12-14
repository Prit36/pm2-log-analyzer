//! Query shapes: what a command asks for without its values, and the index that would serve it.

use std::borrow::Cow;

use crate::json::{Walk, elements, member, members, text};
use crate::parse::originating_command_of;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
#[repr(u8)]
pub enum MongoOp {
    #[default]
    Other = 0,
    Find = 1,
    Aggregate = 2,
    Distinct = 3,
    GetMore = 4,
    Insert = 5,
    Update = 6,
    Delete = 7,
    FindAndModify = 8,
    CreateIndexes = 9,
    DropIndexes = 10,
    Count = 11,
}

impl MongoOp {
    pub const ALL: [MongoOp; 12] = [
        MongoOp::Other,
        MongoOp::Find,
        MongoOp::Aggregate,
        MongoOp::Distinct,
        MongoOp::GetMore,
        MongoOp::Insert,
        MongoOp::Update,
        MongoOp::Delete,
        MongoOp::FindAndModify,
        MongoOp::CreateIndexes,
        MongoOp::DropIndexes,
        MongoOp::Count,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            MongoOp::Find => "find",
            MongoOp::Aggregate => "aggregate",
            MongoOp::Distinct => "distinct",
            MongoOp::GetMore => "getMore",
            MongoOp::Insert => "insert",
            MongoOp::Update => "update",
            MongoOp::Delete => "delete",
            MongoOp::FindAndModify => "findAndModify",
            MongoOp::CreateIndexes => "createIndexes",
            MongoOp::DropIndexes => "dropIndexes",
            MongoOp::Count => "count",
            MongoOp::Other => "other",
        }
    }

    pub fn from_u8(value: u8) -> Self {
        Self::ALL.get(value as usize).copied().unwrap_or_default()
    }

    pub fn parse(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|op| op.as_str() == name)
    }
}

/// Detect the operation from the command object.
pub fn detect_op(command: &[u8]) -> MongoOp {
    let Some((key, _)) = members(command).next() else {
        return MongoOp::Other;
    };
    match key {
        b"find" => MongoOp::Find,
        b"aggregate" => MongoOp::Aggregate,
        b"distinct" => MongoOp::Distinct,
        b"getMore" => MongoOp::GetMore,
        b"insert" => MongoOp::Insert,
        b"update" => MongoOp::Update,
        b"delete" => MongoOp::Delete,
        b"findAndModify" | b"findandmodify" => MongoOp::FindAndModify,
        b"createIndexes" => MongoOp::CreateIndexes,
        b"dropIndexes" => MongoOp::DropIndexes,
        b"count" => MongoOp::Count,
        // One write of a batch, logged by itself.
        b"q" if member(command, b"u").is_some() => MongoOp::Update,
        b"q" => MongoOp::Delete,
        _ => MongoOp::Other,
    }
}

/// How a filter constrains a field, strongest for an index first.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Match {
    Equal,
    In,
    Range,
    /// A case-sensitive regex with a fixed start: an index range.
    Prefix,
    /// Any other regex: it has to read every key.
    Regex,
    Exists,
    Not,
}

impl Match {
    fn label(self) -> &'static str {
        match self {
            Match::Equal => "",
            Match::In => ": in",
            Match::Range => ": range",
            Match::Prefix => ": prefix",
            Match::Regex => ": regex",
            Match::Exists => ": exists",
            Match::Not => ": not",
        }
    }
}

struct Field<'a> {
    name: Cow<'a, str>,
    matched: Match,
}

impl Field<'_> {
    fn display(&self) -> Cow<'_, str> {
        match self.matched.label() {
            "" => Cow::Borrowed(&self.name),
            label => format!("{}{label}", self.name).into(),
        }
    }
}

/// A filter reduced to its fields.
#[derive(Default)]
struct Filter<'a> {
    fields: Vec<Field<'a>>,
    /// The fields of each `$or` branch.
    branches: Vec<Vec<Field<'a>>>,
    /// `$or`, `$nor` and the other top-level operators, in display form.
    operators: Vec<Cow<'a, str>>,
}

impl<'a> Filter<'a> {
    fn read(walk: &mut Walk<'a>) -> Self {
        let mut filter = Self::default();
        filter.add(walk);
        filter
    }

    fn add(&mut self, walk: &mut Walk<'a>) {
        walk.members(|walk, key| match key {
            b"$and" => walk.elements(|walk| self.add(walk)),
            b"$or" | b"$nor" => {
                let mut parts = Vec::new();
                read_branches(walk, key, &mut parts);
                let mut names = Vec::new();
                for name in parts.iter().flat_map(Filter::names) {
                    push_unique(&mut names, name);
                }
                let operator = String::from_utf8_lossy(key);
                let shown = format!("{operator} [{}]", names.join(", "));
                push_unique(&mut self.operators, shown.into());
                if key == b"$or" && self.branches.is_empty() {
                    self.branches = parts.into_iter().map(|part| part.fields).collect();
                }
            }
            [b'$', ..] => {
                if key != b"$comment" {
                    push_unique(&mut self.operators, String::from_utf8_lossy(key));
                }
                walk.value();
            }
            _ => {
                let name = text(key);
                if self.fields.iter().any(|field| field.name == name) {
                    walk.value();
                } else {
                    let matched = match_kind(walk);
                    self.fields.push(Field { name, matched });
                }
            }
        });
    }

    /// Adds another filter that has to hold too.
    fn merge(&mut self, other: Self) {
        for field in other.fields {
            if !self.fields.iter().any(|known| known.name == field.name) {
                self.fields.push(field);
            }
        }
        for operator in other.operators {
            push_unique(&mut self.operators, operator);
        }
        if self.branches.is_empty() {
            self.branches = other.branches;
        }
    }

    fn names(&self) -> impl Iterator<Item = Cow<'_, str>> {
        self.fields
            .iter()
            .map(Field::display)
            .chain(self.operators.iter().map(|name| Cow::Borrowed(&**name)))
    }

    fn display(&self) -> String {
        format!("{{{}}}", self.names().collect::<Vec<_>>().join(", "))
    }

    fn regex_fields(&self) -> Vec<&str> {
        let mut names = Vec::new();
        for field in self.fields.iter().chain(self.branches.iter().flatten()) {
            if field.matched == Match::Regex {
                push_unique(&mut names, &*field.name);
            }
        }
        names
    }
}

/// The branches of an `$or` or `$nor`, with one that only wraps another `$or` opened up.
fn read_branches<'a>(walk: &mut Walk<'a>, operator: &[u8], branches: &mut Vec<Filter<'a>>) {
    walk.elements(|walk| {
        let start = walk.clone();
        if operator == b"$or" && walk.enter(b'{') && walk.key() == Some(b"$or") {
            let known = branches.len();
            read_branches(walk, operator, branches);
            if walk.key().is_none() {
                return;
            }
            branches.truncate(known);
        }
        *walk = start;
        branches.push(Filter::read(walk));
    });
}

fn push_unique<T: PartialEq>(list: &mut Vec<T>, value: T) {
    if !list.contains(&value) {
        list.push(value);
    }
}

fn match_kind(walk: &mut Walk) -> Match {
    let start = walk.clone();
    if !walk.enter(b'{') {
        walk.value();
        return Match::Equal;
    }
    let mut found = None;
    while let Some(key) = walk.key() {
        let operand = walk.value();
        let kind = match key {
            b"$regularExpression" => regex_kind(operand),
            b"$regex" => match member(operand, b"$regularExpression") {
                Some(expression) => regex_kind(expression),
                None if operand.starts_with(b"\"^")
                    && member(start.rest(), b"$options").is_none() =>
                {
                    Match::Prefix
                }
                None => Match::Regex,
            },
            b"$eq" => Match::Equal,
            b"$in" => Match::In,
            b"$gt" | b"$gte" | b"$lt" | b"$lte" => Match::Range,
            b"$exists" => Match::Exists,
            b"$elemMatch" | b"$all" => Match::Equal,
            b"$ne" | b"$nin" | b"$not" | b"$type" | b"$size" | b"$mod" => Match::Not,
            b"$options" => continue,
            // Extended JSON (`$oid`, `$date`, …) and embedded documents are plain values.
            _ => {
                *walk = start;
                walk.value();
                return Match::Equal;
            }
        };
        let rank = |kind: Match| match kind {
            Match::Regex => 0,
            Match::Equal => 1,
            Match::In => 2,
            Match::Prefix => 3,
            Match::Range => 4,
            Match::Not => 5,
            Match::Exists => 6,
        };
        if found.is_none_or(|known| rank(kind) < rank(known)) {
            found = Some(kind);
        }
    }
    found.unwrap_or(Match::Equal)
}

fn regex_kind(expression: &[u8]) -> Match {
    let anchored =
        member(expression, b"pattern").is_some_and(|pattern| pattern.starts_with(b"\"^"));
    let ignores_case =
        member(expression, b"options").is_some_and(|options| options.contains(&b'i'));
    if anchored && !ignores_case {
        Match::Prefix
    } else {
        Match::Regex
    }
}

/// One field of a sort or index key pattern.
type Key<'a> = (Cow<'a, str>, bool);

fn sort_keys(object: &[u8]) -> Vec<Key<'_>> {
    members(object)
        .filter(|(_, direction)| direction.first() != Some(&b'{'))
        .map(|(name, direction)| (text(name), direction.first() == Some(&b'-')))
        .collect()
}

fn display_keys(keys: &[Key]) -> String {
    let parts: Vec<String> = keys
        .iter()
        .map(|(name, descending)| format!("{name}: {}", if *descending { -1 } else { 1 }))
        .collect();
    format!("{{{}}}", parts.join(", "))
}

/// What a command looks like without its values.
#[derive(Default, Clone)]
pub struct Shape {
    /// The shape shown to the user and used to group queries.
    pub text: String,
    /// Key patterns of the indexes that would serve it, one per line; often one, or one per
    /// `$or` branch. Empty when an index cannot help.
    pub indexes: String,
    /// Fields searched with a regex that no index can narrow, joined with ", ".
    pub regex: String,
}

/// The shape of `command`, which may run on past its end. A `getMore` is described by the
/// command that opened its cursor, found in the rest of the `line`.
pub fn describe(op: MongoOp, command: &[u8], line: &[u8]) -> Shape {
    let mut filter = Filter::default();
    let mut sort = Vec::new();
    let mut stages = String::new();
    let mut field = Cow::default();
    match op {
        MongoOp::Find
        | MongoOp::FindAndModify
        | MongoOp::Aggregate
        | MongoOp::Distinct
        | MongoOp::Count
        | MongoOp::Update
        | MongoOp::Delete => Walk::new(command).members(|walk, key| match (op, key) {
            (MongoOp::Find, b"filter")
            | (MongoOp::FindAndModify | MongoOp::Distinct | MongoOp::Count, b"query")
            | (MongoOp::Update | MongoOp::Delete, b"q") => filter = Filter::read(walk),
            (MongoOp::Find | MongoOp::FindAndModify, b"sort") => sort = sort_keys(walk.value()),
            (MongoOp::Aggregate, b"pipeline") => {
                stages = pipeline_text(walk, &mut filter, &mut sort);
            }
            (MongoOp::Distinct, b"key") => field = text(walk.value()),
            (MongoOp::Update, b"updates") | (MongoOp::Delete, b"deletes") => {
                let first = elements(walk.value()).next();
                if let Some(query) = first.and_then(|first| member(first, b"q")) {
                    filter = Filter::read(&mut Walk::new(query));
                }
            }
            _ => {
                walk.value();
            }
        }),
        MongoOp::GetMore => {
            return match originating_command_of(line) {
                Some(origin) => describe(detect_op(origin), origin, &[]),
                None => Shape {
                    text: "cursor".into(),
                    ..Shape::default()
                },
            };
        }
        _ => {
            field = members(command)
                .next()
                .map(|(name, _)| text(name))
                .unwrap_or_default()
        }
    }
    let text = match op {
        MongoOp::Find | MongoOp::FindAndModify => with_sort(filter.display(), &sort),
        MongoOp::Aggregate if stages.is_empty() => "pipeline".into(),
        MongoOp::Aggregate => stages,
        MongoOp::Distinct if filter.names().next().is_some() => {
            format!("{field} where {}", filter.display())
        }
        MongoOp::Count | MongoOp::Update | MongoOp::Delete => filter.display(),
        _ => field.into_owned(),
    };
    Shape {
        text,
        indexes: index_patterns(&filter, &sort),
        regex: filter.regex_fields().join(", "),
    }
}

fn with_sort(filter: String, sort: &[Key]) -> String {
    if sort.is_empty() {
        filter
    } else {
        format!("{filter} sort {}", display_keys(sort))
    }
}

/// The stages of a pipeline, collecting the filter and sort an index could serve: the
/// `$match` stages at the start and a `$sort` right after them.
fn pipeline_text<'a>(
    walk: &mut Walk<'a>,
    filter: &mut Filter<'a>,
    sort: &mut Vec<Key<'a>>,
) -> String {
    let mut stages: Vec<String> = Vec::new();
    let mut leading = true;
    walk.elements(|walk| {
        if !walk.enter(b'{') {
            walk.value();
            return;
        }
        let Some(name) = walk.key() else {
            return;
        };
        let is_match = name == b"$match";
        let text = match name {
            b"$match" => {
                let matched = Filter::read(walk);
                let text = format!("$match {}", matched.display());
                if leading {
                    filter.merge(matched);
                }
                text
            }
            b"$sort" => {
                let keys = sort_keys(walk.value());
                let text = format!("$sort {}", display_keys(&keys));
                if leading {
                    *sort = keys;
                }
                text
            }
            b"$group" => {
                let id = member(walk.value(), b"_id");
                format!("$group {}", group_key(id.unwrap_or_default()))
            }
            b"$lookup" => match member(walk.value(), b"from") {
                Some(from) => format!("$lookup {}", text(from)),
                None => "$lookup".into(),
            },
            _ => {
                walk.value();
                String::from_utf8_lossy(name).into_owned()
            }
        };
        while walk.key().is_some() {
            walk.value();
        }
        leading &= is_match;
        stages.push(text);
    });
    stages.join(" → ")
}

fn group_key(id: &[u8]) -> String {
    match id.first() {
        Some(b'"') => text(id).trim_start_matches('$').to_string(),
        Some(b'{') => {
            let names: Vec<_> = members(id).map(|(name, _)| text(name)).collect();
            format!("{{{}}}", names.join(", "))
        }
        _ => "all".into(),
    }
}

/// Fields an index is suggested on at most.
const MAX_INDEX_FIELDS: usize = 4;

/// Equality fields first, then the sort, then one range (MongoDB's ESR rule). A filter that
/// is only an `$or` needs one index per branch.
fn index_patterns(filter: &Filter, sort: &[Key]) -> String {
    if let Some(pattern) = index_pattern(&filter.fields, sort) {
        return pattern;
    }
    if filter.fields.iter().any(|field| field.name == "_id") {
        return String::new();
    }
    let mut patterns = Vec::new();
    for branch in &filter.branches {
        match index_pattern(branch, &[]) {
            Some(pattern) => push_unique(&mut patterns, pattern),
            // One branch without an index makes the whole $or scan.
            None => return String::new(),
        }
    }
    patterns.join("\n")
}

fn index_pattern(fields: &[Field], sort: &[Key]) -> Option<String> {
    let mut keys: Vec<(&str, bool)> = Vec::new();
    let mut add = |name, descending| {
        if !keys.iter().any(|(known, _)| *known == name) {
            keys.push((name, descending));
        }
    };
    for wanted in [Match::Equal, Match::In] {
        for field in fields.iter().filter(|field| field.matched == wanted) {
            // `_id` is already unique and indexed.
            if field.name == "_id" {
                return None;
            }
            add(&field.name, false);
        }
    }
    for (name, descending) in sort {
        add(name, *descending);
    }
    let range = fields
        .iter()
        .find(|field| matches!(field.matched, Match::Range | Match::Prefix));
    if let Some(field) = range {
        add(&field.name, false);
    }
    keys.truncate(MAX_INDEX_FIELDS);
    if keys.is_empty() || (keys.len() == 1 && keys[0].0 == "_id") {
        return None;
    }
    let parts: Vec<String> = keys
        .iter()
        .map(|(name, descending)| {
            let direction = if *descending { -1 } else { 1 };
            if is_identifier(name) {
                format!("{name}: {direction}")
            } else {
                format!("\"{name}\": {direction}")
            }
        })
        .collect();
    Some(format!("{{ {} }}", parts.join(", ")))
}

/// Whether `name` can be written in the Mongo shell without quotes.
fn is_identifier(name: &str) -> bool {
    !name.starts_with(|first: char| first.is_ascii_digit())
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'$')
}

/// The shell command that creates an index with the key pattern `keys` on `collection`.
pub fn create_index_command(collection: &str, keys: &str) -> String {
    if is_identifier(collection) {
        format!("db.{collection}.createIndex({keys})")
    } else {
        format!("db.getCollection(\"{collection}\").createIndex({keys})")
    }
}

/// The field names of a key pattern such as `{ a: 1, "b.c": -1 }`, in order.
pub fn pattern_fields(pattern: &str) -> Vec<&str> {
    pattern
        .trim_matches(|symbol: char| symbol == '{' || symbol == '}' || symbol == ' ')
        .split(", ")
        .filter_map(|part| part.rsplit_once(':'))
        .map(|(name, _)| name.trim().trim_matches('"'))
        .collect()
}

/// The index key patterns a plan summary names, or `COLLSCAN`.
pub fn plan_indexes(plan: &str) -> Vec<&str> {
    if plan.contains("COLLSCAN") {
        return vec!["COLLSCAN"];
    }
    if plan.starts_with("IDHACK") || plan.starts_with("EXPRESS_IDHACK") {
        return vec!["{ _id: 1 }"];
    }
    let mut found = Vec::new();
    let mut rest = plan;
    while let Some(open) = rest.find('{') {
        let Some(close) = rest[open..].find('}') else {
            break;
        };
        let pattern = &rest[open..=open + close];
        if !found.contains(&pattern) {
            found.push(pattern);
        }
        rest = &rest[open + close + 1..];
    }
    found
}
