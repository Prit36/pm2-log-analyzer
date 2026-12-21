//! Fixed-capacity input staging with a zeroed readable tail.

/// Logical input capacity, in bytes.
pub const LOGICAL_CAPACITY: usize = 4 * 1024 * 1024;

/// Bytes kept readable after the logical input and always maintained as zero.
pub const ZERO_TAIL: usize = 1024;

/// Errors returned when a staged-input operation cannot fit in its current space.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StagedInputError {
    /// A read was committed beyond the space returned by [`StagedInput::read_space`].
    ReadCommitExceedsSpace { requested: usize, available: usize },
    /// More bytes were consumed than are currently logical input.
    ConsumeExceedsInput { requested: usize, available: usize },
}

/// Reusable staging storage for byte-aligned and bit-oriented input readers.
///
/// The logical input is kept in `backing[start..start + logical_len]`. The
/// bytes immediately after it are zero through the end of the readable tail.
/// Consumed prefix space is reclaimed only by [`Self::compact`].
pub struct StagedInput {
    backing: Box<[u8]>,
    start: usize,
    logical_len: usize,
}

impl StagedInput {
    /// Creates an empty staging buffer with a zeroed logical area and tail.
    pub fn new() -> Self {
        Self {
            backing: vec![0; LOGICAL_CAPACITY + ZERO_TAIL].into_boxed_slice(),
            start: 0,
            logical_len: 0,
        }
    }

    /// Returns the number of committed, unread logical bytes.
    #[inline]
    pub fn logical_len(&self) -> usize {
        self.logical_len
    }

    /// Returns the number of bytes that can currently be appended or read into.
    #[inline]
    pub fn read_space_len(&self) -> usize {
        LOGICAL_CAPACITY - self.start - self.logical_len
    }

    /// Returns only committed unread input, excluding the zero tail.
    #[inline]
    pub fn logical_input(&self) -> &[u8] {
        let end = self.start + self.logical_len;
        &self.backing[self.start..end]
    }

    /// Returns committed unread input followed by the always-zero readable tail.
    #[inline]
    pub fn padded_input(&self) -> &[u8] {
        let end = self.start + self.logical_len + ZERO_TAIL;
        &self.backing[self.start..end]
    }

    /// Returns writable space at the end of the logical input.
    ///
    /// Bytes written into this slice become logical input only after
    /// [`Self::commit_read`] is called with their count.
    pub fn read_space(&mut self) -> &mut [u8] {
        let begin = self.start + self.logical_len;
        &mut self.backing[begin..LOGICAL_CAPACITY]
    }

    /// Commits the first `count` bytes from the most recently returned read space.
    pub fn commit_read(&mut self, count: usize) -> Result<(), StagedInputError> {
        let available = self.read_space_len();
        if count > available {
            return Err(StagedInputError::ReadCommitExceedsSpace {
                requested: count,
                available,
            });
        }

        self.logical_len += count;
        self.zero_tail();
        Ok(())
    }

    /// Consumes a prefix of the committed unread logical input.
    pub fn consume_prefix(&mut self, count: usize) -> Result<(), StagedInputError> {
        if count > self.logical_len {
            return Err(StagedInputError::ConsumeExceedsInput {
                requested: count,
                available: self.logical_len,
            });
        }

        self.start += count;
        self.logical_len -= count;
        // `start + logical_len` is unchanged, so the tail range is the same one
        // `commit_read`/`compact` already zeroed. Re-filling it would rewrite
        // ZERO_TAIL bytes per consumed prefix for no observable effect.
        debug_assert!(self.tail_is_zero());
        Ok(())
    }

    /// Drops all staged input and restarts at the beginning of the backing store.
    ///
    /// Used when the same buffer is handed to the next member: only the tail
    /// after the now-empty logical area is re-zeroed, so reuse costs one
    /// `ZERO_TAIL` fill instead of a fresh multi-megabyte allocation.
    pub fn reset(&mut self) {
        self.start = 0;
        self.logical_len = 0;
        self.zero_tail();
    }

    /// Moves unread input to the beginning and reclaims consumed prefix space.
    pub fn compact(&mut self) {
        if self.start != 0 && self.logical_len != 0 {
            self.backing
                .copy_within(self.start..self.start + self.logical_len, 0);
        }
        self.start = 0;
        self.zero_tail();
    }

    fn zero_tail(&mut self) {
        let begin = self.start + self.logical_len;
        self.backing[begin..begin + ZERO_TAIL].fill(0);
    }

    fn tail_is_zero(&self) -> bool {
        let begin = self.start + self.logical_len;
        self.backing[begin..begin + ZERO_TAIL]
            .iter()
            .all(|&byte| byte == 0)
    }
}

impl Default for StagedInput {
    fn default() -> Self {
        Self::new()
    }
}
