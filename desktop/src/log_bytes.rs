//! Reading uncompressed logs in windows that stay in the parsing core's cache.
//!
//! Files stay mapped, but only to classify them and to find line starts. Touching every page
//! of a map costs a page fault each and keeps the whole log in the working set.

use std::fs::File;
use std::ops::Range;
use std::os::windows::fs::FileExt;
use std::path::Path;

use simd_core::find_byte;

/// Bytes read at once. Windows keeps files in views of this size, so a read inside one of them
/// is the fastest.
const WINDOW: usize = 256 * 1024;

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

    /// Cut the log into ranges of whole lines, each of about `size` bytes.
    pub fn parts(&self, size: usize) -> Vec<Range<usize>> {
        let mut parts = Vec::new();
        let mut start = 0;
        for end in (size..).step_by(size) {
            if start >= self.data.len() {
                break;
            }
            // The byte before `end` tells whether a line starts exactly there.
            let from = (end - 1).max(start);
            let rest = self.data.get(from..).unwrap_or_default();
            let end = find_byte(rest, b'\n').map_or(self.data.len(), |at| from + at + 1);
            parts.push(start..end);
            start = end;
        }
        parts
    }

    /// `parts` for one engine each: small logs are not worth several.
    pub fn shards(&self) -> Vec<Range<usize>> {
        const SMALL: usize = 8 * 1024 * 1024;
        const SHARD: usize = 16 * 1024 * 1024;
        const MOST: usize = 16;
        let count = match self.len() {
            ..=SMALL => 1,
            len => len.div_ceil(SHARD).min(pool_core::threads().min(MOST)),
        };
        self.parts(self.len().div_ceil(count).max(1))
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
