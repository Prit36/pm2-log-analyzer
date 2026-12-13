//! Raw log lines kept beside the rows, so a query can be shown as it was logged: the
//! slowest one of every shape text and the slowest ones overall.

use super::{Row, ShapeEntry};
use hashbrown::{HashMap, HashSet};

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

#[derive(Default)]
pub struct Samples {
    /// By row index.
    pub lines: HashMap<u32, Box<[u8]>>,
    /// Duration by [`shape_key`].
    slowest_per_shape: HashMap<(u32, u64), u32>,
    /// Duration a query must pass to be among the slowest; 0 until enough are known.
    threshold_ms: u32,
    kept: usize,
}

impl Samples {
    /// Keeps the line of the newest row when it is a new record.
    #[inline]
    pub fn offer(&mut self, rows: &[Row], shapes: &[ShapeEntry], line: &[u8]) {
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
        if (!leads && row.duration_ms <= self.threshold_ms) || line.len() > MAX_LINE {
            return;
        }
        self.lines.insert(rows.len() as u32 - 1, line.into());
        if self.lines.len() > self.kept + SLACK {
            self.prune(rows, shapes);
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
        let mut order: Vec<u32> = self.lines.keys().copied().collect();
        order.sort_unstable_by_key(|&index| (std::cmp::Reverse(duration(index)), index));
        let mut led = HashSet::new();
        let mut keep = HashSet::new();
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
        self.kept = self.lines.len();
    }
}
