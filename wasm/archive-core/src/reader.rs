//! Runs a decoder over a stream, one piece of output at a time.

use crate::{Decode, Fault, Output, Status, damaged};
use simd_core::COPY_SLACK;
use std::io::{self, BufRead, Read};

/// How much is decoded at once: little enough to stay in the cache until it is read.
const PIECE: usize = 256 * 1024;

/// Hands out a stream's bytes in runs as long as a decoder needs, without copying but where
/// a run crosses the end of the stream's own buffer.
struct Input<R> {
    stream: R,
    /// The rest of one buffer and the start of the next, while a run crosses the two.
    joined: Vec<u8>,
    /// How much of `joined` was handed out, and how much of it the stream has let go of.
    at: usize,
    taken: usize,
}

impl<R: BufRead> Input<R> {
    fn new(stream: R) -> Self {
        let joined = Vec::new();
        Self {
            stream,
            joined,
            at: 0,
            taken: 0,
        }
    }

    /// At least `wanted` bytes, or all that are left.
    fn peek(&mut self, wanted: usize) -> io::Result<&[u8]> {
        if self.joined.is_empty() {
            let bytes = self.stream.fill_buf()?.len();
            if bytes >= wanted || bytes == 0 {
                return self.stream.fill_buf();
            }
        }
        while self.joined.len() - self.at < wanted {
            let ahead = self.joined.len() - self.taken;
            let bytes = self.stream.fill_buf()?;
            let more = &bytes[ahead..];
            if more.is_empty() {
                if ahead == 0 {
                    break;
                }
                self.stream.consume(ahead);
                self.taken += ahead;
                continue;
            }
            let missing = wanted - (self.joined.len() - self.at);
            self.joined.extend(&more[..more.len().min(missing)]);
        }
        Ok(&self.joined[self.at..])
    }

    fn consume(&mut self, count: usize) {
        if self.joined.is_empty() {
            return self.stream.consume(count);
        }
        self.at += count;
        if self.at >= self.taken {
            // The rest is in the stream's buffer as well.
            self.stream.consume(self.at - self.taken);
            self.joined.clear();
            (self.at, self.taken) = (0, 0);
        } else if self.at > PIECE {
            self.joined.drain(..self.at);
            self.taken -= self.at;
            self.at = 0;
        }
    }
}

/// The decoded bytes of a stream.
pub struct Reader<R, D> {
    input: Input<R>,
    decoder: D,
    /// A ring that holds as much of the output as the decoder may copy from.
    ring: Vec<u8>,
    reach: usize,
    /// Where the next byte is read from and decoded to.
    start: usize,
    end: usize,
    /// How many bytes are still to be decoded.
    left: u64,
    status: Status,
}

impl<R: BufRead, D: Decode> Reader<R, D> {
    /// `size` is that of the output, or `u64::MAX` where only the stream itself tells.
    pub fn new(stream: R, decoder: D, size: u64) -> Self {
        Self {
            input: Input::new(stream),
            decoder,
            ring: Vec::new(),
            reach: 0,
            start: 0,
            end: 0,
            left: size,
            // A ring is needed even by a decoder that copies nothing.
            status: Status::NeedWindow(0),
        }
    }

    /// Decodes the next piece. Everything before it has been read.
    fn decode(&mut self) -> io::Result<()> {
        while self.start == self.end && self.left > 0 && self.status != Status::Done {
            if let Status::NeedWindow(reach) = self.status {
                self.reach = reach;
                // Nothing is copied from further back than the output's start.
                let ring = (reach as u64 + COPY_SLACK as u64)
                    .max((PIECE + D::HISTORY) as u64)
                    .min(self.left);
                let ring = usize::try_from(ring).map_err(|_| damaged("The window is too large"))?;
                if self.ring.len() < ring {
                    self.ring = vec![0; ring];
                }
                (self.start, self.end) = (0, 0);
            }
            if self.end == self.ring.len() {
                let kept = self.end.min(D::HISTORY);
                self.ring.copy_within(self.end - kept.., 0);
                (self.start, self.end) = (kept, kept);
            }
            let room = (self.ring.len() - self.end).min(PIECE) as u64;
            let mut output = Output {
                limit: self.end + room.min(self.left) as usize,
                at: self.end,
                bytes: &mut self.ring,
                reach: self.reach,
            };
            let wanted = match self.status {
                Status::NeedInput(wanted) => wanted,
                _ => 1,
            };
            let input = self.input.peek(wanted)?;
            let more = input.len() >= wanted;
            let (used, status) = self
                .decoder
                .run(input, more, &mut output)
                .map_err(|fault| match fault {
                    Fault::Damaged if !more => damaged("The data is damaged or cut off"),
                    fault => fault.into(),
                })?;
            self.left -= (output.at - self.end) as u64;
            self.end = output.at;
            self.status = status;
            self.input.consume(used);
        }
        Ok(())
    }
}

impl<R: BufRead, D: Decode> BufRead for Reader<R, D> {
    fn fill_buf(&mut self) -> io::Result<&[u8]> {
        self.decode()?;
        Ok(&self.ring[self.start..self.end])
    }

    fn consume(&mut self, count: usize) {
        self.start = (self.start + count).min(self.end);
    }
}

impl<R: BufRead, D: Decode> Read for Reader<R, D> {
    fn read(&mut self, bytes: &mut [u8]) -> io::Result<usize> {
        let count = self.fill_buf()?.read(bytes)?;
        self.consume(count);
        Ok(count)
    }
}
