#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum LogCategory {
    Pm2,
    Mongo,
    Nginx,
    Zip,
    Gzip,
    Archive,
    Skip,
    Unknown,
}

impl json_core::ToJson for LogCategory {
    fn write(&self, json: &mut json_core::Json) {
        format!("{self:?}").to_ascii_lowercase().write(json);
    }
}

pub fn classify_name(name: &str) -> LogCategory {
    let lower = name.to_ascii_lowercase().replace('\\', "/");
    let file_name = lower.rsplit('/').next().unwrap_or(&lower);

    // Skip hidden files, system files, directories, OSX metadata
    if file_name.starts_with('.')
        || file_name.starts_with("__macosx")
        || file_name.is_empty()
        || lower.ends_with('/')
    {
        return LogCategory::Skip;
    }

    // Skip error logs — they do not contain API timing metrics
    if file_name.contains("error") {
        return LogCategory::Skip;
    }

    // Archive extensions
    if file_name.ends_with(".zip") {
        return LogCategory::Zip;
    }
    if crate::extended_archive::is_archive_name(file_name) {
        return LogCategory::Archive;
    }

    // Gzip extension check: if name before .gz classifies, note it
    let clean_name = file_name.strip_suffix(".gz").unwrap_or(file_name);

    // Mongo patterns: mongod.log*, mongodb.log*, mongo*.log*
    if clean_name.starts_with("mongod")
        || clean_name.starts_with("mongodb")
        || clean_name.starts_with("mongo.")
        || clean_name.starts_with("mongo-")
        || clean_name.starts_with("mongo_")
        || clean_name.contains("mongod.log")
        || clean_name.contains("mongodb.log")
    {
        return LogCategory::Mongo;
    }

    if clean_name.contains("nginx")
        || clean_name.starts_with("access.log")
        || clean_name.starts_with("access-")
        || clean_name.starts_with("access_")
        || clean_name.ends_with("-access.log")
        || clean_name.ends_with("_access.log")
    {
        return LogCategory::Nginx;
    }

    // API / PM2 patterns: api-out.log*, pm2*, out.log, etc.
    if clean_name.contains("api-out")
        || clean_name.contains("api_out")
        || clean_name.starts_with("api.")
        || clean_name.starts_with("api-")
        || clean_name.contains("pm2")
        || clean_name.contains("out.log")
    {
        return LogCategory::Pm2;
    }

    if file_name.ends_with(".gz") {
        return LogCategory::Gzip;
    }

    LogCategory::Unknown
}

pub fn classify_content(data: &[u8]) -> LogCategory {
    if data.len() >= 4 && &data[..4] == b"PK\x03\x04" {
        return LogCategory::Zip;
    }
    if data.len() >= 2 && &data[..2] == b"\x1f\x8b" {
        return LogCategory::Gzip;
    }
    if crate::extended_archive::is_archive_content(data) {
        return LogCategory::Archive;
    }

    let sample_len = data.len().min(4096);
    let sample = &data[..sample_len];

    if sample
        .split(|byte| *byte == b'\n')
        .any(nginx_core::is_access_line)
    {
        return LogCategory::Nginx;
    }

    // Check for Mongo JSON or legacy formats
    if sample.windows(8).any(|window| window == b"\"$date\"")
        || sample.windows(5).any(|window| window == b"\"msg\"")
        || sample.windows(5).any(|window| window == b"\"ctx\"")
        || sample
            .windows(15)
            .any(|window| window == b"[initandlisten]")
        || sample.windows(6).any(|window| window == b"[conn")
    {
        return LogCategory::Mongo;
    }

    // Check for HTTP / PM2 log lines
    if sample
        .windows(4)
        .any(|window| window == b"GET " || window == b"POST")
        || sample
            .windows(4)
            .any(|window| window == b"PUT " || window == b"HEAD")
        || sample
            .windows(7)
            .any(|window| window == b"DELETE " || window == b"OPTIONS")
        || sample.windows(6).any(|window| window == b"[cron]")
        || sample.windows(5).any(|window| window == b"[PM2]")
    {
        return LogCategory::Pm2;
    }

    LogCategory::Unknown
}

pub fn classify_file_or_entry(name: &str, sample: &[u8]) -> LogCategory {
    let name_cat = classify_name(name);
    if name_cat == LogCategory::Skip || name_cat == LogCategory::Archive {
        return name_cat;
    }
    let content_cat = classify_content(sample);
    if matches!(
        content_cat,
        LogCategory::Zip | LogCategory::Gzip | LogCategory::Archive
    ) {
        return content_cat;
    }
    if content_cat == LogCategory::Nginx {
        return content_cat;
    }
    // A `.gz` name on content that is already unpacked says nothing about the log type.
    if !matches!(name_cat, LogCategory::Unknown | LogCategory::Gzip) {
        return name_cat;
    }
    content_cat
}
