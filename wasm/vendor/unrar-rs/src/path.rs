//! Path sanitization for archive member names.
//!
//! Prevents path traversal attacks by stripping dangerous components
//! from file paths extracted from RAR archives.

use crate::types::{ArchiveFormat, HostOs};

pub(crate) fn sanitize_member_path(format: ArchiveFormat, host_os: HostOs, raw: &str) -> String {
    sanitize_member_path_for_target(format, host_os, raw, cfg!(windows))
}

fn sanitize_member_path_for_target(
    format: ArchiveFormat,
    host_os: HostOs,
    raw: &str,
    target_is_windows: bool,
) -> String {
    let cleaned = raw.split_once('\0').map_or(raw, |(prefix, _)| prefix);
    let converted = match format {
        ArchiveFormat::Rar5 if target_is_windows || matches!(host_os, HostOs::Windows) => {
            cleaned.replace('\\', "_")
        }
        ArchiveFormat::Rar5 => cleaned.to_string(),
        ArchiveFormat::Rar4 | ArchiveFormat::Rar14 => cleaned.replace('\\', "/"),
    };

    let start = convert_path_start(&converted, target_is_windows);
    let mut sanitized = converted[start..].to_string();
    if target_is_windows {
        sanitized = sanitized.replace(':', "_");
        sanitized = make_windows_member_name_compatible(&sanitized);
    }
    sanitized
}

fn make_windows_member_name_compatible(path: &str) -> String {
    let mut converted = String::with_capacity(path.len());
    for (idx, component) in path.split('/').enumerate() {
        if idx != 0 {
            converted.push('/');
        }
        converted.push_str(&make_windows_component_compatible(component));
    }
    converted
}

fn make_windows_component_compatible(component: &str) -> String {
    let mut converted: String = component
        .chars()
        .map(|ch| {
            if ch < '\u{20}' || matches!(ch, '?' | '*' | '<' | '>' | '|' | '"' | ':') {
                '_'
            } else {
                ch
            }
        })
        .collect();

    if !matches!(converted.as_str(), "." | "..")
        && converted.ends_with(['.', ' '])
        && let Some((idx, _)) = converted.char_indices().next_back()
    {
        converted.replace_range(idx.., "_");
    }

    if windows_reserved_device_component(&converted) {
        converted.insert(0, '_');
    }

    converted
}

fn windows_reserved_device_component(component: &str) -> bool {
    let upper = component.to_ascii_uppercase();
    matches!(upper.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || upper.len() == 4
            && (upper.starts_with("COM") || upper.starts_with("LPT"))
            && upper.as_bytes()[3].is_ascii_digit()
}

fn convert_path_start(path: &str, strip_drive_specs: bool) -> usize {
    let bytes = path.as_bytes();
    let mut dest_pos = 0usize;

    // If a path contains /../ or ends with /.., keep only the suffix after the
    // last such traversal sequence.
    for i in 0..bytes.len() {
        if bytes[i] == b'/'
            && i + 2 < bytes.len()
            && bytes[i + 1] == b'.'
            && bytes[i + 2] == b'.'
            && (i + 3 == bytes.len() || bytes[i + 3] == b'/')
        {
            dest_pos = if i + 3 == bytes.len() { i + 3 } else { i + 4 };
        }
    }

    // Then repeatedly strip leading drive specs, UNC roots, and dot/slash
    // prefixes from that suffix.
    while dest_pos < bytes.len() {
        let mut i = dest_pos;

        if strip_drive_specs && i + 1 < bytes.len() && bytes[i + 1] == b':' {
            i += 2;
        }

        if i + 1 < bytes.len() && bytes[i] == b'/' && bytes[i + 1] == b'/' {
            let mut slash_count = 0u32;
            for (j, byte) in bytes.iter().enumerate().skip(i + 2) {
                if *byte == b'/' {
                    slash_count += 1;
                    if slash_count == 2 {
                        i = j + 1;
                        break;
                    }
                }
            }
        }

        for (j, byte) in bytes.iter().enumerate().skip(i) {
            if *byte == b'/' {
                i = j + 1;
            } else if *byte != b'.' {
                break;
            }
        }

        if i == dest_pos {
            break;
        }
        dest_pos = i;
    }

    dest_pos
}
