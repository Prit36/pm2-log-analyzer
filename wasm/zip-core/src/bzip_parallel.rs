//! For decoding the blocks of a bzip2 file in several workers.

use archive_core::bzip2::{BlockDecoder, Trouble, Whole, scan};
use json_core::to_json;

/// The most bytes from a marker's first one to its last.
const MARKER: usize = 7;

struct Marker {
    bit: u64,
    end: bool,
}

to_json!(snake_case Marker { bit, end });

/// Finds what looks like the start of a block or the end of a stream, at any bit.
#[derive(Default)]
pub struct BzipScanner {
    markers: Vec<Marker>,
    /// The last bytes so far, in which a marker may start, and how many came before them.
    tail: Vec<u8>,
    before: u64,
}

js_core::export! {
    impl BzipScanner {
        pub fn new() -> BzipScanner {
            Self::default()
        }

        /// Goes on with the next bytes of the file.
        pub fn scan(&mut self, bytes: &[u8]) {
            let kept = self.tail.len();
            self.tail
                .extend_from_slice(&bytes[..bytes.len().min(MARKER - 1)]);
            for (part, before, seam) in [
                (&self.tail[..], self.before, true),
                (bytes, self.before + kept as u64, false),
            ] {
                scan(part, |bit, end| {
                    // Of the tail, only the markers that end in the new bytes are new.
                    if !seam || bit < kept * 8 && bit + 48 > kept * 8 {
                        self.markers.push(Marker {
                            bit: before * 8 + bit as u64,
                            end,
                        });
                    }
                });
            }
            if bytes.len() >= MARKER - 1 {
                self.before += (kept + bytes.len() - (MARKER - 1)) as u64;
                self.tail.clear();
                self.tail
                    .extend_from_slice(&bytes[bytes.len() - (MARKER - 1)..]);
            }
        }

        pub fn markers(&self) -> String {
            json_core::to_string(&self.markers)
        }
    }
}

pub struct BzipBlockDecoder {
    decoder: BlockDecoder,
    output: Vec<u8>,
    block: Option<Whole>,
}

js_core::export! {
    impl BzipBlockDecoder {
        pub fn new() -> BzipBlockDecoder {
            Self {
                decoder: BlockDecoder::new(),
                output: Vec::new(),
                block: None,
            }
        }

        /// Decodes the block that starts at a bit of `input`. Returns the output's address.
        pub fn decode(&mut self, input: &[u8], start_bit: usize) -> Result<usize, &'static str> {
            let block = self
                .decoder
                .decode_whole(input, start_bit, &mut self.output);
            self.block = Some(block.map_err(|trouble| match trouble {
                Trouble::Cut => "Truncated bzip2 block",
                Trouble::Damaged => "Damaged bzip2 block",
            })?);
            Ok(self.output.as_ptr() as usize)
        }

        pub fn output_len(&self) -> usize {
            self.output.len()
        }

        pub fn crc(&self) -> u32 {
            self.block.map_or(0, |block| block.crc)
        }

        pub fn end_bit(&self) -> usize {
            self.block.map_or(0, |block| block.end)
        }

        pub fn block_length(&self) -> usize {
            self.block.map_or(0, |block| block.length)
        }
    }
}
