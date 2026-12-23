//! The app's memory allocator.
//!
//! An import makes and drops millions of small blocks and many buffers of some MB. The heap of
//! Windows takes a lock or a walk for the former, and gives the latter back to the system, which
//! then has to clear every page again.
//!
//! - A small block comes from a list its thread keeps per size, which takes a few instructions.
//!   A thread that frees more than it needs passes whole lists on to the others.
//! - A large block has address space reserved behind it, so that growing it moves nothing.
//!   Freed ones wait for the next request, until [`trim`] returns them to the system.

use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::UnsafeCell;
use std::ptr::null_mut;
use std::sync::{Mutex, MutexGuard};

#[link(name = "kernel32")]
unsafe extern "system" {
    fn VirtualAlloc(address: *mut u8, size: usize, kind: u32, protection: u32) -> *mut u8;
    fn VirtualFree(address: *mut u8, size: usize, kind: u32) -> i32;
}

/// Address space without memory. Null when there is none.
fn reserve(size: usize) -> *mut u8 {
    const RESERVE: u32 = 0x2000;
    const NO_ACCESS: u32 = 1;
    // SAFETY: the system picks an address that is not in use.
    unsafe { VirtualAlloc(null_mut(), size, RESERVE, NO_ACCESS) }
}

/// Puts zeroed memory into reserved address space, where there is none yet.
fn commit(at: *mut u8, size: usize) -> bool {
    const COMMIT: u32 = 0x1000;
    const READ_WRITE: u32 = 4;
    // SAFETY: this changes nothing about memory that is in use.
    !at.is_null() && unsafe { !VirtualAlloc(at, size, COMMIT, READ_WRITE).is_null() }
}

/// Gives back memory of a block, but not its address space.
fn decommit(at: *mut u8, size: usize) {
    const DECOMMIT: u32 = 0x4000;
    // SAFETY: only called for memory that its owner gave up.
    unsafe { VirtualFree(at, size, DECOMMIT) };
}

/// Gives back a reserved block.
fn release(block: *mut u8) {
    const RELEASE: u32 = 0x8000;
    // SAFETY: only called for a block that its owner gave up.
    unsafe { VirtualFree(block, 0, RELEASE) };
}

pub struct Allocator;

/// The largest small block.
const SMALL: usize = 32 << 10;
/// Steps of 16 bytes up to 1 KB, then four sizes per doubling.
const CLASSES: usize = 64 + 5 * 4 + 1;
/// Memory a thread takes at a time to cut small blocks from.
const REGION: usize = 256 << 10;

#[inline(always)]
fn class_of(size: usize) -> usize {
    if size <= 1024 {
        size.div_ceil(16)
    } else {
        let last = size - 1;
        let log = last.ilog2() as usize;
        65 + (log - 10) * 4 + (last >> (log - 2) & 3)
    }
}

const fn class_size(class: usize) -> usize {
    if class <= 64 {
        class * 16
    } else {
        (5 + (class - 65) % 4) << (8 + (class - 65) / 4)
    }
}

/// Free blocks of one size, linked through their first words.
#[derive(Clone, Copy)]
struct List {
    first: *mut Block,
    count: u32,
}

struct Block {
    next: *mut Block,
    /// Of the first block of a shared list: the next list.
    next_list: *mut Block,
}

impl List {
    const EMPTY: Self = Self {
        first: null_mut(),
        count: 0,
    };
}

/// How many blocks a list gets before the thread starts another.
const FULL: [u32; CLASSES] = {
    let mut full = [0; CLASSES];
    let mut class = 1;
    while class < CLASSES {
        let count = (64 << 10) / class_size(class);
        full[class] = if count > 256 {
            256
        } else if count < 4 {
            4
        } else {
            count as u32
        };
        class += 1;
    }
    full
};

/// The blocks a thread keeps: per size, a list in use and maybe a full one.
struct Cache {
    lists: [[List; 2]; CLASSES],
    /// Memory that was never handed out.
    fresh: Region,
    state: State,
}

#[derive(Clone, Copy)]
struct Region {
    start: *mut u8,
    len: usize,
}

#[derive(Clone, Copy, PartialEq)]
enum State {
    New,
    Used,
    /// The thread is ending and must not keep anything.
    Over,
}

/// What threads passed on: per size, full lists, and the largest rest of a region.
struct Shared {
    lists: [Mutex<Stack>; CLASSES],
    region: Mutex<Region>,
}
struct Stack(*mut Block);
// SAFETY: free memory belongs to whoever holds it.
unsafe impl Send for Stack {}
// SAFETY: as above.
unsafe impl Send for Region {}

static SHARED: Shared = Shared {
    lists: [const { Mutex::new(Stack(null_mut())) }; CLASSES],
    region: Mutex::new(Region::EMPTY),
};

impl Region {
    const EMPTY: Self = Self {
        start: null_mut(),
        len: 0,
    };
}

thread_local! {
    static CACHE: UnsafeCell<Cache> = const {
        UnsafeCell::new(Cache { lists: [[List::EMPTY; 2]; CLASSES], fresh: Region::EMPTY, state: State::New })
    };
    /// Runs when the thread ends. The cache itself has nothing to drop, so that using it
    /// needs no check.
    static END: End = const { End };
}

struct End;

impl Drop for End {
    fn drop(&mut self) {
        // SAFETY: nothing else uses the cache meanwhile.
        CACHE.with(|cache| unsafe { (*cache.get()).end() });
    }
}

fn share(class: usize, first: *mut Block) {
    let mut lists = lock(&SHARED.lists[class]);
    // SAFETY: the caller owns the list.
    unsafe { (*first).next_list = lists.0 };
    lists.0 = first;
}

fn take_shared(class: usize) -> *mut Block {
    let mut lists = lock(&SHARED.lists[class]);
    let first = lists.0;
    if !first.is_null() {
        // SAFETY: shared lists are linked by `share`.
        lists.0 = unsafe { (*first).next_list };
    }
    first
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|error| error.into_inner())
}

impl Cache {
    #[inline(always)]
    fn allocate(&mut self, class: usize) -> *mut u8 {
        let list = &mut self.lists[class][0];
        let block = list.first;
        if block.is_null() {
            return self.refill(class);
        }
        // SAFETY: a listed block is free memory that this thread owns.
        list.first = unsafe { (*block).next };
        list.count = list.count.wrapping_sub(1);
        block.cast()
    }

    #[cold]
    #[inline(never)]
    fn refill(&mut self, class: usize) -> *mut u8 {
        if self.state == State::New {
            self.state = State::Used;
            END.with(|_| ());
        }
        let [list, spare] = &mut self.lists[class];
        *list = std::mem::replace(spare, List::EMPTY);
        if list.first.is_null() {
            // A list may have been shared by an ending thread before it was full, which only
            // makes the next one a little shorter.
            *list = List {
                first: take_shared(class),
                count: FULL[class],
            };
        }
        if !list.first.is_null() {
            return self.allocate(class);
        }
        // A few at once, which then follow each other in memory.
        let size = class_size(class);
        if self.fresh.len < size && !self.new_region(size) {
            return null_mut();
        }
        let Region { start, len } = &mut self.fresh;
        let count = (4096 / size).clamp(1, *len / size);
        let block = *start;
        let mut next = null_mut();
        for index in (1..count).rev() {
            let block = block.wrapping_add(index * size).cast::<Block>();
            // SAFETY: the region has room for them.
            unsafe { (*block).next = next };
            next = block;
        }
        self.lists[class][0] = List {
            first: next,
            count: count as u32 - 1,
        };
        *start = start.wrapping_add(count * size);
        *len -= count * size;
        block
    }

    fn new_region(&mut self, size: usize) -> bool {
        let rest = std::mem::replace(&mut *lock(&SHARED.region), Region::EMPTY);
        self.fresh = if rest.len >= size {
            rest
        } else {
            let start = reserve(REGION);
            if !commit(start, REGION) {
                return false;
            }
            Region { start, len: REGION }
        };
        true
    }

    #[inline(always)]
    fn free(&mut self, class: usize, block: *mut Block) {
        let list = &mut self.lists[class][0];
        // SAFETY: the caller gives the block up.
        unsafe { (*block).next = list.first };
        list.first = block;
        list.count = list.count.wrapping_add(1);
        if list.count >= FULL[class] {
            self.pass_on(class);
        }
    }

    #[cold]
    #[inline(never)]
    fn pass_on(&mut self, class: usize) {
        let [list, spare] = &mut self.lists[class];
        if self.state == State::Over {
            share(class, std::mem::replace(&mut list.first, null_mut()));
            // The next one calls this too.
            list.count = FULL[class];
            return;
        }
        if !spare.first.is_null() {
            share(class, spare.first);
        }
        *spare = std::mem::replace(list, List::EMPTY);
    }

    /// Passes everything on to the other threads.
    fn end(&mut self) {
        self.state = State::Over;
        for (class, lists) in self.lists.iter_mut().enumerate() {
            lists
                .iter()
                .filter(|list| !list.first.is_null())
                .for_each(|list| share(class, list.first));
            *lists = [
                List {
                    first: null_mut(),
                    count: FULL[class],
                },
                List::EMPTY,
            ];
        }
        let mut rest = lock(&SHARED.region);
        if rest.len < self.fresh.len {
            *rest = std::mem::replace(&mut self.fresh, Region::EMPTY);
        }
    }
}

/// Freed large blocks are kept up to this size in total.
const KEPT: usize = 32 << 20;

/// Large blocks have room to grow up to the limit of their tier.
const TIERS: [usize; 3] = [1 << 20, 64 << 20, 4 << 30];

fn tier_of(size: usize) -> Option<usize> {
    TIERS.iter().position(|&limit| size <= limit)
}

/// The memory a large block of `size` bytes gets: at most a quarter more.
fn large_size(size: usize) -> usize {
    let step = (1usize << (size - 1).ilog2() >> 2).max(4096);
    size.next_multiple_of(step)
}

/// Freed large blocks by tier, with their sizes.
struct Large {
    blocks: [[(*mut u8, usize); 32]; TIERS.len()],
    counts: [usize; TIERS.len()],
    /// The size of all of them.
    size: usize,
}
// SAFETY: free blocks belong to the list.
unsafe impl Send for Large {}

static LARGE: Mutex<Large> = Mutex::new(Large {
    blocks: [[(null_mut(), 0); 32]; TIERS.len()],
    counts: [0; TIERS.len()],
    size: 0,
});

fn allocate_large(size: usize, zeroed: bool) -> *mut u8 {
    let Some(tier) = tier_of(size) else {
        let block = reserve(size);
        return if commit(block, size) {
            block
        } else {
            null_mut()
        };
    };
    let needed = large_size(size);
    let mut large = lock(&LARGE);
    let count = large.counts[tier];
    // The best fit, unless it would waste a lot.
    let best = (0..count)
        .filter(|&at| (needed..=needed * 2).contains(&large.blocks[tier][at].1))
        .min_by_key(|&at| large.blocks[tier][at].1);
    if let Some(at) = best {
        let (block, had) = large.blocks[tier][at];
        large.blocks[tier][at] = large.blocks[tier][count - 1];
        large.counts[tier] = count - 1;
        large.size -= had;
        drop(large);
        if had > needed {
            decommit(block.wrapping_add(needed), had - needed);
        }
        if zeroed {
            // SAFETY: the block has at least this size.
            unsafe { block.write_bytes(0, size) };
        }
        return block;
    }
    drop(large);
    let block = reserve(TIERS[tier]);
    if commit(block, needed) {
        block
    } else {
        null_mut()
    }
}

fn free_large(block: *mut u8, size: usize) {
    if let Some(tier) = tier_of(size) {
        let size = large_size(size);
        let mut large = lock(&LARGE);
        let count = large.counts[tier];
        if count < large.blocks[tier].len() && large.size + size <= KEPT {
            large.blocks[tier][count] = (block, size);
            large.counts[tier] = count + 1;
            large.size += size;
            return;
        }
    }
    release(block);
}

/// Returns the large blocks nobody uses to the system.
pub fn trim() {
    loop {
        let mut large = lock(&LARGE);
        let Some(tier) = large.counts.iter().position(|&count| count > 0) else {
            return;
        };
        large.counts[tier] -= 1;
        let (block, size) = large.blocks[tier][large.counts[tier]];
        large.size -= size;
        drop(large);
        release(block);
    }
}

/// Whether the system's heap has to take care of the alignment.
#[inline(always)]
fn is_odd(layout: &Layout) -> bool {
    layout.align() > 16
}

// SAFETY: blocks are aligned to 16 bytes, unused by others, and as large as their class.
unsafe impl GlobalAlloc for Allocator {
    #[inline]
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        if is_odd(&layout) {
            // SAFETY: the caller's promises are the same.
            return unsafe { System.alloc(layout) };
        }
        if layout.size() > SMALL {
            return allocate_large(layout.size(), false);
        }
        let class = class_of(layout.size());
        // SAFETY: nothing else uses the cache meanwhile, since allocating calls no other code.
        CACHE.with(|cache| unsafe { (*cache.get()).allocate(class) })
    }

    #[inline]
    unsafe fn dealloc(&self, block: *mut u8, layout: Layout) {
        if is_odd(&layout) {
            // SAFETY: the caller's promises are the same.
            return unsafe { System.dealloc(block, layout) };
        }
        if layout.size() > SMALL {
            return free_large(block, layout.size());
        }
        let class = class_of(layout.size());
        // SAFETY: as above, and the caller gives the block up.
        CACHE.with(|cache| unsafe { (*cache.get()).free(class, block.cast()) });
    }

    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        if !is_odd(&layout) && layout.size() > SMALL {
            return allocate_large(layout.size(), true);
        }
        // SAFETY: the caller's promises are the same, and the block has this size.
        unsafe {
            let block = self.alloc(layout);
            if !block.is_null() {
                block.write_bytes(0, layout.size());
            }
            block
        }
    }

    unsafe fn realloc(&self, block: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        let old_size = layout.size();
        if is_odd(&layout) {
            // SAFETY: the caller's promises are the same.
            return unsafe { System.realloc(block, layout, new_size) };
        }
        if old_size > SMALL && new_size > SMALL {
            let tier = tier_of(new_size);
            if tier.is_some() && tier == tier_of(old_size) {
                let (old, new) = (large_size(old_size), large_size(new_size));
                if new > old && !commit(block.wrapping_add(old), new - old) {
                    return null_mut();
                }
                if new < old {
                    decommit(block.wrapping_add(new), old - new);
                }
                return block;
            }
        } else if old_size <= SMALL && new_size <= SMALL && class_of(old_size) == class_of(new_size)
        {
            return block;
        }
        // SAFETY: the new block is large enough, and the caller gives the old one up.
        unsafe {
            let new = self.alloc(Layout::from_size_align_unchecked(new_size, layout.align()));
            if !new.is_null() {
                new.copy_from_nonoverlapping(block, old_size.min(new_size));
                self.dealloc(block, layout);
            }
            new
        }
    }
}
