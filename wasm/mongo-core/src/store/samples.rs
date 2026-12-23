//! Raw log lines kept beside the rows, so a query can be shown as it was logged: the
//! slowest one of every shape text and the slowest ones overall.

use super::{Interner, Row, ShapeEntry};
use crate::parse::flag;
use simd_core::{HashMap, HashSet, hash_bytes};
use std::cmp::Reverse;
use std::collections::BinaryHeap;
use std::sync::{Arc, Mutex};

/// Lines kept for the slowest queries overall.
const SLOWEST: usize = 300;
/// Extra lines collected before the surplus is dropped.
const SLACK: usize = 200;
/// Longer lines are not kept. MongoDB cuts commands at 10 KB by default.
const MAX_LINE: usize = 64 * 1024;

fn shape_key(row: &Row, shapes: &[ShapeEntry]) -> (u32, u64) {
    let shape = &shapes[row.shape as usize];
    // The text of a cut-short command may still change, here or when shards merge.
    let key = if shape.complete {
        shape.text_key
    } else {
        shape.key
    };
    (row.namespace, key)
}

/// A line of the window being parsed, as its place in there.
struct Pending {
    row: u32,
    start: usize,
    length: usize,
}

/// The slowest queries all shards of one import found so far. A shard that knows them copies
/// only the lines that can still be kept once the shards are merged.
#[derive(Default)]
pub struct Records(Mutex<Found>);

#[derive(Default)]
struct Found {
    /// The longest durations, the shortest of them on top.
    slowest: BinaryHeap<Reverse<u32>>,
    /// Longest duration by namespace and [`shape_key`], which is the same in every shard.
    per_shape: HashMap<(u64, u64), u32>,
}

impl Records {
    /// Adds the queries of `pending` and drops the ones another shard already beats.
    fn select(
        &self,
        pending: &mut Vec<Pending>,
        rows: &[Row],
        shapes: &[ShapeEntry],
        namespaces: &Interner,
    ) {
        let key = |row: &Row| {
            let (namespace, shape) = shape_key(row, shapes);
            let namespace = namespaces.name(namespace);
            (hash_bytes(namespace.as_bytes()), shape)
        };
        let mut found = self.0.lock().unwrap();
        for line in &*pending {
            let row = &rows[line.row as usize];
            // The merge can still drop a whole command that repeats its statements.
            if row.flags & flag::WHOLE_COMMAND != 0 {
                continue;
            }
            let best = found.per_shape.entry(key(row)).or_insert(0);
            *best = row.duration_ms.max(*best);
            found.slowest.push(Reverse(row.duration_ms));
            if found.slowest.len() > SLOWEST {
                found.slowest.pop();
            }
        }
        let threshold_ms = match found.slowest.peek() {
            Some(&Reverse(shortest)) if found.slowest.len() == SLOWEST => shortest,
            _ => 0,
        };
        pending.retain(|line| {
            let row = &rows[line.row as usize];
            row.duration_ms >= threshold_ms
                || found
                    .per_shape
                    .get(&key(row))
                    .is_none_or(|&best| row.duration_ms >= best)
        });
    }
}

#[derive(Default)]
pub struct Samples {
    pub records: Option<Arc<Records>>,
    /// By row index.
    pub lines: HashMap<u32, Box<[u8]>>,
    /// Most lines lose their place to a slower one soon, so they are copied only when the
    /// window ends.
    pending: Vec<Pending>,
    /// Duration by [`shape_key`].
    slowest_per_shape: HashMap<(u32, u64), u32>,
    /// Duration a query must pass to be among the slowest; 0 until enough are known.
    threshold_ms: u32,
    kept: usize,
}

impl Samples {
    /// Keeps the line of the newest row, at `start` in the window, when it is a new record.
    #[inline]
    pub fn offer(&mut self, rows: &[Row], shapes: &[ShapeEntry], start: usize, length: usize) {
        let Some(row) = rows.last() else {
            return;
        };
        let best = self
            .slowest_per_shape
            .entry(shape_key(row, shapes))
            .or_insert(0);
        let leads = row.duration_ms > *best;
        if leads {
            *best = row.duration_ms;
        }
        if (!leads && row.duration_ms <= self.threshold_ms) || length > MAX_LINE {
            return;
        }
        self.pending.push(Pending {
            row: rows.len() as u32 - 1,
            start,
            length,
        });
        if self.lines.len() + self.pending.len() > self.kept + SLACK {
            self.prune(rows, shapes);
        }
    }

    /// Copies the lines still wanted out of the window, before it goes away.
    pub fn end_window(
        &mut self,
        window: &[u8],
        rows: &[Row],
        shapes: &[ShapeEntry],
        namespaces: &Interner,
    ) {
        if let Some(records) = &self.records {
            records.select(&mut self.pending, rows, shapes, namespaces);
        }
        for line in self.pending.drain(..) {
            let bytes = &window[line.start..line.start + line.length];
            self.lines.insert(line.row, bytes.into());
        }
    }

    /// Adds the lines of a merged engine; `places` says where each of its rows went.
    pub fn append(
        &mut self,
        lines: HashMap<u32, Box<[u8]>>,
        places: &[Option<u32>],
        rows: &[Row],
        shapes: &[ShapeEntry],
    ) {
        self.lines.extend(
            lines
                .into_iter()
                .filter_map(|(index, line)| Some((places[index as usize]?, line))),
        );
        self.prune(rows, shapes);
    }

    /// Keeps the slowest line per shape and the slowest overall.
    pub fn prune(&mut self, rows: &[Row], shapes: &[ShapeEntry]) {
        let duration = |index: u32| rows[index as usize].duration_ms;
        let pending = self.pending.iter().map(|line| line.row);
        let mut order: Vec<u32> = self.lines.keys().copied().chain(pending).collect();
        order.sort_unstable_by_key(|&index| (Reverse(duration(index)), index));
        let mut led: HashSet<_> = HashSet::default();
        let mut keep: HashSet<_> = HashSet::default();
        for (rank, &index) in order.iter().enumerate() {
            let row = &rows[index as usize];
            if led.insert(shape_key(row, shapes)) || rank < SLOWEST {
                keep.insert(index);
            }
        }
        if order.len() >= SLOWEST {
            self.threshold_ms = duration(order[SLOWEST - 1]);
        }
        self.lines.retain(|index, _| keep.contains(index));
        self.pending.retain(|line| keep.contains(&line.row));
        self.kept = self.lines.len() + self.pending.len();
    }
}
