//! JSON with columns next to it.

use crate::{ToJson, to_string};

/// A JSON text, followed by columns: numbers and texts by the thousand, which JavaScript would
/// take long to read from JSON. `src/wasm/columns.ts` reads them in the same order.
///
/// Each of them is a length in bytes and then the bytes, both padded to 8 bytes, so that
/// JavaScript can use the numbers where they are.
pub struct Columns(Vec<u8>);

/// A number of a column, in the byte order of all our targets.
pub trait Number: Copy {}
impl Number for u32 {}
impl Number for f64 {}

impl Columns {
    pub fn after(json: &impl ToJson) -> Self {
        let mut columns = Self(Vec::new());
        columns.text([to_string(json)]);
        columns
    }

    /// A column of texts, which JavaScript gets as one.
    pub fn text(&mut self, parts: impl IntoIterator<Item: AsRef<str>>) {
        self.add(|out| {
            for part in parts {
                out.extend_from_slice(part.as_ref().as_bytes());
            }
        });
    }

    pub fn numbers<T: Number>(&mut self, parts: impl IntoIterator<Item: AsRef<[T]>>) {
        self.add(|out| {
            for part in parts {
                let numbers = part.as_ref();
                // SAFETY: a `Number` has no padding, and any byte is valid.
                out.extend_from_slice(unsafe {
                    std::slice::from_raw_parts(numbers.as_ptr().cast(), size_of_val(numbers))
                });
            }
        });
    }

    fn add(&mut self, write: impl FnOnce(&mut Vec<u8>)) {
        let head = self.0.len();
        self.0.extend_from_slice(&[0; 8]);
        write(&mut self.0);
        let length = (self.0.len() - head - 8) as u32;
        self.0[head..head + 4].copy_from_slice(&length.to_le_bytes());
        self.0.resize(self.0.len().next_multiple_of(8), 0);
    }

    pub fn finish(self) -> Vec<u8> {
        self.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pads_to_eight_bytes() {
        let mut columns = Columns::after(&vec![1u32, 2]);
        columns.numbers([vec![7u32], vec![8, 9]]);
        columns.numbers::<f64>([[1.5]]);
        columns.text(["a", "\n", "é"]);
        let expected = [
            &[5, 0, 0, 0, 0, 0, 0, 0][..],
            b"[1,2]\0\0\0",
            &[12, 0, 0, 0, 0, 0, 0, 0],
            &[7, 0, 0, 0, 8, 0, 0, 0, 9, 0, 0, 0, 0, 0, 0, 0],
            &[8, 0, 0, 0, 0, 0, 0, 0],
            &1.5f64.to_le_bytes(),
            &[4, 0, 0, 0, 0, 0, 0, 0],
            "a\né\0\0\0\0".as_bytes(),
        ];
        assert_eq!(columns.finish(), expected.concat());
    }
}
