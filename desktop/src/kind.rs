//! Which kind of log or archive a file is. The browser decides the same about logs in
//! `src/logs/kind.ts`; `tests/unit/logKinds.json` holds both to one set of cases.

use archive_core::is_ignored_file;

use crate::{archive, gzip, zip};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum LogKind {
    Pm2,
    Mongo,
    Nginx,
}

impl json_core::FromJson for LogKind {
    fn from_json(value: json_core::Value) -> Result<Self, String> {
        match String::from_json(value)?.as_str() {
            "pm2" => Ok(Self::Pm2),
            "mongo" => Ok(Self::Mongo),
            "nginx" => Ok(Self::Nginx),
            other => Err(format!("unknown kind of log: {other}")),
        }
    }
}

impl json_core::ToJson for LogKind {
    fn write(&self, json: &mut json_core::Json) {
        json.value(match self {
            Self::Pm2 => "pm2",
            Self::Mongo => "mongo",
            Self::Nginx => "nginx",
        });
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FileKind {
    Log(LogKind),
    Zip,
    Gzip,
    /// RAR, 7z or TAR, compressed or not.
    Archive,
    /// Cannot hold a log to show.
    Ignored,
    Unknown,
}

use FileKind::{Archive, Gzip, Ignored, Log, Unknown, Zip};
use LogKind::{Mongo, Nginx, Pm2};

/// How much of a file tells its kind.
pub const HEAD_BYTES: usize = 4096;

/// Whether `word` is in `text` between separators, digits or the ends.
fn has_word(text: &str, word: &str) -> bool {
    let is_separator = |byte: u8| matches!(byte, b'.' | b'_' | b'-');
    text.match_indices(word).any(|(at, _)| {
        let before = text.as_bytes()[..at].last();
        let after = text.as_bytes().get(at + word.len());
        before.is_none_or(|&byte| is_separator(byte))
            && after.is_none_or(|&byte| is_separator(byte) || byte.is_ascii_digit())
    })
}

fn kind_by_name(path: &str) -> FileKind {
    let path = path.to_ascii_lowercase();
    let name = path.rsplit(['/', '\\']).next().unwrap_or(&path);
    let has = |part| name.contains(part);
    if name.is_empty() || is_ignored_file(&path) {
        Ignored
    } else if name.ends_with(".zip") {
        Zip
    } else if archive_core::has_archive_name(name) {
        Archive
    } else if has("nginx") || has_word(name, "access") {
        Log(Nginx)
    } else if has("mongod") || has_word(name, "mongo") {
        Log(Mongo)
    } else if ["pm2", "api-out", "api_out", "api.out", "out.log"]
        .map(has)
        .contains(&true)
        || ["api.", "api-"].iter().any(|start| name.starts_with(start))
    {
        Log(Pm2)
    } else if name.ends_with(".gz") {
        Gzip
    } else {
        Unknown
    }
}

/// Whether `line` has the time of an access log, followed by the quoted request:
/// `[05/Jan/2026:10:00:00 +0400] "`.
fn has_access_time(line: &[u8]) -> bool {
    const SHAPE: &[u8] = b"[00/aaa/0000:00:00:00 +0000] \"";
    line.windows(SHAPE.len()).any(|text| {
        text.iter().zip(SHAPE).all(|(&byte, &shape)| match shape {
            b'0' => byte.is_ascii_digit(),
            b'a' => byte.is_ascii_alphabetic(),
            b'+' => matches!(byte, b'+' | b'-'),
            _ => byte == shape,
        })
    })
}

fn kind_by_content(data: &[u8]) -> FileKind {
    if data.starts_with(zip::MAGIC) {
        return Zip;
    }
    if data.starts_with(gzip::MAGIC) {
        return Gzip;
    }
    if archive::has_archive_content(data) {
        return Archive;
    }

    let head = &data[..data.len().min(HEAD_BYTES)];
    let has = |text: &[u8]| head.windows(text.len()).any(|window| window == text);
    let has_method = |method: &[u8]| {
        head.windows(method.len()).enumerate().any(|(at, window)| {
            window == method && !head[..at].last().is_some_and(u8::is_ascii_uppercase)
        })
    };
    const METHODS: [&[u8]; 7] = [
        b"GET ",
        b"POST ",
        b"PUT ",
        b"PATCH ",
        b"HEAD ",
        b"DELETE ",
        b"OPTIONS ",
    ];
    // Before the methods of PM2 logs, which access logs also contain.
    if has_access_time(head) {
        Log(Nginx)
    } else if has(b"\"$date\"")
        || has(b"\"msg\"")
        || has(b"\"ctx\"")
        || has(b"[initandlisten]")
        || has(b"[conn")
    {
        Log(Mongo)
    } else if METHODS.into_iter().any(has_method) || has(b"[cron]") || has(b"[PM2]") {
        Log(Pm2)
    } else {
        Unknown
    }
}

/// The kind of a file from its name and first bytes. Archives and access logs are certain by
/// their content.
pub fn file_kind(name: &str, head: &[u8]) -> FileKind {
    let by_name = kind_by_name(name);
    if matches!(by_name, Ignored | Archive) {
        return by_name;
    }
    let by_content = kind_by_content(head);
    // A `.gz` name on content that is already unpacked says nothing about the log type.
    match (by_name, by_content) {
        (_, Zip | Gzip | Archive | Log(Nginx)) | (Unknown | Gzip, _) => by_content,
        _ => by_name,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use json_core::from_json;

    #[derive(Default)]
    struct Case {
        name: String,
        head: String,
        kind: Option<String>,
    }

    from_json!(Case { name, head, kind });

    #[test]
    fn agrees_with_the_browser() {
        let cases: Vec<Case> =
            json_core::parse(include_str!("../../tests/unit/logKinds.json")).unwrap();
        for Case { name, head, kind } in cases {
            let expected = match kind.as_deref() {
                Some("pm2") => Log(Pm2),
                Some("mongo") => Log(Mongo),
                Some("nginx") => Log(Nginx),
                Some(_) => Ignored,
                None => Unknown,
            };
            assert_eq!(
                file_kind(&name, head.as_bytes()),
                expected,
                "{name}: {head}"
            );
        }
    }
}
