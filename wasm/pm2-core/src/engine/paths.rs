//! Distinct paths, as logged and as a normalize mode shows them.

use std::hash::{Hash, Hasher};

use request_core::{NormalizeMode, normalize_into};
use simd_core::{HashSet, hash_bytes};

/// What tells a path from others. A 96-bit fingerprint (hash, length and first bytes) passes for
/// the path itself, so a lookup never has to touch the text.
#[derive(Clone, Copy)]
struct Slot {
    hash: u64,
    id: u32,
    length: u16,
    head: u16,
}

impl Slot {
    /// Of no path.
    const EMPTY: Self = Self {
        hash: 0,
        id: u32::MAX,
        length: 0,
        head: 0,
    };

    #[inline(always)]
    fn new(path: &[u8], id: u32) -> Self {
        let byte = |index| path.get(index).copied().unwrap_or(0);
        Self {
            hash: hash_bytes(path),
            id,
            length: path.len() as u16,
            head: u16::from_le_bytes([byte(0), byte(1)]),
        }
    }
}

impl PartialEq for Slot {
    #[inline(always)]
    fn eq(&self, other: &Self) -> bool {
        self.hash == other.hash && self.length == other.length && self.head == other.head
    }
}

impl Eq for Slot {}

impl Hash for Slot {
    #[inline(always)]
    fn hash<H: Hasher>(&self, state: &mut H) {
        state.write_u64(self.hash);
    }
}

/// Distinct paths, numbered in the order they first appear.
#[derive(Default)]
pub struct Paths {
    text: Vec<u8>,
    /// Where each path ends in `text`, and the next one starts.
    ends: Vec<u32>,
    table: HashSet<Slot>,
}

impl Paths {
    pub fn len(&self) -> usize {
        self.ends.len()
    }

    #[inline(always)]
    pub fn get(&self, id: u32) -> &[u8] {
        let id = id as usize;
        let start = if id == 0 { 0 } else { self.ends[id - 1] };
        &self.text[start as usize..self.ends[id] as usize]
    }

    pub fn find(&self, path: &[u8]) -> Option<u32> {
        self.table.get(&Slot::new(path, 0)).map(|slot| slot.id)
    }

    fn intern(&mut self, path: &[u8]) -> u32 {
        let slot = Slot::new(path, self.ends.len() as u32);
        match self.table.get(&slot) {
            Some(known) => known.id,
            None => self.insert(path, slot),
        }
    }

    fn insert(&mut self, path: &[u8], slot: Slot) -> u32 {
        self.text.extend_from_slice(path);
        self.ends.push(self.text.len() as u32);
        self.table.insert(slot);
        slot.id
    }
}

const CACHE_SLOTS: usize = 8192;

/// The paths of the log lines, most of which repeat a recent one.
pub struct LoggedPaths {
    paths: Paths,
    last: Option<u32>,
    /// By hash. The fingerprint makes a hit safe.
    cache: Box<[Slot; CACHE_SLOTS]>,
}

impl Default for LoggedPaths {
    fn default() -> Self {
        let cache = vec![Slot::EMPTY; CACHE_SLOTS].into_boxed_slice();
        Self {
            paths: Paths::default(),
            last: None,
            cache: cache.try_into().unwrap_or_else(|_| unreachable!()),
        }
    }
}

impl LoggedPaths {
    pub fn all(&self) -> &Paths {
        &self.paths
    }

    #[inline(always)]
    pub fn intern(&mut self, path: &[u8]) -> u32 {
        if let Some(last) = self.last
            && self.paths.get(last) == path
        {
            return last;
        }
        let slot = Slot::new(path, self.paths.len() as u32);
        let cached = &mut self.cache[slot.hash as usize % CACHE_SLOTS];
        if *cached != slot || cached.id == Slot::EMPTY.id {
            *cached = match self.paths.table.get(&slot) {
                Some(known) => *known,
                None => {
                    self.paths.insert(path, slot);
                    slot
                }
            };
        }
        self.last = Some(cached.id);
        cached.id
    }
}

/// The logged paths as a normalize mode shows them.
#[derive(Default)]
pub struct NormalizedPaths {
    pub paths: Paths,
    /// By the id of the logged path.
    pub ids: Vec<u32>,
}

impl NormalizedPaths {
    /// Adds the paths of `logged` that came since the last call.
    pub fn extend(&mut self, logged: &Paths, mode: NormalizeMode) {
        let mut scratch = Vec::new();
        for id in self.ids.len()..logged.len() {
            let path = normalize_into(logged.get(id as u32), mode, &mut scratch);
            self.ids.push(self.paths.intern(path));
        }
    }
}
