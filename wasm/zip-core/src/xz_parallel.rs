//! For decoding the blocks of an xz file in several workers.

use crate::browser_archive::Blob;
use archive_core::{XzDecoder, xz};
use js_core::Function;
use json_core::to_json;
use std::io;

/// Larger blocks are better decoded in small pieces, by a single worker.
const MAX_BLOCK: u64 = 16 * 1024 * 1024;

struct Block {
    start: u64,
    size: u64,
    uncompressed: u64,
}

to_json!(snake_case Block { start, size, uncompressed });

struct Plan {
    check: u8,
    blocks: Vec<Block>,
}

to_json!(snake_case Plan { check, blocks });

js_core::export! {
    /// Lists the blocks of an xz file, or nothing if they cannot be decoded on their own.
    pub fn inspect_xz_blob(length: f64, read: Function) -> io::Result<Option<String>> {
        let blob = Blob {
            length: length as u64,
            read,
        };
        let blocks = xz::blocks(blob.length, MAX_BLOCK, |at, bytes| blob.read.read(at, bytes));
        let Some((check, blocks)) = blocks? else {
            return Ok(None);
        };
        let block = |block: &xz::Block| Block {
            start: block.start,
            size: block.length,
            uncompressed: block.size,
        };
        let blocks = blocks.iter().map(block).collect();
        Ok(Some(json_core::to_string(&Plan {
            check: check.id(),
            blocks,
        })))
    }
}

pub struct XzBlockDecoder {
    decoder: XzDecoder,
    output: Vec<u8>,
}

js_core::export! {
    impl XzBlockDecoder {
        pub fn new() -> XzBlockDecoder {
            Self {
                decoder: XzDecoder::new(),
                output: Vec::new(),
            }
        }

        /// Decodes a block of a given output size. Returns the output's address.
        pub fn decode(&mut self, input: &[u8], check: u8, size: usize) -> Result<usize, &'static str> {
            self.output.resize(size, 0);
            let check = xz::Check::new(check);
            let decoded = check.and_then(|check| {
                self.decoder
                    .decode_block(input, check, &mut self.output)
                    .ok()
            });
            match decoded {
                Some(()) => Ok(self.output.as_ptr() as usize),
                None => Err("Damaged xz block"),
            }
        }
    }
}
