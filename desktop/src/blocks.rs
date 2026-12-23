//! Archives made of blocks that do not depend on each other, decoded on many threads and
//! read in order.

use std::collections::VecDeque;
use std::io::{self, BufRead, Read};
use std::sync::{Arc, Mutex};

use archive_core::bzip2::{self, BlockDecoder};
use archive_core::{decode_lzma2, lzma2_parts, xz, Reader, XzDecoder};
use pool_core::Scope;

/// The most memory for the decoded blocks of all archives that are read at once. 7-Zip makes
/// blocks of 128 MiB, xz ones of 24 MiB.
const LZMA2_MEMORY: usize = 768 * 1024 * 1024;
const XZ_MEMORY: usize = 96 * 1024 * 1024;
/// More threads than this compete for the processor's cache and gain nothing.
const BZIP2_THREADS: usize = 6;

/// Where a job leaves the output and what it returned.
type Finished<Outcome> = Arc<Mutex<Option<(Vec<u8>, Outcome)>>>;

/// Reads the decoded `blocks`.
struct InOrder<'p, 's, Blocks: Iterator, Worker, Outcome, Accept> {
    scope: &'p Scope<'s>,
    blocks: Blocks,
    decode: fn(&mut Worker, Blocks::Item, &mut Vec<u8>) -> Outcome,
    /// Tells whether a block's output is a part of the whole.
    accept: Accept,
    /// How many blocks may be decoded before they are read.
    ahead: usize,
    started: VecDeque<Finished<Outcome>>,
    /// Those that are not used right now.
    workers: Arc<Mutex<Vec<Worker>>>,
    outputs: Vec<Vec<u8>>,
    /// The block that is read, and how far.
    current: Vec<u8>,
    at: usize,
}

impl<'p, 's, Blocks, Worker, Outcome, Accept> InOrder<'p, 's, Blocks, Worker, Outcome, Accept>
where
    Blocks: Iterator<Item: Send + 's>,
    Worker: Default + Send + 's,
    Outcome: Send + 's,
    Accept: FnMut(Outcome) -> io::Result<bool>,
{
    fn new(
        scope: &'p Scope<'s>,
        blocks: Blocks,
        ahead: usize,
        decode: fn(&mut Worker, Blocks::Item, &mut Vec<u8>) -> Outcome,
        accept: Accept,
    ) -> Self {
        Self {
            scope,
            blocks,
            decode,
            accept,
            ahead,
            started: VecDeque::new(),
            workers: Arc::default(),
            outputs: Vec::new(),
            current: Vec::new(),
            at: 0,
        }
    }

    fn start_blocks(&mut self) {
        while self.started.len() < self.ahead {
            let Some(block) = self.blocks.next() else {
                return;
            };
            let decode = self.decode;
            let workers = self.workers.clone();
            let mut output = self.outputs.pop().unwrap_or_default();
            let finished = Finished::default();
            self.started.push_back(finished.clone());
            self.scope.spawn(move |_| {
                let worker = workers.lock().unwrap().pop();
                let mut worker = worker.unwrap_or_default();
                let outcome = decode(&mut worker, block, &mut output);
                workers.lock().unwrap().push(worker);
                *finished.lock().unwrap() = Some((output, outcome));
            });
        }
    }
}

impl<'s, Blocks, Worker, Outcome, Accept> BufRead
    for InOrder<'_, 's, Blocks, Worker, Outcome, Accept>
where
    Blocks: Iterator<Item: Send + 's>,
    Worker: Default + Send + 's,
    Outcome: Send + 's,
    Accept: FnMut(Outcome) -> io::Result<bool>,
{
    fn fill_buf(&mut self) -> io::Result<&[u8]> {
        while self.at == self.current.len() {
            self.outputs.push(std::mem::take(&mut self.current));
            self.at = 0;
            self.start_blocks();
            let Some(next) = self.started.pop_front() else {
                break;
            };
            self.scope.help_until(|| next.lock().unwrap().is_some());
            let (output, outcome) = next.lock().unwrap().take().expect("the block is decoded");
            self.current = output;
            if !(self.accept)(outcome)? {
                self.at = self.current.len();
            }
        }
        Ok(&self.current[self.at..])
    }

    fn consume(&mut self, count: usize) {
        self.at += count;
    }
}

impl<'s, Blocks, Worker, Outcome, Accept> Read for InOrder<'_, 's, Blocks, Worker, Outcome, Accept>
where
    Blocks: Iterator<Item: Send + 's>,
    Worker: Default + Send + 's,
    Outcome: Send + 's,
    Accept: FnMut(Outcome) -> io::Result<bool>,
{
    fn read(&mut self, bytes: &mut [u8]) -> io::Result<usize> {
        let count = self.fill_buf()?.read(bytes)?;
        self.consume(count);
        Ok(count)
    }
}

/// How many blocks of `size` to decode ahead of the one that is read, with `threads` of all
/// threads and as much of the `memory` for this archive.
fn blocks_ahead(threads: usize, memory: usize, size: usize) -> usize {
    let memory = memory / pool_core::threads() * threads;
    (memory / size.max(1)).saturating_sub(1).min(threads)
}

/// Decodes a bzip2 file.
pub fn bzip2<'p, 's>(
    scope: &'p Scope<'s>,
    data: &'s [u8],
    threads: usize,
) -> io::Result<impl BufRead + use<'p, 's>> {
    const PIECE: usize = 1024 * 1024;
    // Looking for the blocks takes little time next to decoding them.
    let blocks = (0..data.len()).step_by(PIECE).flat_map(move |start| {
        // The last number that starts in a piece may end six bytes after it.
        let piece = &data[start..data.len().min(start + PIECE + 6)];
        let mut found = Vec::new();
        bzip2::scan(piece, |bit, is_end| {
            if !is_end && bit < PIECE * 8 {
                found.push((data, start * 8 + bit));
            }
        });
        found
    });
    let mut sequence = bzip2::Sequence::new(data)?;
    Ok(InOrder::new(
        scope,
        blocks.map(Some).chain([None]),
        threads.min(BZIP2_THREADS),
        |decoder: &mut BlockDecoder, block, output| {
            block.map(|(data, start)| (start, decoder.decode_whole(data, start, output)))
        },
        move |outcome| match outcome {
            Some((start, block)) => Ok(sequence.accept(start, block)?),
            None if sequence.is_complete() => Ok(false),
            None => Err(archive_core::Fault::Damaged.into()),
        },
    ))
}

/// Decodes an xz file.
pub fn xz<'p, 's: 'p>(
    scope: &'p Scope<'s>,
    data: &'s [u8],
    threads: usize,
) -> Box<dyn BufRead + 'p> {
    let read = |at: u64, bytes: &mut [u8]| -> Result<(), std::convert::Infallible> {
        let at = at as usize;
        bytes.copy_from_slice(&data[at..at + bytes.len()]);
        Ok(())
    };
    let Ok(blocks) = xz::blocks(data.len() as u64, (XZ_MEMORY / 2) as u64, read);
    if let Some((check, blocks)) = blocks {
        let size = blocks
            .iter()
            .map(|block| block.size as usize)
            .max()
            .unwrap_or(0);
        let ahead = blocks_ahead(threads, XZ_MEMORY, size);
        if ahead > 0 && blocks.len() > 1 {
            let blocks = blocks.into_iter().map(move |block| {
                let start = block.start as usize;
                (
                    &data[start..start + block.length as usize],
                    check,
                    block.size as usize,
                )
            });
            return Box::new(InOrder::new(
                scope,
                blocks,
                ahead,
                |decoder: &mut XzDecoder, (input, check, size), output| {
                    output.resize(size, 0);
                    decoder.decode_block(input, check, output)
                },
                |outcome| Ok(outcome.map(|()| true)?),
            ));
        }
    }
    Box::new(Reader::new(data, XzDecoder::new(), u64::MAX))
}

/// Decodes an LZMA2 stream; `None` when it does not consist of parts that fit the memory.
pub fn lzma2<'p, 's: 'p>(
    scope: &'p Scope<'s>,
    data: &'s [u8],
    threads: usize,
) -> Option<Box<dyn BufRead + 'p>> {
    let parts = lzma2_parts(data)?;
    let ahead = blocks_ahead(
        threads,
        LZMA2_MEMORY,
        parts.iter().map(|(_, size)| *size).max()?,
    );
    if ahead == 0 || parts.len() < 2 {
        return None;
    }
    Some(Box::new(InOrder::new(
        scope,
        parts.into_iter(),
        ahead,
        |(): &mut (), (input, size), output| {
            output.resize(size, 0);
            decode_lzma2(input, output)
        },
        |outcome| Ok(outcome.map(|()| true)?),
    )))
}
