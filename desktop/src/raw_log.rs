//! Reading uncompressed logs in windows that stay in the parsing core's cache.
//!
//! Files stay mapped, but only to classify them and to find line starts. Touching every page
//! of a map costs a page fault each and keeps the whole log in the working set.

use std::fs::File;
use std::ops::Range;
use std::os::windows::fs::FileExt;
use std::path::{Path, PathBuf};

use simd_core::find_byte;

use crate::file_map::FileMap;

/// Bytes read at once. Windows keeps files in views of this size, so a read inside one of them
/// is the fastest.
const WINDOW: usize = 256 * 1024;

/// A mapped log file.
pub struct RawLog {
    map: FileMap,
    path: PathBuf,
}

impl RawLog {
    pub fn new(map: FileMap, path: impl Into<PathBuf>) -> Self {
        Self {
            map,
            path: path.into(),
        }
    }

    pub fn bytes(&self) -> LogBytes<'_> {
        LogBytes::of_file(&self.map, &self.path)
    }
}

/// One whole log, in memory or in the file its map belongs to.
#[derive(Clone, Copy)]
pub struct LogBytes<'a> {
    data: &'a [u8],
    file: Option<&'a Path>,
}

impl<'a> From<&'a [u8]> for LogBytes<'a> {
    fn from(data: &'a [u8]) -> Self {
        Self { data, file: None }
    }
}

impl<'a> LogBytes<'a> {
    /// `map` must be all of the file at `path`.
    pub fn of_file(map: &'a [u8], path: &'a Path) -> Self {
        Self {
            data: map,
            file: Some(path),
        }
    }

    pub fn len(&self) -> usize {
        self.data.len()
    }

    /// Cut the log near the ends of `plan` into ranges of whole lines.
    pub fn line_ranges(&self, plan: impl IntoIterator<Item = (usize, usize)>) -> Vec<Range<usize>> {
        let mut start = 0;
        plan.into_iter()
            .filter_map(|(_, end)| {
                // The byte before `end` tells whether a line starts exactly there.
                let from = end.saturating_sub(1).max(start);
                let end = find_byte(&self.data[from..], b'\n')
                    .map_or(self.data.len(), |at| from + at + 1);
                let range = start..end;
                start = end;
                (!range.is_empty()).then_some(range)
            })
            .collect()
    }

    /// Pass the bytes of `range` to `feed` in order, in pieces of any size.
    pub fn read(&self, range: Range<usize>, mut feed: impl FnMut(&[u8])) {
        let mut at = range.start;
        // Windows runs the reads of one handle after each other, so each range has its own.
        if let Some(file) = self.file.and_then(|path| File::open(path).ok()) {
            let mut window = vec![0; WINDOW.min(range.len())];
            while at < range.end {
                let wanted = (WINDOW - at % WINDOW).min(range.end - at).min(window.len());
                match file.seek_read(&mut window[..wanted], at as u64) {
                    Ok(read) if read > 0 => {
                        feed(&window[..read]);
                        at += read;
                    }
                    _ => break,
                }
            }
        }
        // The log is in memory, or the map has what could not be read.
        if at < range.end {
            feed(&self.data[at..range.end]);
        }
    }
}
