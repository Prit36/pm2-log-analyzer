//! Checksums of a member's unpacked bytes, taken while they are written out.

use std::io::{self, Write};
use std::sync::mpsc::{Receiver, SyncSender, channel, sync_channel};
use std::thread::JoinHandle;

use crate::blake2sp::Blake2sp;
use crate::error::{RarError, RarResult};
use crate::types::{Checksum, FileHeader};

/// Members at least this large have their BLAKE2sp computed on another thread.
/// CRC32 is faster than handing the bytes over, so it always runs inline.
const WORKER_MIN_BYTES: u64 = 8 * 1024 * 1024;
const WORKER_CHUNK_BYTES: usize = 1024 * 1024;
const WORKER_CHUNKS_IN_FLIGHT: usize = 4;

/// Checksums of one member's unpacked bytes.
pub struct Checksums {
    expected: Option<Checksum>,
    crc32: u32,
    rar14: u16,
    blake2sp: Option<Blake2spStream>,
}

impl Checksums {
    pub fn new(member: &FileHeader) -> Self {
        Self {
            expected: member.checksum,
            crc32: 0,
            rar14: 0,
            blake2sp: member
                .blake2sp
                .map(|_| Blake2spStream::new(member.unpacked_size.unwrap_or(0))),
        }
    }

    /// Leaves the CRC-32 to the caller.
    pub fn skip_crc32(&mut self) {
        self.expected = self
            .expected
            .filter(|sum| !matches!(sum, Checksum::Crc32(_)));
    }

    fn update(&mut self, bytes: &[u8]) {
        match self.expected {
            Some(Checksum::Crc32(_)) => self.crc32 = simd_core::crc32(bytes, self.crc32),
            Some(Checksum::Rar14(_)) => {
                self.rar14 = crate::rar4::checksum14_update(self.rar14, bytes);
            }
            None => {}
        }
        if let Some(blake2sp) = &mut self.blake2sp {
            blake2sp.update(bytes);
        }
    }

    /// Compare with the checksums in the member's header, once every byte
    /// was written.
    pub fn verify(&mut self, member: &FileHeader) -> RarResult<()> {
        let sums = match self.expected {
            Some(Checksum::Crc32(expected)) => Some((expected, self.crc32)),
            Some(Checksum::Rar14(expected)) => Some((expected.into(), self.rar14.into())),
            None => None,
        };
        if let Some((expected, actual)) = sums
            && expected != actual
        {
            return Err(RarError::DataCrcMismatch {
                member: member.name.clone(),
                expected,
                actual,
            });
        }
        if self.blake2sp.take().map(Blake2spStream::finish) != member.blake2sp {
            return Err(RarError::Blake2Mismatch {
                member: member.name.clone(),
            });
        }
        Ok(())
    }
}

/// Passes writes on and checksums what the inner writer accepted.
pub struct HashingWriter<'a, W: Write + ?Sized> {
    inner: &'a mut W,
    sums: &'a mut Checksums,
}

impl<'a, W: Write + ?Sized> HashingWriter<'a, W> {
    pub fn new(inner: &'a mut W, sums: &'a mut Checksums) -> Self {
        Self { inner, sums }
    }
}

impl<W: Write + ?Sized> Write for HashingWriter<'_, W> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let written = self.inner.write(buf)?;
        self.sums.update(&buf[..written]);
        Ok(written)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}

enum Blake2spStream {
    Inline(Box<Blake2sp>),
    Worker {
        chunks: SyncSender<Vec<u8>>,
        spent: Receiver<Vec<u8>>,
        pending: Vec<u8>,
        thread: JoinHandle<[u8; 32]>,
    },
}

impl Blake2spStream {
    fn new(expected_len: u64) -> Self {
        if cfg!(target_family = "wasm") || expected_len < WORKER_MIN_BYTES {
            return Self::Inline(Box::new(Blake2sp::new()));
        }
        let (chunks, queue) = sync_channel::<Vec<u8>>(WORKER_CHUNKS_IN_FLIGHT);
        let (recycle, spent) = channel();
        let thread = std::thread::spawn(move || {
            let mut state = Blake2sp::new();
            for mut chunk in queue {
                state.update(&chunk);
                chunk.clear();
                // Fails only once the writer is done and needs no more buffers.
                let _ = recycle.send(chunk);
            }
            state.finalize()
        });
        Self::Worker {
            chunks,
            spent,
            pending: Vec::with_capacity(WORKER_CHUNK_BYTES),
            thread,
        }
    }

    fn update(&mut self, mut bytes: &[u8]) {
        match self {
            Self::Inline(state) => state.update(bytes),
            Self::Worker {
                chunks,
                spent,
                pending,
                ..
            } => {
                while !bytes.is_empty() {
                    let take = bytes.len().min(WORKER_CHUNK_BYTES - pending.len());
                    pending.extend_from_slice(&bytes[..take]);
                    bytes = &bytes[take..];
                    if pending.len() == WORKER_CHUNK_BYTES {
                        let next = spent
                            .try_recv()
                            .unwrap_or_else(|_| Vec::with_capacity(WORKER_CHUNK_BYTES));
                        // A dead worker is reported by `finish`.
                        let _ = chunks.send(std::mem::replace(pending, next));
                    }
                }
            }
        }
    }

    fn finish(self) -> [u8; 32] {
        match self {
            Self::Inline(state) => state.finalize(),
            Self::Worker {
                chunks,
                pending,
                thread,
                ..
            } => {
                let _ = chunks.send(pending);
                drop(chunks);
                thread.join().expect("BLAKE2sp worker panicked")
            }
        }
    }
}
