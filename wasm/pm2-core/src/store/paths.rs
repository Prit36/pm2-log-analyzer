//! Path, date, and normalize-mode interning.

use super::{Engine, PATH_CACHE_SLOTS, PathSlot};
use crate::normalize::{NormalizeMode, normalize_into};
use simd_core::HashSet;

impl Engine {
    /// Intern a raw path into the path arena; returns its id.
    #[inline(always)]
    pub(super) fn intern_path(&mut self, path: &[u8]) -> u32 {
        if let Some(id) = self.reuse_last_path(path) {
            return id;
        }
        let slot = PathSlot::new(path, self.path_off.len() as u32);
        if let Some(id) = self.probe_path_cache(&slot) {
            return id;
        }
        self.push_new_path(path, slot)
    }

    /// The last interned path, when this line repeats it (runs of equal paths).
    #[inline(always)]
    fn reuse_last_path(&self, path: &[u8]) -> Option<u32> {
        let last_id = self.last_path_id?;
        let index = last_id as usize;
        if index >= self.path_off.len() {
            return None;
        }
        let offset = self.path_off[index] as usize;
        let length = self.path_len[index] as usize;
        if path.len() == length && &self.path_bytes[offset..offset + length] == path {
            return Some(last_id);
        }
        None
    }

    /// The direct-mapped cache, then the fingerprint table.
    fn probe_path_cache(&mut self, slot: &PathSlot) -> Option<u32> {
        let cached = &mut self.path_cache[slot.hash as usize % PATH_CACHE_SLOTS];
        if cached != slot || cached.id == u32::MAX {
            *cached = *self.path_table.get(slot)?;
        }
        self.last_path_id = Some(cached.id);
        self.last_path_id
    }

    /// Append a brand-new path to the arena and both lookup structures.
    fn push_new_path(&mut self, path: &[u8], slot: PathSlot) -> u32 {
        self.path_off.push(self.path_bytes.len() as u32);
        self.path_len.push(slot.len);
        self.path_bytes.extend_from_slice(path);
        self.path_table.insert(slot);
        self.path_cache[slot.hash as usize % PATH_CACHE_SLOTS] = slot;
        self.last_path_id = Some(slot.id);
        slot.id
    }

    pub(super) fn path_slice(&self, id: usize) -> &[u8] {
        let offset = self.path_off[id] as usize;
        let length = self.path_len[id] as usize;
        &self.path_bytes[offset..offset + length]
    }

    /// Intern a date into the date table; returns its 1-based id.
    pub(super) fn intern_date(&mut self, date: [u8; 10]) -> u16 {
        match self.dates.iter().position(|&known| known == date) {
            Some(position) => (position + 1) as u16,
            None => {
                self.dates.push(date);
                self.dates.len() as u16
            }
        }
    }

    fn intern_norm_into(
        norm_bytes: &mut Vec<u8>,
        norm_off: &mut Vec<u32>,
        norm_len: &mut Vec<u16>,
        norm_table: &mut HashSet<PathSlot>,
        path: &[u8],
    ) -> u32 {
        let slot = PathSlot::new(path, norm_off.len() as u32);
        if let Some(known) = norm_table.get(&slot) {
            return known.id;
        }
        norm_off.push(norm_bytes.len() as u32);
        norm_len.push(slot.len);
        norm_bytes.extend_from_slice(path);
        norm_table.insert(slot);
        slot.id
    }

    pub fn ensure_mode(&mut self, mode: u8) {
        let mode_enum = NormalizeMode::from_u8(mode);
        let mode_index = mode_enum as usize;
        if mode_enum == NormalizeMode::Exact {
            self.mode_ready[mode_index] = true;
            return;
        }
        let done = self.path_to_norm[mode_index].len();
        if self.mode_ready[mode_index] && done == self.path_off.len() {
            return;
        }
        // Paths are only appended, so a ready mode extends with the new ones; norm ids
        // come out exactly as a full rebuild in path order would assign them.
        let first = if self.mode_ready[mode_index] {
            done
        } else {
            self.norm_bytes[mode_index].clear();
            self.norm_off[mode_index].clear();
            self.norm_len[mode_index].clear();
            self.norm_table[mode_index].clear();
            0
        };
        self.path_to_norm[mode_index].resize(self.path_off.len(), 0);
        self.build_normalized_paths(mode_enum, first);
        self.mode_ready[mode_index] = true;
    }

    /// Normalize interned paths from `first` on into the mode's arena.
    fn build_normalized_paths(&mut self, mode: NormalizeMode, first: usize) {
        let mode_index = mode as usize;
        let norm_bytes = &mut self.norm_bytes[mode_index];
        let norm_off = &mut self.norm_off[mode_index];
        let norm_len = &mut self.norm_len[mode_index];
        let norm_table = &mut self.norm_table[mode_index];
        let path_bytes = &self.path_bytes;
        let path_off = &self.path_off;
        let path_len = &self.path_len;
        let path_to_norm = &mut self.path_to_norm[mode_index];
        let mut scratch = Vec::with_capacity(256);
        for path_id in first..path_off.len() {
            let offset = path_off[path_id] as usize;
            let length = path_len[path_id] as usize;
            let normalized = normalize_into(&path_bytes[offset..offset + length], mode, &mut scratch);
            path_to_norm[path_id] = Self::intern_norm_into(
                norm_bytes,
                norm_off,
                norm_len,
                norm_table,
                normalized,
            );
        }
    }
}
