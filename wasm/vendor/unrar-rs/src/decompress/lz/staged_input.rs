//! Compressed input, buffered with a readable tail.

use std::io::{self, Read};

use super::tape::LOOKAHEAD_BYTES;

/// Bytes the buffer holds at first.
const CAPACITY: usize = 4 * 1024 * 1024;

/// A buffer of input that whole blocks are consumed from.
#[derive(Default)]
pub struct StagedInput {
    /// The unread input is at `start..end`, with [`LOOKAHEAD_BYTES`] of any value behind it.
    buffer: Vec<u8>,
    start: usize,
    end: usize,
}

impl StagedInput {
    /// Drops what is left of the last member's input.
    pub fn reset(&mut self) {
        (self.start, self.end) = (0, 0);
    }

    /// Reads until the buffer is full, or the input ends, which it returns.
    pub fn refill(&mut self, input: &mut impl Read) -> io::Result<bool> {
        if self.buffer.is_empty() {
            self.grow(CAPACITY);
        }
        self.buffer.copy_within(self.start..self.end, 0);
        self.end -= self.start;
        self.start = 0;
        let capacity = self.buffer.len() - LOOKAHEAD_BYTES;
        while self.end < capacity {
            match input.read(&mut self.buffer[self.end..capacity]) {
                Ok(0) => return Ok(true),
                Ok(count) => self.end += count,
                Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
                Err(error) => return Err(error),
            }
        }
        Ok(false)
    }

    /// Makes room for `capacity` bytes of input.
    pub fn grow(&mut self, capacity: usize) {
        if self.buffer.is_empty() {
            // Fresh memory is zero, and only what is used of it gets touched.
            self.buffer = vec![0; capacity + LOOKAHEAD_BYTES];
        } else if self.buffer.len() < capacity + LOOKAHEAD_BYTES {
            self.buffer.resize(capacity + LOOKAHEAD_BYTES, 0);
        }
    }

    pub fn len(&self) -> usize {
        self.end - self.start
    }

    /// The input and the bytes behind it that decoding may read.
    pub fn padded_input(&self) -> &[u8] {
        &self.buffer[self.start..self.end + LOOKAHEAD_BYTES]
    }

    pub fn consume(&mut self, count: usize) {
        assert!(count <= self.end - self.start);
        self.start += count;
    }
}
