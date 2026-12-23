//! Writes worksheet rows as XML straight into a small deflate window, so a sheet's XML
//! (tens of MB) never exists as a whole: JS feeds row batches and drains compressed bytes.

mod deflate;

use deflate::{Deflater, SLACK};
use json_core::{ROOM, put_float, put_integer};
use simd_core::find_byte;

const CHUNK: usize = 64 * 1024;
/// More than the markup and number of any cell but a choice, or a row's opening tag.
const CELL_MARKUP: usize = 192;
/// Cells written before they are compressed. Reading bytes back while they are still in the
/// CPU's store buffer is slow, so compressing each row right away takes longer.
const PENDING_CELLS: usize = 1024;

/// A short XML fragment, copied as one fixed-size block.
#[derive(Clone, Copy)]
struct Fragment {
    bytes: [u8; 64],
    len: usize,
}

impl Fragment {
    fn new(text: &str) -> Fragment {
        let mut bytes = [0; 64];
        bytes[..text.len()].copy_from_slice(text.as_bytes());
        Fragment {
            bytes,
            len: text.len(),
        }
    }

    #[inline(always)]
    fn number(number: u32) -> Fragment {
        let mut bytes = [0; 64];
        let len = put_integer(bytes.first_chunk_mut().unwrap(), i64::from(number));
        Fragment { bytes, len }
    }

    #[inline(always)]
    fn put(&self, xml: &mut Deflater) {
        if self.len <= 16 {
            xml.put::<16>(self.bytes.first_chunk().unwrap(), self.len);
        } else {
            xml.put(&self.bytes, self.len);
        }
    }
}

enum Kind {
    Number(Fragment),
    /// Inline string; the second fragment keeps leading and trailing whitespace.
    Text(Fragment, Fragment),
    /// One of a few fixed cells, picked by index.
    Choice(Vec<Choice>),
}

struct Choice {
    /// The cell's markup and text, and then `SLACK` bytes.
    cell: Vec<u8>,
    len: usize,
    /// Where it was last written.
    last: u32,
}

struct Column {
    /// `<c r="D`, completed by the row number.
    open: Fragment,
    kind: Kind,
    /// This column's last cell.
    above: Cell,
}

/// Where the parts of a cell, or of a row's opening tag, were written, and the parts of the
/// cells above and to the left that they repeat (`_from`).
#[derive(Clone, Copy, Default)]
struct Cell {
    /// Closing markup of the cell before.
    tail: u32,
    tail_from: u32,
    row_number: u32,
    row_number_from: u32,
    attributes: u32,
    attributes_from: u32,
    value: u32,
    end: u32,
    content: Content,
}

#[derive(Clone, Copy, Default)]
enum Content {
    /// Nothing that can repeat by itself.
    #[default]
    Markup,
    Text,
    Number {
        value: f64,
        /// An earlier cell with this number.
        from: Option<u32>,
    },
}

pub struct XlsxWriter {
    xml: Deflater,
    crc: u32,
    size: u32,
    input: Vec<u8>,
    columns: Vec<Column>,
    /// The last row's opening tag.
    row_above: Cell,
    /// Cells written but not compressed yet.
    cells: Vec<Cell>,
    has_height: bool,
    row: u32,
}

js_core::export! {
    impl XlsxWriter {
        #[allow(clippy::new_without_default)]
        pub fn new() -> XlsxWriter {
            XlsxWriter {
                xml: Deflater::new(),
                crc: 0,
                size: 0,
                input: Vec::new(),
                columns: Vec::new(),
                row_above: Cell::default(),
                cells: Vec::new(),
                has_height: false,
                row: 0,
            }
        }

        /// Pointer where JS writes up to `len` bytes for `write` or `write_rows`.
        pub fn input_ptr(&mut self, len: usize) -> usize {
            if self.input.len() < len + SLACK {
                self.input.resize(len + SLACK, 0);
            }
            self.input.as_mut_ptr() as usize
        }

        /// Appends the first `len` input bytes to the entry as they are.
        pub fn write(&mut self, len: usize) {
            for part in self.input[..len].chunks(CHUNK) {
                let start = self.xml.position();
                self.xml.reserve(part.len());
                self.xml.extend(part);
                self.xml.search(start, self.xml.position());
                self.xml.end_if_full();
            }
        }

        /// Starts a block of rows at `first_row`; columns are added next, left to right from A.
        pub fn begin_rows(&mut self, first_row: u32, has_height: bool) {
            self.columns.clear();
            self.row = first_row;
            self.has_height = has_height;
        }

        pub fn number_column(&mut self, style: u32) {
            self.push_column(Kind::Number(Fragment::new(&format!(
                "\"{}><v>",
                style_attr(style)
            ))));
        }

        pub fn text_column(&mut self, style: u32) {
            let style = style_attr(style);
            self.push_column(Kind::Text(
                Fragment::new(&format!("\"{style} t=\"inlineStr\"><is><t>")),
                Fragment::new(&format!(
                    "\"{style} t=\"inlineStr\"><is><t xml:space=\"preserve\">"
                )),
            ));
        }

        /// A column of repeated values: each row holds an index into the choices.
        pub fn choice_column(&mut self) {
            self.push_column(Kind::Choice(Vec::new()));
        }

        /// Adds a choice to the column at `index`.
        pub fn add_choice(&mut self, index: usize, text: &str, style: u32) {
            let mut cell = format!("\"{} t=\"inlineStr\"><is><t>", style_attr(style)).into_bytes();
            escape(text.as_bytes(), |xml, len| {
                cell.extend_from_slice(&xml[..len])
            });
            cell.extend_from_slice(b"</t></is></c>");
            if let Some(Column {
                kind: Kind::Choice(choices),
                ..
            }) = self.columns.get_mut(index)
            {
                let len = cell.len();
                cell.resize(len + SLACK, 0);
                choices.push(Choice { cell, len, last: 0 });
            }
        }

        /// Writes `count` rows from the input: one little-endian f64 per row height, number and
        /// choice cell in row order (NaN leaves the cell blank), then every text cell in row
        /// order, each ended by a NUL.
        pub fn write_rows(&mut self, count: usize, text_len: usize) {
            let per_row = usize::from(self.has_height)
                + self
                    .columns
                    .iter()
                    .filter(|column| !matches!(column.kind, Kind::Text(..)))
                    .count();
            let (cells, text) = self.input.split_at(count * per_row * 8);
            let mut cells = cells.as_chunks().0.iter().copied().map(f64::from_le_bytes);
            let mut text = &text[..text_len + SLACK];
            let xml = &mut self.xml;

            for _ in 0..count {
                let row_number = Fragment::number(self.row);
                xml.reserve(CELL_MARKUP);
                let mut row = Cell {
                    tail: self.row_above.end,
                    tail_from: self.row_above.tail,
                    attributes_from: self.row_above.attributes,
                    ..Cell::default()
                };
                xml.put(b"<row r=\"", 8);
                row.row_number = xml.position();
                row_number.put(xml);
                row.attributes = xml.position();
                if self.has_height {
                    xml.put(b"\" ht=\"", 6);
                    put_number(xml, cells.next().unwrap());
                    xml.put(b"\" customHeight=\"1", 17);
                }
                xml.put(b"\">", 2);

                let first_cell = self.cells.len();
                self.cells.push(row);
                let mut row_number_from = row.row_number;
                // Where the markup before the next cell starts.
                let mut tail = row.attributes;
                for column in &mut self.columns {
                    xml.reserve(CELL_MARKUP);
                    let above = column.above;
                    let mut cell = Cell {
                        tail,
                        tail_from: above.tail,
                        row_number_from,
                        attributes_from: above.attributes,
                        ..Cell::default()
                    };
                    let open = |xml: &mut Deflater, cell: &mut Cell| {
                        column.open.put(xml);
                        cell.row_number = xml.position();
                        row_number.put(xml);
                        cell.attributes = xml.position();
                    };
                    match &mut column.kind {
                        Kind::Number(attributes) => {
                            let value = cells.next().unwrap();
                            if !value.is_finite() {
                                continue;
                            }
                            open(xml, &mut cell);
                            attributes.put(xml);
                            cell.value = xml.position();
                            // Copying an equal number is faster than formatting it again.
                            let same = self.cells[first_cell..]
                                .iter()
                                .rev()
                                .chain([&above])
                                .find(|other| {
                                    matches!(other.content, Content::Number { value: v, .. } if v == value)
                                        && xml.in_reach(other.value)
                                });
                            if let Some(same) = same {
                                xml.repeat(same.value, same.end.wrapping_sub(same.value) as usize);
                            } else {
                                put_number(xml, value);
                            }
                            cell.end = xml.position();
                            cell.content = Content::Number {
                                value,
                                from: same.map(|same| same.value),
                            };
                            xml.put(b"</v></c>", 8);
                        }
                        Kind::Choice(choices) => {
                            open(xml, &mut cell);
                            let choice = &mut choices[cells.next().unwrap() as usize];
                            cell.attributes_from = std::mem::replace(&mut choice.last, cell.attributes);
                            xml.reserve(choice.len);
                            xml.extend_padded(&choice.cell, choice.len);
                            cell.value = xml.position();
                            cell.end = cell.value;
                        }
                        Kind::Text(plain, preserve) => {
                            let end = find_byte(text, 0).unwrap();
                            let (value, padded) = (&text[..end], text);
                            text = &text[end + 1..];
                            if value.is_empty() {
                                continue;
                            }
                            open(xml, &mut cell);
                            if value[0] <= b' ' || value[end - 1] <= b' ' {
                                preserve.put(xml);
                            } else {
                                plain.put(xml);
                            }
                            cell.value = xml.position();
                            put_text(xml, value, padded);
                            cell.end = xml.position();
                            cell.content = Content::Text;
                            xml.put(b"</t></is></c>", 13);
                        }
                    }
                    tail = cell.end;
                    row_number_from = cell.row_number;
                    column.above = cell;
                    self.cells.push(cell);
                }
                xml.put(b"</row>", 6);

                row.end = tail;
                self.row_above = row;
                self.row += 1;
                if self.cells.len() >= PENDING_CELLS {
                    code_cells(xml, &mut self.cells);
                }
            }
            code_cells(xml, &mut self.cells);
        }

        /// Ends the entry: `crc` and `size` describe it, and the next write starts another.
        pub fn end_entry(&mut self) {
            (self.crc, self.size) = self.xml.finish();
        }

        pub fn crc(&self) -> u32 {
            self.crc
        }

        pub fn size(&self) -> u32 {
            self.size
        }

        pub fn out_ptr(&self) -> usize {
            self.xml.output().as_ptr() as usize
        }

        pub fn out_len(&self) -> usize {
            self.xml.output().len()
        }

        /// Marks the output as copied out.
        pub fn clear_out(&mut self) {
            self.xml.clear_output();
        }
    }
}

impl XlsxWriter {
    fn push_column(&mut self, kind: Kind) {
        let mut letters = String::new();
        let mut index = self.columns.len() + 1;
        while index > 0 {
            letters.insert(0, (b'A' + ((index - 1) % 26) as u8) as char);
            index = (index - 1) / 26;
        }
        self.columns.push(Column {
            open: Fragment::new(&format!("<c r=\"{letters}")),
            kind,
            above: Cell::default(),
        });
    }
}

fn style_attr(style: u32) -> String {
    if style == 0 {
        String::new()
    } else {
        format!(" s=\"{style}\"")
    }
}

/// Compresses the pending cells, mostly as copies of their neighbours.
fn code_cells(xml: &mut Deflater, cells: &mut Vec<Cell>) {
    for cell in cells.drain(..) {
        code_cell(xml, &cell);
    }
    xml.end_if_full();
}

#[inline(always)]
fn code_cell(xml: &mut Deflater, cell: &Cell) {
    // A match may have run past the start of a part; the rest of it still lines up.
    let next = |xml: &Deflater, part: u32| part.wrapping_add(past(xml.coded(), part));

    // From the markup before the cell to the digits its row number shares with the last.
    let at = next(xml, cell.tail);
    if past(cell.attributes, at) > 0 {
        let from = cell.tail_from.wrapping_add(at.wrapping_sub(cell.tail));
        xml.code(at, from, xml.repeated(at, from));
    }
    // The other digits are found on the left, the attributes there or above.
    let at = next(xml, cell.row_number);
    let digits = past(cell.attributes, at);
    if digits > 0 {
        let from = cell
            .row_number_from
            .wrapping_add(at.wrapping_sub(cell.row_number));
        let on_left = xml.repeated(at, from);
        let on_top = xml.repeated(cell.attributes, cell.attributes_from);
        if digits + on_top > on_left + 2 {
            xml.code(cell.attributes, cell.attributes_from, on_top);
        } else {
            xml.code(at, from, on_left);
        }
    }
    match cell.content {
        Content::Text => xml.search(next(xml, cell.value), cell.end),
        Content::Number {
            from: Some(from), ..
        } => {
            let at = next(xml, cell.value);
            if past(cell.end, at) > 0 {
                let from = from.wrapping_add(at.wrapping_sub(cell.value));
                xml.code(at, from, xml.repeated(at, from));
            }
        }
        _ => {}
    }
}

/// How far position `a` is past `b`, or 0 if it is not.
#[inline(always)]
fn past(a: u32, b: u32) -> u32 {
    (a.wrapping_sub(b) as i32).max(0) as u32
}

#[inline(always)]
fn put_number(xml: &mut Deflater, value: f64) {
    xml.write(|room: &mut [u8; ROOM]| {
        let integer = value as i64;
        if integer as f64 == value {
            put_integer(room, integer)
        } else {
            put_float(room, value)
        }
    });
}

/// Appends UTF-8 `text` with XML markup escaped and the characters XML 1.0 forbids dropped.
/// `padded` is the same text followed by `SLACK` other bytes.
#[inline(always)]
fn put_text(xml: &mut Deflater, text: &[u8], padded: &[u8]) {
    xml.reserve(text.len() * 5 + CELL_MARKUP);
    let special = text.iter().fold(false, |special, &byte| {
        special
            | (byte < b' ')
            | (byte == b'&')
            | (byte == b'<')
            | (byte == b'>')
            | (byte == 0x7F)
            | (byte == 0xEF)
    });
    if special {
        escape(text, |escaped, len| xml.put(escaped, len));
    } else {
        xml.extend_padded(padded, text.len());
    }
}

/// Passes on the XML for `text` in pieces: the first bytes of a block. Markup is escaped and
/// the characters XML 1.0 forbids are dropped.
#[cold]
fn escape(mut text: &[u8], mut put: impl FnMut(&[u8; 5], usize)) {
    while let Some((&byte, rest)) = text.split_first() {
        // U+FFFE and U+FFFF
        if let [0xEF, 0xBF, 0xBE | 0xBF, rest @ ..] = text {
            text = rest;
            continue;
        }
        match byte {
            b'&' => put(b"&amp;", 5),
            b'<' => put(b"&lt;\0", 4),
            b'>' => put(b"&gt;\0", 4),
            0..=0x1F | 0x7F if !matches!(byte, b'\t' | b'\n' | b'\r') => {}
            _ => put(&[byte, 0, 0, 0, 0], 1),
        }
        text = rest;
    }
}
