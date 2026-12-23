//! One RAR5 member decoded by several workers that share no memory.
//!
//! Each compressed block starts at a byte boundary with its size in its
//! header, and a block that carries Huffman tables needs nothing from the
//! blocks before it to be read. So a [`SegmentDecoder`] can turn any run of
//! whole blocks that starts with tables into an operation tape, while one
//! [`SplitMember`] applies the tapes in order to the dictionary, the only part
//! that depends on all earlier output. The browser has no threads to run the
//! parallel decoder, so its workers decode a member this way.

use std::io::Write;

use super::LzDecoder;
use super::tape::{self, Block, LOOKAHEAD_BYTES, MAX_TAPE_BITS, Scan, Tables, Tape, corrupt};
use crate::error::RarResult;
use crate::hash::{Checksums, HashingWriter};
use crate::types::FileHeader;

/// Bytes of any value that must follow a segment's blocks in its buffer.
pub const SEGMENT_PADDING: usize = LOOKAHEAD_BYTES;

/// Whether a block is too long to decode apart, which bounds the tapes for any input.
pub(super) fn is_large(blocks: &[Block]) -> bool {
    blocks
        .iter()
        .any(|block| block.end - block.start > MAX_TAPE_BITS)
}

/// Decodes blocks into one tape. The first has tables, unless `tables` holds those before it.
pub(super) fn decode_run(
    input: &[u8],
    blocks: &[Block],
    extra_dist: bool,
    tables: &mut Option<Box<Tables>>,
    tape: &mut Tape,
) -> RarResult<()> {
    if is_large(blocks) {
        return Err(corrupt("RAR5 segment block is too large to decode apart"));
    }
    tape.clear();
    for block in blocks {
        let mut position = block.start;
        if block.has_tables {
            tables.get_or_insert_with(Tables::new).read(
                input,
                &mut position,
                block.end,
                extra_dist,
            )?;
        }
        let tables = tables
            .as_ref()
            .ok_or_else(|| corrupt("RAR5 block has no Huffman tables"))?;
        tape::decode(tables, input, &mut position, block.end, tape)?;
    }
    tape.finish();
    Ok(())
}

/// The blocks of one segment: whole ones that fill `input[..len]`, the first with tables.
fn scan_segment(input: &[u8], len: usize, blocks: &mut Vec<Block>) -> RarResult<()> {
    blocks.clear();
    let segment = input
        .get(..len)
        .ok_or_else(|| corrupt("RAR5 segment exceeds its buffer"))?;
    let mut at = 0;
    while at < len {
        let Scan::Block(block) = tape::scan_block(segment, at)? else {
            return Err(corrupt("RAR5 segment does not end at a block boundary"));
        };
        at = block.end.div_ceil(8);
        blocks.push(block);
    }
    if blocks.first().is_some_and(|block| !block.has_tables) {
        return Err(corrupt("RAR5 first block is missing Huffman tables"));
    }
    Ok(())
}

/// Turns segments into operation tapes. Holds no dictionary.
#[derive(Default)]
pub struct SegmentDecoder {
    blocks: Vec<Block>,
    tables: Option<Box<Tables>>,
    tape: Tape,
}

impl SegmentDecoder {
    pub fn new() -> Self {
        Self::default()
    }

    /// Decodes `input[..len]`: whole blocks of one member, the first with
    /// Huffman tables and none over 128 KiB, followed by [`SEGMENT_PADDING`]
    /// bytes. `version` is the member's unpack version.
    pub fn decode(&mut self, input: &[u8], len: usize, version: u8) -> RarResult<()> {
        let extra_dist = LzDecoder::extra_dist_for_version(version)?;
        scan_segment(input, len, &mut self.blocks)?;
        decode_run(
            input,
            &self.blocks,
            extra_dist,
            &mut self.tables,
            &mut self.tape,
        )
    }

    /// The operations of the last [`decode`](Self::decode), two words each.
    pub fn words(&self) -> &[u32] {
        self.tape.ops().as_flattened()
    }

    /// The literal bytes of the last tape, in order.
    pub fn literals(&self) -> &[u8] {
        self.tape.literals()
    }
}

/// Applies one member's segments in order and checks its size and checksum.
/// Made by [`crate::RarArchive::split_member`].
pub struct SplitMember {
    pub(crate) decoder: LzDecoder,
    member: FileHeader,
    sums: Checksums,
}

impl SplitMember {
    pub(crate) fn new(mut decoder: LzDecoder, member: FileHeader, unpacked_size: u64) -> Self {
        decoder.begin_file_decode(unpacked_size);
        let sums = Checksums::new(&member);
        Self {
            decoder,
            member,
            sums,
        }
    }

    /// Applies the next segment's tape, from [`SegmentDecoder`].
    pub fn apply<W: Write + ?Sized>(
        &mut self,
        words: &[u32],
        literals: &[u8],
        writer: &mut W,
    ) -> RarResult<()> {
        let mut writer = HashingWriter::new(writer, &mut self.sums);
        let ops = words.as_chunks().0;
        self.decoder.apply(ops, literals, &mut writer)?;
        Ok(())
    }

    /// Decodes the next segment here instead, as [`SegmentDecoder::decode`]
    /// takes it, except that blocks may be of any size.
    pub fn decode<W: Write + ?Sized>(
        &mut self,
        input: &[u8],
        len: usize,
        writer: &mut W,
    ) -> RarResult<()> {
        let mut blocks = Vec::new();
        scan_segment(input, len, &mut blocks)?;
        let mut writer = HashingWriter::new(writer, &mut self.sums);
        for block in &blocks {
            if !self.decoder.decode_block(input, block, &mut writer)? {
                break;
            }
        }
        Ok(())
    }

    /// Writes what is left and checks the checksum. Returns the bytes written
    /// for the member, like [`crate::Entry::copy_to`].
    pub(crate) fn finish<W: Write + ?Sized>(&mut self, writer: &mut W) -> RarResult<u64> {
        let mut hashing = HashingWriter::new(writer, &mut self.sums);
        self.decoder.flush_filters_and_write(&mut hashing)?;
        hashing.flush()?;
        self.sums.verify(&self.member)?;
        Ok(self.decoder.current_file_emitted)
    }
}
