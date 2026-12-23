//! For decoding the parts of a 7z archive in several workers.

use archive_core::sevenz::{Archive, File, Method};
use json_core::to_json;
use std::io;

struct SevenBlock {
    start: u64,
    size: u64,
    unpacked: u64,
    crc: Option<u32>,
}

to_json!(snake_case SevenBlock { start, size, unpacked, crc });

struct SevenFile {
    name: String,
    size: u64,
    block: Option<usize>,
    crc: Option<u32>,
    directory: bool,
}

to_json!(snake_case SevenFile { name, size, block, crc, directory });

struct SevenIndex {
    blocks: Vec<SevenBlock>,
    files: Vec<SevenFile>,
}

to_json!(snake_case SevenIndex { blocks, files });

js_core::export! {
    /// Lists what is in an archive, from its first 32 bytes and its `tail`. Nothing if its header
    /// does not lie in the tail, or if it uses something else than LZMA2.
    pub fn inspect_sevenz(
        signature: &[u8],
        tail: &[u8],
        tail_offset: f64,
        length: f64,
    ) -> Option<String> {
        let archive = Archive::read(length as u64, |at, bytes| {
            let part = match at.checked_sub(tail_offset as u64) {
                Some(at) => tail.get(at as usize..),
                None => signature.get(at as usize..),
            };
            let part = part.and_then(|part| part.get(..bytes.len()));
            bytes.copy_from_slice(part.ok_or(io::ErrorKind::UnexpectedEof)?);
            Ok(())
        })
        .ok()?;
        let mut blocks = Vec::new();
        for folder in &archive.folders {
            let Method::Lzma2 { .. } = folder.method else {
                return None;
            };
            blocks.push(SevenBlock {
                start: folder.start,
                size: folder.packed,
                unpacked: folder.size,
                crc: folder.crc,
            });
        }
        let file = |file: File| SevenFile {
            name: file.name,
            size: file.size,
            block: file.folder,
            crc: file.crc,
            directory: file.folder.is_none(),
        };
        let files = archive.files.into_iter().map(file).collect();
        Some(json_core::to_string(&SevenIndex { blocks, files }))
    }
}

js_core::export! {
    pub fn sevenz_crc_combine(left: u32, right: u32, right_length: u32) -> u32 {
        simd_core::crc32_combine(left, right, u64::from(right_length))
    }
}
