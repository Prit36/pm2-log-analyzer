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

use super::block_reader::LOOKAHEAD_BYTES;
use super::parallel::{self, DecodedItems};
use super::{LzDecoder, huffman};
use crate::error::RarResult;
use crate::hash::{Checksums, HashingWriter};
use crate::types::FileHeader;

/// Bytes of any value that must follow a segment's blocks in its buffer.
pub const SEGMENT_PADDING: usize = LOOKAHEAD_BYTES;

/// Turns segments into operation tapes. Holds no dictionary.
#[derive(Default)]
pub struct SegmentDecoder {
    items: DecodedItems,
    code_lengths: Vec<u8>,
    padded: Vec<u8>,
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
        self.code_lengths.clear();
        self.code_lengths
            .resize(huffman::total_symbols(extra_dist), 0);
        parallel::decode_segment(
            input,
            len,
            extra_dist,
            &mut self.code_lengths,
            &mut self.items,
            &mut self.padded,
        )
    }

    /// The tape of the last [`decode`](Self::decode): one word per operation
    /// plus the words its tag adds.
    pub fn words(&self) -> &[u32] {
        self.items.words()
    }

    /// The literal bytes of the last tape, in order.
    pub fn literals(&self) -> &[u8] {
        self.items.literals()
    }
}

/// Applies one member's segments in order and checks its size and checksum.
/// Made by [`crate::RarArchive::split_member`].
pub struct SplitMember {
    pub(crate) decoder: LzDecoder,
    member: FileHeader,
    sums: Checksums,
    output_size: u64,
}

impl SplitMember {
    pub(crate) fn new(mut decoder: LzDecoder, member: FileHeader, unpacked_size: u64) -> Self {
        decoder.begin_file_decode(unpacked_size);
        let sums = Checksums::new(&member);
        Self {
            decoder,
            member,
            sums,
            output_size: 0,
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
        self.decoder
            .apply_segment(words, literals, &mut self.output_size, &mut writer)
    }

    /// Decodes the next segment here instead, as [`SegmentDecoder::decode`]
    /// takes it, except that blocks may be of any size.
    pub fn decode<W: Write + ?Sized>(
        &mut self,
        input: &[u8],
        len: usize,
        writer: &mut W,
    ) -> RarResult<()> {
        let mut writer = HashingWriter::new(writer, &mut self.sums);
        self.decoder
            .decode_segment_inline(input, len, &mut self.output_size, &mut writer)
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
