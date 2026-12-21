//! Contiguous work ranges for a bounded worker batch.
//!
//! A round covers at most [`capacity`] blocks split into at most one
//! contiguous chunk per worker. Chunking is deliberate: one worker decoding a
//! contiguous run reuses its warm table/scratch state and walks the staged
//! input sequentially. The one-job-per-block alternative was measured to
//! inflate per-block symbol-decode time ~35-42% for identical work while the
//! pool showed no idle slots at chunk granularity, so finer stealing bought
//! nothing and cost locality.

/// An inclusive-exclusive range of block indices assigned together.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Batch {
    /// First block in the range.
    pub start: usize,
    /// One past the last block in the range.
    pub end: usize,
}

/// Maximum number of blocks considered in one scheduling round.
pub const fn capacity(worker_count: usize) -> usize {
    worker_count.saturating_mul(2)
}

/// Blocks one scheduling round covers: at most two per worker.
pub const fn planned_block_count(block_count: usize, worker_count: usize) -> usize {
    // `capacity(0)` is zero, so a pool with no workers plans nothing.
    let capacity = capacity(worker_count);
    if block_count < capacity {
        block_count
    } else {
        capacity
    }
}

/// Append the round's contiguous, balanced ranges to `out`.
///
/// Ranges are absolute: the first planned block is `first_block`. At most two
/// blocks are considered per worker and at most one range is produced per
/// worker, so each worker decodes one contiguous run — the shape UnRAR uses,
/// and the one that keeps per-worker table scratch and staged input reads
/// sequential. When fewer blocks are available than workers, each range holds
/// one block.
///
/// The caller owns `out` so a controller can recycle one plan buffer across
/// dispatches.
pub fn plan_batches_into(
    first_block: usize,
    block_count: usize,
    worker_count: usize,
    out: &mut Vec<Batch>,
) {
    let planned_count = planned_block_count(block_count, worker_count);
    if planned_count == 0 {
        return;
    }
    // `planned_count > 0` implies `worker_count > 0` (capacity(0) is zero).
    let batch_size =
        planned_count / worker_count + usize::from(!planned_count.is_multiple_of(worker_count));

    let mut start = 0;
    while start < planned_count {
        let end = start.saturating_add(batch_size).min(planned_count);
        out.push(Batch {
            start: first_block + start,
            end: first_block + end,
        });
        start = end;
    }
}
