//! Lines of a log that comes in pieces.

use crate::find_byte;

/// The start of a line whose end is in a piece that did not come yet. Every other line can be
/// read where it is.
#[derive(Default)]
pub struct CutLine(Vec<u8>);

impl CutLine {
    /// Takes the end of the cut line, if there is one, from the next piece. Returns the whole line
    /// if the piece has its newline, and where in the piece the following line starts.
    pub fn complete(&mut self, piece: &[u8]) -> (Option<Vec<u8>>, usize) {
        if self.0.is_empty() {
            return (None, 0);
        }
        let newline = find_byte(piece, b'\n');
        let end = newline.unwrap_or(piece.len());
        self.0.extend_from_slice(&piece[..end]);
        match newline {
            Some(newline) => (self.end(), newline + 1),
            None => (None, end),
        }
    }

    /// Keeps what a piece has after its last newline.
    pub fn keep(&mut self, rest: &[u8]) {
        self.0.extend_from_slice(rest);
    }

    /// The last line of a log that does not end with a newline.
    pub fn end(&mut self) -> Option<Vec<u8>> {
        (!self.0.is_empty()).then(|| std::mem::take(&mut self.0))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn puts_cut_lines_together() {
        let mut cut = CutLine::default();
        assert_eq!(cut.complete(b"whole\n"), (None, 0));
        cut.keep(b"");
        assert_eq!(cut.complete(b"a\nb"), (None, 0));
        cut.keep(b"b");
        assert_eq!(cut.complete(b"cd"), (None, 2));
        cut.keep(b"");
        assert_eq!(cut.complete(b"\nnext"), (Some(b"bcd".to_vec()), 1));
        cut.keep(b"next");
        assert_eq!(cut.end(), Some(b"next".to_vec()));
        assert_eq!(cut.end(), None);
    }
}
