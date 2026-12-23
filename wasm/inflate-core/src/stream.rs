//! Decoding a stream from its start on, with input and output in pieces of any size.

use crate::{Bits, DIST_ROOT, Decoder, END, FAST_INPUT, LIT_ROOT, LITERAL, SLACK, SPECIAL, fast};
use simd_core::copy_match;

/// Why [`Inflater::run`] stopped.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Status {
    /// The input is used up but for a few bytes, which have to come first in the next one.
    NeedInput,
    /// The output is full.
    NeedRoom,
    /// The stream has ended.
    Done,
}

#[derive(Clone, Copy)]
enum State {
    /// Before a block's header.
    Header,
    /// Inside a stored block, of which this many bytes are left.
    Stored(usize),
    Codes {
        fixed: bool,
    },
    /// Inside a match that did not fit the output.
    Match {
        fixed: bool,
        distance: usize,
        length: usize,
    },
    Done,
}

/// More bytes than a block's header takes, with the code lengths of a dynamic block.
const HEADER_BYTES: usize = 640;
/// More bytes than a length and a distance take with their extra bits.
const MATCH_BYTES: usize = 8;

/// Decodes one raw deflate stream.
pub struct Inflater {
    decoder: Decoder,
    state: State,
    /// Whether the current block is the stream's last.
    last: bool,
    /// Bits of the next input byte that were used already.
    bit: usize,
}

impl Default for Inflater {
    fn default() -> Self {
        Self::new()
    }
}

impl Inflater {
    pub fn new() -> Self {
        Self {
            decoder: Decoder::new(),
            state: State::Header,
            last: false,
            bit: 0,
        }
    }

    /// Start over with another stream.
    pub fn reset(&mut self) {
        self.state = State::Header;
        self.last = false;
        self.bit = 0;
    }

    /// Decodes `input` into `out` from `*written` on, where the bytes before it are the
    /// stream's output so far, or the last 32 KiB of it. Returns the bytes of `input` that
    /// were used; the rest must come again. `more` tells that other input follows.
    pub fn run(
        &mut self,
        input: &[u8],
        more: bool,
        out: &mut [u8],
        written: &mut usize,
    ) -> Result<(usize, Status), ()> {
        let mut bits = Bits {
            data: input,
            pos: self.bit,
        };
        let status = self.blocks(&mut bits, more, out, written)?;
        if bits.overrun() {
            return Err(());
        }
        if status == Status::Done {
            // The last byte's other bits are padding.
            bits.pos = bits.pos.next_multiple_of(8);
        }
        self.bit = bits.pos % 8;
        Ok((bits.pos / 8, status))
    }

    fn blocks(
        &mut self,
        bits: &mut Bits,
        more: bool,
        out: &mut [u8],
        written: &mut usize,
    ) -> Result<Status, ()> {
        loop {
            match self.state {
                State::Header if self.last => self.state = State::Done,
                State::Header => {
                    if more && bits.pos / 8 + HEADER_BYTES > bits.data.len() {
                        return Ok(Status::NeedInput);
                    }
                    let header = bits.take(3);
                    self.last = header & 1 == 1;
                    self.state = match header >> 1 {
                        0 => {
                            bits.pos = bits.pos.next_multiple_of(8);
                            let lengths = bits.peek() as u32;
                            bits.pos += 32;
                            if lengths as u16 != !(lengths >> 16) as u16 {
                                return Err(());
                            }
                            State::Stored(usize::from(lengths as u16))
                        }
                        1 => State::Codes { fixed: true },
                        2 if self.decoder.read_dynamic(bits) => State::Codes { fixed: false },
                        _ => return Err(()),
                    };
                    if bits.overrun() {
                        return Err(());
                    }
                }
                State::Stored(0) => self.state = State::Header,
                State::Stored(left) => {
                    let from = &bits.data[bits.pos / 8..];
                    let to = &mut out[*written..];
                    let count = left.min(from.len()).min(to.len());
                    to[..count].copy_from_slice(&from[..count]);
                    *written += count;
                    bits.pos += count * 8;
                    self.state = State::Stored(left - count);
                    if count == 0 {
                        return match (to.is_empty(), more) {
                            (true, _) => Ok(Status::NeedRoom),
                            (false, true) => Ok(Status::NeedInput),
                            (false, false) => Err(()),
                        };
                    }
                }
                State::Codes { fixed } => {
                    if let Some(status) = self.codes(fixed, bits, more, out, written)? {
                        return Ok(status);
                    }
                }
                State::Match {
                    fixed,
                    distance,
                    length,
                } => {
                    let count = length.min(out.len() - *written);
                    for at in *written..*written + count {
                        out[at] = out[at - distance];
                    }
                    *written += count;
                    if count < length {
                        let length = length - count;
                        self.state = State::Match {
                            fixed,
                            distance,
                            length,
                        };
                        return Ok(Status::NeedRoom);
                    }
                    self.state = State::Codes { fixed };
                }
                State::Done => return Ok(Status::Done),
            }
        }
    }

    /// Decodes codes until the block ends, a match does not fit, or `Some` status.
    fn codes(
        &mut self,
        fixed: bool,
        bits: &mut Bits,
        more: bool,
        out: &mut [u8],
        written: &mut usize,
    ) -> Result<Option<Status>, ()> {
        let Decoder {
            lit,
            dist,
            fixed_lit,
            fixed_dist,
            ..
        } = &self.decoder;
        let (lit, dist) = if fixed {
            (fixed_lit, fixed_dist)
        } else {
            (lit, dist)
        };
        assert!(lit.len() >= 1 << LIT_ROOT && dist.len() >= 1 << DIST_ROOT);
        loop {
            let input_left = bits.data.len().saturating_sub(bits.pos / 8);
            if input_left > FAST_INPUT && out.len() - *written > SLACK {
                // SAFETY: just checked.
                let done = unsafe { fast(bits, lit, dist, out.as_mut_ptr(), written, out.len()) }?;
                if done {
                    self.state = State::Header;
                    return Ok(None);
                }
                continue;
            }
            if more && input_left < MATCH_BYTES {
                return Ok(Some(Status::NeedInput));
            }
            // One code at a time near the end of the input or the output.
            let start = bits.pos;
            let entry = bits.symbol(lit, LIT_ROOT);
            if entry & LITERAL != 0 {
                let Some(slot) = out.get_mut(*written) else {
                    bits.pos = start;
                    return Ok(Some(Status::NeedRoom));
                };
                *slot = (entry >> 16) as u8;
                *written += 1;
            } else if entry & SPECIAL != 0 {
                if entry & END == 0 {
                    return Err(());
                }
                self.state = State::Header;
                return Ok(None);
            } else {
                let length = bits.value(entry);
                let entry = bits.symbol(dist, DIST_ROOT);
                if entry & SPECIAL != 0 {
                    return Err(());
                }
                let distance = bits.value(entry);
                if distance > *written {
                    return Err(());
                }
                if out.len() - *written <= SLACK {
                    self.state = State::Match {
                        fixed,
                        distance,
                        length,
                    };
                    return Ok(None);
                }
                // SAFETY: distance <= written, and the match and what its copy writes past it
                // fit in SLACK.
                unsafe { copy_match(out.as_mut_ptr().add(*written), *written, distance, length) };
                *written += length;
            }
            if bits.overrun() {
                return Err(());
            }
        }
    }
}

/// Decodes the raw deflate stream at the start of `input`, whose output has to fit `out`.
/// Returns how much of both it took.
pub fn inflate(inflater: &mut Inflater, input: &[u8], out: &mut [u8]) -> Option<(usize, usize)> {
    inflater.reset();
    let mut written = 0;
    match inflater.run(input, false, out, &mut written) {
        Ok((used, Status::Done)) => Some((used, written)),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use crate::{Gunzip, Status, gunzip};
    use simd_core::crc32;

    /// 24 log lines as one dynamic block, made by zlib.
    const DEFLATED: &[u8] = &[
        0x55, 0xd0, 0xb1, 0x0d, 0xc0, 0x30, 0x08, 0x44, 0xd1, 0x9e, 0x29, 0xbc, 0x81, 0x01, 0x63,
        0x64, 0x06, 0x88, 0xb2, 0x40, 0x16, 0x48, 0x99, 0x2e, 0xfb, 0x57, 0x49, 0xe7, 0xbb, 0x12,
        0xe9, 0xe9, 0xf4, 0x85, 0xb6, 0xf3, 0xb8, 0x5a, 0xbf, 0xdf, 0xa7, 0xab, 0xd8, 0x3e, 0x4c,
        0x62, 0x1f, 0x2e, 0x45, 0x2c, 0xd1, 0xf9, 0x44, 0x38, 0x12, 0x65, 0x14, 0xca, 0xa4, 0xc9,
        0x65, 0xb4, 0xa9, 0x8a, 0xd4, 0xdc, 0xd0, 0x5a, 0x04, 0x07, 0xd0, 0xae, 0x55, 0x22, 0x76,
        0x2c, 0xd2, 0xbf, 0x8f, 0x73, 0x57, 0x51, 0xaf, 0xd3, 0xf2, 0x48, 0xfe, 0x01, 0x56, 0xb9,
        0x44, 0x50, 0x73, 0xac, 0x40, 0x3c, 0x9d, 0x96, 0x3f,
    ];

    #[test]
    fn decodes_in_pieces_of_any_size() {
        let text: String = (0..24)
            .map(|i| format!("{} GET /api/{}\n", i * i, i % 3))
            .collect();
        let mut member = b"\x1f\x8b\x08\x08\0\0\0\0\0\x03name\0".to_vec();
        member.extend(DEFLATED);
        member.extend(crc32(text.as_bytes(), 0).to_le_bytes());
        member.extend((text.len() as u32).to_le_bytes());
        let file = [&member[..], &member, b"\0\0\0"].concat();
        let want = text.repeat(2);

        let mut whole = Vec::new();
        assert!(gunzip(&file, &mut whole).is_ok() && whole == want.as_bytes());
        for cut in 0..file.len() - 3 {
            // One byte of the next member could be padding just as well.
            let whole_member = cut == member.len() || cut == member.len() + 1;
            assert_eq!(
                gunzip(&file[..cut], &mut whole).is_ok(),
                whole_member,
                "{cut}"
            );

            let (mut decoder, mut out, mut written) = (Gunzip::new(), vec![0; want.len()], 0);
            let (mut used, mut end, mut room) = (0, cut, cut.min(out.len()));
            loop {
                let more = end < file.len();
                let (count, status) = decoder
                    .run(&file[used..end], more, &mut out[..room], &mut written)
                    .unwrap();
                used += count;
                match status {
                    Status::NeedInput => end = file.len(),
                    Status::NeedRoom => room = want.len(),
                    Status::Done => break,
                }
            }
            assert!(out == want.as_bytes() && written == want.len(), "{cut}");
        }
    }
}
