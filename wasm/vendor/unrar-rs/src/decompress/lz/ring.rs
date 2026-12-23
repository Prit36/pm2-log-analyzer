//! The memory of a dictionary, whose bytes others may read while the decoder goes on.

use std::collections::BTreeMap;
use std::ops::Deref;
use std::ptr::NonNull;
use std::sync::{Arc, Condvar, Mutex, MutexGuard};

#[cfg(not(target_family = "wasm"))]
use pool_core::block;

/// One thread needs no core for another.
#[cfg(target_family = "wasm")]
fn block<R>(wait: impl FnOnce() -> R) -> R {
    wait()
}

/// Zeroed memory that one [`Window`](super::window::Window) writes, except where a [`Span`] is.
pub(super) struct Ring {
    start: NonNull<u8>,
    len: usize,
    state: Mutex<State>,
    released: Condvar,
}

#[derive(Default)]
struct State {
    /// How many spans start at each position of the whole output.
    held: BTreeMap<u64, usize>,
    /// Where the output ends: in all, and in the ring.
    written: u64,
    position: usize,
    /// Where the ring wraps.
    size: usize,
}

// SAFETY: the window's thread writes only what no span covers, and spans only read.
unsafe impl Send for Ring {}
unsafe impl Sync for Ring {}

impl Ring {
    pub fn try_new(len: usize) -> Result<Arc<Self>, String> {
        assert!(len > 0);
        let layout = std::alloc::Layout::array::<u8>(len).map_err(|err| err.to_string())?;
        // alloc_zeroed reaches calloc/mmap for large sizes, so the OS hands
        // back lazy zero pages: memory is only committed as the window fills.
        // Window reads of never-written areas must still observe zeros.
        // SAFETY: the size is not zero.
        let start = NonNull::new(unsafe { std::alloc::alloc_zeroed(layout) })
            .ok_or_else(|| format!("allocation of {len} bytes failed"))?;
        Ok(Arc::new(Self {
            start,
            len,
            state: Mutex::default(),
            released: Condvar::new(),
        }))
    }

    pub fn start(&self) -> *mut u8 {
        self.start.as_ptr()
    }

    pub fn len(&self) -> usize {
        self.len
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap()
    }

    pub fn is_held(&self) -> bool {
        !self.lock().held.is_empty()
    }

    /// Where the first byte that a span needs is in the whole output.
    pub fn first_held(&self) -> u64 {
        self.lock().first_held()
    }

    /// Waits until no span needs a byte of the output before `total`.
    pub fn wait_until_free(&self, total: u64) {
        let state = self.lock();
        if state.first_held() < total {
            drop(state);
            block(|| {
                let state = self.lock();
                drop(
                    self.released
                        .wait_while(state, |state| state.first_held() < total),
                );
            });
        }
    }

    /// Tells where the output ends, before some of it is written out.
    pub fn set_end(&self, written: u64, position: usize, size: usize) {
        let mut state = self.lock();
        (state.written, state.position, state.size) = (written, position, size);
    }
}

impl State {
    fn first_held(&self) -> u64 {
        self.held
            .first_key_value()
            .map_or(u64::MAX, |(&total, _)| total)
    }

    fn release(&mut self, total: u64) {
        let count = self.held.get_mut(&total).expect("the span is held");
        *count -= 1;
        if *count == 0 {
            self.held.remove(&total);
        }
    }
}

impl Drop for Ring {
    fn drop(&mut self) {
        let layout = std::alloc::Layout::array::<u8>(self.len).expect("it was allocated so");
        // SAFETY: allocated in `try_new`, and spans keep the ring alive.
        unsafe { std::alloc::dealloc(self.start(), layout) };
    }
}

/// Lets a writer keep bytes of a RAR5 member without copying them, while the member decodes on.
#[derive(Clone)]
pub struct Keeper {
    extra: usize,
    ring: Arc<Mutex<Option<Arc<Ring>>>>,
}

impl Keeper {
    /// About `extra` bytes can be kept at once. If they are not dropped by other threads then,
    /// the decoder waits forever.
    pub fn new(extra: usize) -> Self {
        Self {
            extra: extra.max(MARGIN as usize * 4),
            ring: Arc::default(),
        }
    }

    pub(super) fn extra(&self) -> usize {
        self.extra
    }

    pub(super) fn set_ring(&self, ring: &Arc<Ring>) {
        *self.ring.lock().unwrap() = Some(ring.clone());
    }

    /// Keeps bytes that a writer was just given. `None` when it has to copy them, because they
    /// are not in the dictionary as they are.
    pub fn keep(&self, bytes: &[u8]) -> Option<Span> {
        let ring = self.ring.lock().unwrap().clone()?;
        let at = (bytes.as_ptr() as usize).checked_sub(ring.start() as usize)?;
        let mut state = ring.lock();
        if bytes.is_empty() || at.checked_add(bytes.len())? > state.size {
            return None;
        }
        // The slice proves that the decoder waits for the writer now, so that nothing overwrites
        // the bytes before they are held.
        let lap = if at < state.position { 0 } else { state.size };
        let total = state.written - (state.position + lap - at) as u64;
        *state.held.entry(total).or_default() += 1;
        drop(state);
        Some(Span {
            ring,
            at,
            len: bytes.len(),
            total,
        })
    }
}

/// How far ahead of the decoder kept bytes must be, as it only looks now and then.
pub(super) const MARGIN: u64 = 256 * 1024;

/// Bytes of a dictionary that stay as they are until this is dropped.
pub struct Span {
    ring: Arc<Ring>,
    at: usize,
    len: usize,
    /// Where they start in the whole output.
    total: u64,
}

impl Deref for Span {
    type Target = [u8];

    fn deref(&self) -> &[u8] {
        // SAFETY: the range is in the ring, initialized, and not written while it is held.
        unsafe { std::slice::from_raw_parts(self.ring.start().add(self.at), self.len) }
    }
}

impl Span {
    /// Cuts off the bytes from `at` on.
    pub fn split_off(&mut self, at: usize) -> Self {
        assert!(at <= self.len);
        let total = self.total + at as u64;
        *self.ring.lock().held.entry(total).or_default() += 1;
        let rest = Self {
            ring: self.ring.clone(),
            at: self.at + at,
            len: self.len - at,
            total,
        };
        self.len = at;
        rest
    }

    /// Adds the bytes that follow, unless they are elsewhere in memory.
    pub fn join(&mut self, next: Self) -> Result<(), Self> {
        let follows = Arc::ptr_eq(&self.ring, &next.ring)
            && self.at + self.len == next.at
            && self.total + self.len as u64 == next.total;
        if !follows {
            return Err(next);
        }
        self.len += next.len;
        Ok(())
    }
}

impl Drop for Span {
    fn drop(&mut self) {
        let mut state = self.ring.lock();
        let first = state.first_held();
        state.release(self.total);
        let is_first = state.first_held() != first;
        drop(state);
        if is_first {
            self.ring.released.notify_all();
        }
    }
}
