//! The xz container: streams of blocks that are compressed on their own, and an index.
//!
//! ponytail: only LZMA2 without filters, which are for executables. SHA-256 checksums, which
//! xz writes on request only, are skipped and not compared.

use crate::{Decode, Fault, Lzma2Decoder, Output, Status};
use simd_core::{crc32, crc64};

const MAGIC: &[u8; 6] = b"\xFD7zXZ\0";
/// A stream's header and footer.
const FRAME: usize = 12;
/// The largest window a file may ask for.
const MAX_WINDOW: usize = 1 << 30;

/// How a block's bytes are checked.
#[derive(Clone, Copy, PartialEq)]
pub struct Check(u8);

impl Check {
    pub fn new(id: u8) -> Option<Self> {
        matches!(id, 0 | 1 | 4 | 10).then_some(Self(id))
    }

    pub fn id(self) -> u8 {
        self.0
    }

    fn length(self) -> usize {
        match self.0 {
            0 => 0,
            1 => 4,
            4 => 8,
            _ => 32,
        }
    }

    fn update(self, sum: u64, bytes: &[u8]) -> u64 {
        match self.0 {
            1 => u64::from(crc32(bytes, sum as u32)),
            4 => crc64(bytes, sum),
            _ => 0,
        }
    }

    fn matches(self, sum: u64, stored: &[u8]) -> bool {
        match self.0 {
            1 => stored == (sum as u32).to_le_bytes(),
            4 => stored == sum.to_le_bytes(),
            _ => true,
        }
    }
}

/// `bytes` without the CRC-32 at their end, if that is right.
fn checked(bytes: &[u8]) -> Result<&[u8], ()> {
    let (rest, crc) = bytes.split_last_chunk().ok_or(())?;
    if crc32(rest, 0) == u32::from_le_bytes(*crc) {
        Ok(rest)
    } else {
        Err(())
    }
}

/// Takes a number of 7-bit groups off the start of `bytes`. `None` when they end inside it.
fn number(bytes: &mut &[u8]) -> Result<Option<u64>, ()> {
    let mut value = 0;
    for (index, &byte) in bytes.iter().enumerate() {
        if index == 9 || byte == 0 && index > 0 {
            return Err(());
        }
        value |= u64::from(byte & 0x7F) << (index * 7);
        if byte < 0x80 {
            *bytes = &bytes[index + 1..];
            return Ok(Some(value));
        }
    }
    Ok(None)
}

fn stream_check(header: &[u8; FRAME]) -> Result<Check, ()> {
    let flags = checked(&header[MAGIC.len()..])?;
    if !header.starts_with(MAGIC) || flags[0] != 0 {
        return Err(());
    }
    Check::new(flags[1]).ok_or(())
}

/// The length of the index in front of a stream's footer.
fn index_length(footer: &[u8; FRAME], check: Check) -> Result<u64, ()> {
    let (crc, rest) = footer.split_first_chunk().ok_or(())?;
    let (size, flags) = rest.split_first_chunk().ok_or(())?;
    if crc32(&rest[..6], 0) != u32::from_le_bytes(*crc) || *flags != [0, check.0, b'Y', b'Z'] {
        return Err(());
    }
    Ok((u64::from(u32::from_le_bytes(*size)) + 1) * 4)
}

struct BlockHeader {
    length: usize,
    window: usize,
    packed: Option<u64>,
    size: Option<u64>,
}

impl BlockHeader {
    fn length(first: u8) -> usize {
        (usize::from(first) + 1) * 4
    }

    fn read(bytes: &[u8]) -> Result<Self, Fault> {
        let length = Self::length(*bytes.first().ok_or(Fault::Damaged)?);
        let header = checked(bytes.get(..length).ok_or(Fault::Damaged)?)?;
        let flags = header[1];
        if flags & 0x3C != 0 {
            return Err(Fault::Damaged);
        }
        let mut rest = &header[2..];
        let mut optional = |flag| match flags & flag {
            0 => Ok(None),
            _ => number(&mut rest)?.ok_or(()).map(Some),
        };
        let (packed, size) = (optional(0x40)?, optional(0x80)?);
        // The filter is LZMA2, with one byte of properties.
        let [0x21, 1, window, padding @ ..] = rest else {
            return Err(Fault::Unsupported("an xz filter for executables"));
        };
        if padding.iter().any(|byte| *byte != 0) {
            return Err(Fault::Damaged);
        }
        let window = window_size(*window)
            .filter(|size| *size <= MAX_WINDOW)
            .ok_or(Fault::Unsupported("a dictionary over 1 GiB"))?;
        Ok(Self {
            length,
            window,
            packed,
            size,
        })
    }
}

/// LZMA2's window from its byte of properties.
pub fn window_size(property: u8) -> Option<usize> {
    match property {
        // Larger ones do not fit an address in Wasm, nor any computer's memory well.
        0..39 => Some((2 | usize::from(property & 1)) << (property / 2 + 11)),
        _ => None,
    }
}

/// What an index says of one block, or what one turned out to have.
#[derive(Clone, Copy, Default)]
struct Record {
    /// The length of its header, data and checksum, without the padding between those.
    unpadded: u64,
    size: u64,
}

impl Record {
    /// Adds a record to the checksum of those before it.
    fn sum(self, sum: u32) -> u32 {
        crc32(
            &self.size.to_le_bytes(),
            crc32(&self.unpadded.to_le_bytes(), sum),
        )
    }
}

/// Reads the index at the start of `bytes` up to its checksum, and calls `each` with every
/// record. Returns its length, or `None` where `bytes` end inside it.
fn read_index(bytes: &[u8], mut each: impl FnMut(Record)) -> Result<Option<usize>, ()> {
    let mut rest = bytes.get(1..).unwrap_or(&[]);
    let Some(count) = number(&mut rest)? else {
        return Ok(None);
    };
    for _ in 0..count {
        let (Some(unpadded), Some(size)) = (number(&mut rest)?, number(&mut rest)?) else {
            return Ok(None);
        };
        each(Record { unpadded, size });
    }
    let read = bytes.len() - rest.len();
    let length = read.next_multiple_of(4) + 4;
    let Some(index) = bytes.get(..length) else {
        return Ok(None);
    };
    if checked(index)?[read..].iter().any(|byte| *byte != 0) {
        return Err(());
    }
    Ok(Some(length))
}

enum Part {
    /// Before a stream, of which a file may hold several.
    Stream {
        first: bool,
    },
    /// Before a block or the index.
    Block,
    Data,
    /// Before a block's padding and checksum.
    Check,
    Index,
    Footer {
        index: u64,
    },
}

/// Decodes an xz file.
pub struct XzDecoder {
    data: Lzma2Decoder,
    part: Part,
    check: Check,
    header: BlockHeader,
    /// The current block's packed length, its size and the checksum so far.
    packed: u64,
    size: u64,
    sum: u64,
    /// The number and checksum of the stream's records.
    records: (u64, u32),
    /// Whether to stop after one block.
    one_block: bool,
}

impl Default for XzDecoder {
    fn default() -> Self {
        Self::new()
    }
}

impl XzDecoder {
    pub fn new() -> Self {
        Self {
            data: Lzma2Decoder::new(),
            part: Part::Stream { first: true },
            check: Check(0),
            header: BlockHeader {
                length: 0,
                window: 0,
                packed: None,
                size: None,
            },
            packed: 0,
            size: 0,
            sum: 0,
            records: (0, 0),
            one_block: false,
        }
    }

    /// Decodes the block that all of `input` is into `out`, which it has to fill.
    pub fn decode_block(
        &mut self,
        input: &[u8],
        check: Check,
        out: &mut [u8],
    ) -> Result<(), Fault> {
        self.check = check;
        self.part = Part::Block;
        self.one_block = true;
        let limit = out.len();
        let mut output = Output {
            bytes: out,
            at: 0,
            limit,
            reach: usize::MAX,
        };
        match self.run(input, false, &mut output)? {
            (used, Status::Done) if used == input.len() && output.at == limit => Ok(()),
            _ => Err(Fault::Damaged),
        }
    }
}

impl Decode for XzDecoder {
    fn run(
        &mut self,
        input: &[u8],
        more: bool,
        output: &mut Output,
    ) -> Result<(usize, Status), Fault> {
        let mut used = 0;
        loop {
            let rest = &input[used..];
            let needed = match self.part {
                Part::Stream { first } => {
                    // Streams may be padded with zeros, four at a time.
                    let padding = rest
                        .as_chunks::<4>()
                        .0
                        .iter()
                        .take_while(|four| **four == [0; 4]);
                    let padding = if first { 0 } else { padding.count() * 4 };
                    used += padding;
                    match rest[padding..].first_chunk() {
                        Some(header) => {
                            self.check = stream_check(header)?;
                            self.records = (0, 0);
                            self.part = Part::Block;
                            used += FRAME;
                            continue;
                        }
                        None if !first && !more && rest.len() == padding => {
                            return Ok((used, Status::Done));
                        }
                        None => FRAME,
                    }
                }
                Part::Block => match rest.first() {
                    Some(0) => {
                        self.part = Part::Index;
                        continue;
                    }
                    Some(&first) if rest.len() >= BlockHeader::length(first) => {
                        self.header = BlockHeader::read(rest)?;
                        used += self.header.length;
                        self.data.reset();
                        (self.packed, self.size, self.sum) = (0, 0, 0);
                        self.part = Part::Data;
                        continue;
                    }
                    Some(&first) => BlockHeader::length(first),
                    None => 1,
                },
                Part::Data => {
                    if output.reach < self.header.window {
                        return Ok((used, Status::NeedWindow(self.header.window)));
                    }
                    let start = output.at;
                    let (count, status) = self.data.run(rest, more, output)?;
                    let decoded = &output.bytes[start..output.at];
                    self.sum = self.check.update(self.sum, decoded);
                    self.size += decoded.len() as u64;
                    self.packed += count as u64;
                    used += count;
                    if status != Status::Done {
                        return Ok((used, status));
                    }
                    self.part = Part::Check;
                    continue;
                }
                Part::Check => {
                    let padding = (self.packed.wrapping_neg() % 4) as usize;
                    let length = padding + self.check.length();
                    match rest.get(..length) {
                        Some(end) => {
                            let (padding, stored) = end.split_at(padding);
                            if padding.iter().any(|byte| *byte != 0)
                                || !self.check.matches(self.sum, stored)
                                || self.header.packed.is_some_and(|size| size != self.packed)
                                || self.header.size.is_some_and(|size| size != self.size)
                            {
                                return Err(Fault::Damaged);
                            }
                            used += length;
                            if self.one_block {
                                return Ok((used, Status::Done));
                            }
                            let record = Record {
                                unpadded: (self.header.length + stored.len()) as u64 + self.packed,
                                size: self.size,
                            };
                            self.records = (self.records.0 + 1, record.sum(self.records.1));
                            self.part = Part::Block;
                            continue;
                        }
                        None => length,
                    }
                }
                Part::Index => {
                    let mut records = (0, 0);
                    match read_index(rest, |record| {
                        records = (records.0 + 1, record.sum(records.1))
                    })? {
                        Some(length) => {
                            if records != self.records {
                                return Err(Fault::Damaged);
                            }
                            used += length;
                            self.part = Part::Footer {
                                index: length as u64,
                            };
                            continue;
                        }
                        None => (rest.len() * 2).max(1024),
                    }
                }
                Part::Footer { index } => match rest.first_chunk() {
                    Some(footer) => {
                        if index_length(footer, self.check)? != index {
                            return Err(Fault::Damaged);
                        }
                        used += FRAME;
                        self.part = Part::Stream { first: false };
                        continue;
                    }
                    None => FRAME,
                },
            };
            return if more {
                Ok((used, Status::NeedInput(needed)))
            } else {
                Err(Fault::Damaged)
            };
        }
    }
}

/// Where a block of a file is and what it holds.
pub struct Block {
    pub start: u64,
    /// With the padding at its end.
    pub length: u64,
    pub size: u64,
}

/// The blocks of a file that holds a single stream, for decoding them at the same time.
/// `read` fills a buffer from an offset. `None` when the file is something else, damaged, or
/// has a block that is larger than `limit` or needs such a window: then the file has to be
/// decoded from its start on, which also tells what is wrong with it.
pub fn blocks<E>(
    length: u64,
    limit: u64,
    mut read: impl FnMut(u64, &mut [u8]) -> Result<(), E>,
) -> Result<Option<(Check, Vec<Block>)>, E> {
    /// Far more than any index of a file that fits here takes.
    const MAX_INDEX: u64 = 16 << 20;
    let frame = FRAME as u64;
    if length < 2 * frame {
        return Ok(None);
    }
    let (mut header, mut footer) = ([0; FRAME], [0; FRAME]);
    read(0, &mut header)?;
    read(length - frame, &mut footer)?;
    let Ok(check) = stream_check(&header) else {
        return Ok(None);
    };
    let index = match index_length(&footer, check) {
        Ok(index) if index <= MAX_INDEX.min(length - 2 * frame) => index,
        _ => return Ok(None),
    };
    let index_start = length - frame - index;
    let mut bytes = vec![0; index as usize];
    read(index_start, &mut bytes)?;

    let mut blocks = Vec::new();
    let mut start = Some(frame);
    let read_length = read_index(&bytes, |Record { unpadded, size }| {
        let length = unpadded
            .checked_next_multiple_of(4)
            .filter(|length| *length <= limit);
        if let (Some(at), Some(length), true) = (start, length, size <= limit) {
            blocks.push(Block {
                start: at,
                length,
                size,
            });
            start = at.checked_add(length);
        } else {
            start = None;
        }
    });
    if read_length != Ok(Some(bytes.len())) || start != Some(index_start) {
        return Ok(None);
    }
    for block in &blocks {
        let mut header = [0; 1024];
        let header = &mut header[..block.length.min(1024) as usize];
        read(block.start, header)?;
        if !BlockHeader::read(header).is_ok_and(|header| header.window as u64 <= limit) {
            return Ok(None);
        }
    }
    Ok(Some((check, blocks)))
}
