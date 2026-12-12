//! Writes worksheet rows as XML straight into a small deflate window, so a sheet's XML
//! (tens of MB) never exists as a whole: JS feeds row batches and drains compressed bytes.

use sirocco::Format;
use sirocco::deflate::{Encoder, Flush, Level};
use wasm_bindgen::prelude::*;

/// XML buffered before it is compressed; the encoder keeps up to ~96 KiB of it.
const WINDOW: usize = 256 * 1024;
const CHUNK: usize = 64 * 1024;
const GZIP_HEADER: usize = 10;
const GZIP_TRAILER: usize = 8;

/// A short XML fragment, copied as one fixed-size block and then cut to length.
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
    fn put(&self, xml: &mut Vec<u8>) {
        let end = xml.len() + self.len;
        if self.len <= 32 {
            xml.extend_from_slice(&self.bytes[..32]);
        } else {
            xml.extend_from_slice(&self.bytes);
        }
        xml.truncate(end);
    }
}

enum Kind {
    Number(Fragment),
    /// Inline string; the second fragment keeps leading and trailing whitespace.
    Text(Fragment, Fragment),
    /// One of a few fixed cells, picked by index.
    Choice(Vec<Vec<u8>>),
}

struct Column {
    /// `<c r="D`, completed by the row number.
    open: Fragment,
    kind: Kind,
}

#[wasm_bindgen]
pub struct XlsxWriter {
    encoder: Encoder,
    xml: Vec<u8>,
    chunk: Vec<u8>,
    out: Vec<u8>,
    /// Bytes of the gzip header still to drop from the output.
    skip: usize,
    crc: u32,
    size: u32,
    input: Vec<u8>,
    columns: Vec<Column>,
    has_height: bool,
    row: u32,
}

#[wasm_bindgen]
impl XlsxWriter {
    #[wasm_bindgen(constructor)]
    pub fn new(level: u8) -> XlsxWriter {
        XlsxWriter {
            // Gzip rather than raw deflate: its trailer is the CRC-32 and size ZIP needs.
            encoder: Encoder::new(Format::Gzip, Level::new(level)),
            xml: Vec::with_capacity(WINDOW + CHUNK),
            chunk: vec![0; CHUNK],
            out: Vec::new(),
            skip: GZIP_HEADER,
            crc: 0,
            size: 0,
            input: Vec::new(),
            columns: Vec::new(),
            has_height: false,
            row: 0,
        }
    }

    /// Pointer where JS writes up to `len` bytes for `write` or `write_rows`.
    pub fn input_ptr(&mut self, len: usize) -> usize {
        if self.input.len() < len {
            self.input.resize(len, 0);
        }
        self.input.as_mut_ptr() as usize
    }

    /// Appends the first `len` input bytes to the entry as they are.
    pub fn write(&mut self, len: usize) {
        let input = std::mem::take(&mut self.input);
        for part in input[..len].chunks(CHUNK) {
            self.xml.extend_from_slice(part);
            self.compress_full_window();
        }
        self.input = input;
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

    /// Adds a choice to the last column.
    pub fn add_choice(&mut self, text: &str, style: u32) {
        let mut cell = format!("\"{} t=\"inlineStr\"><is><t>", style_attr(style)).into_bytes();
        escape_into(&mut cell, text.as_bytes());
        cell.extend_from_slice(b"</t></is></c>");
        if let Some(Column {
            kind: Kind::Choice(choices),
            ..
        }) = self.columns.last_mut()
        {
            choices.push(cell);
        }
    }

    /// Writes `count` rows from the input: one little-endian f64 per row height, number and
    /// choice cell in row order (NaN leaves the cell blank), then every text cell in row
    /// order, each ended by a NUL.
    pub fn write_rows(&mut self, count: usize, text_len: usize) {
        let input = std::mem::take(&mut self.input);
        let columns = std::mem::take(&mut self.columns);
        let per_row = usize::from(self.has_height)
            + columns
                .iter()
                .filter(|column| !matches!(column.kind, Kind::Text(..)))
                .count();
        let (cells, text) = input.split_at(count * per_row * 8);
        let mut cells = cells
            .chunks_exact(8)
            .map(|bytes| f64::from_le_bytes(bytes.try_into().unwrap()));
        let mut text = &text[..text_len];
        let mut row_digits = itoa::Buffer::new();

        for _ in 0..count {
            let number = Fragment::new(row_digits.format(self.row));
            self.xml.extend_from_slice(b"<row r=\"");
            number.put(&mut self.xml);
            if self.has_height {
                self.xml.extend_from_slice(b"\" ht=\"");
                put_number(&mut self.xml, cells.next().unwrap());
                self.xml.extend_from_slice(b"\" customHeight=\"1");
            }
            self.xml.extend_from_slice(b"\">");
            for column in &columns {
                match &column.kind {
                    Kind::Number(open) => {
                        let value = cells.next().unwrap();
                        if value.is_finite() {
                            column.open.put(&mut self.xml);
                            number.put(&mut self.xml);
                            open.put(&mut self.xml);
                            put_number(&mut self.xml, value);
                            self.xml.extend_from_slice(b"</v></c>");
                        }
                    }
                    Kind::Choice(choices) => {
                        column.open.put(&mut self.xml);
                        number.put(&mut self.xml);
                        let choice = cells.next().unwrap() as usize;
                        self.xml.extend_from_slice(&choices[choice]);
                    }
                    Kind::Text(plain, preserve) => {
                        let end = memchr::memchr(0, text).unwrap();
                        let value = &text[..end];
                        text = &text[end + 1..];
                        if value.is_empty() {
                            continue;
                        }
                        column.open.put(&mut self.xml);
                        number.put(&mut self.xml);
                        if value[0] <= b' ' || value[end - 1] <= b' ' {
                            preserve.put(&mut self.xml);
                        } else {
                            plain.put(&mut self.xml);
                        }
                        escape_into(&mut self.xml, value);
                        self.xml.extend_from_slice(b"</t></is></c>");
                    }
                }
            }
            self.xml.extend_from_slice(b"</row>");
            self.row += 1;
            self.compress_full_window();
        }
        self.columns = columns;
        self.input = input;
    }

    /// Ends the entry: `crc` and `size` describe it, and the next write starts another.
    pub fn end_entry(&mut self) {
        self.compress(Flush::Finish);
        self.xml.clear();
        self.skip = GZIP_HEADER;
        let trailer = self.out.split_off(self.out.len() - GZIP_TRAILER);
        self.crc = u32::from_le_bytes(trailer[..4].try_into().unwrap());
        self.size = u32::from_le_bytes(trailer[4..].try_into().unwrap());
    }

    pub fn crc(&self) -> u32 {
        self.crc
    }

    pub fn size(&self) -> u32 {
        self.size
    }

    pub fn out_ptr(&self) -> usize {
        self.out.as_ptr() as usize
    }

    pub fn out_len(&self) -> usize {
        self.out.len()
    }

    /// Marks the output as copied out.
    pub fn clear_out(&mut self) {
        self.out.clear();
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
        });
    }

    #[inline(always)]
    fn compress_full_window(&mut self) {
        if self.xml.len() >= WINDOW {
            self.compress(Flush::None);
            let dropped = self.encoder.make_room(&mut self.xml);
            self.xml.truncate(self.xml.len() - dropped);
        }
    }

    fn compress(&mut self, flush: Flush) {
        loop {
            let progress = self.encoder.compress(&self.xml, &mut self.chunk, flush);
            let skipped = self.skip.min(progress.output.len());
            self.skip -= skipped;
            self.out.extend_from_slice(&progress.output[skipped..]);
            if !progress.full {
                break;
            }
        }
    }
}

fn style_attr(style: u32) -> String {
    if style == 0 {
        String::new()
    } else {
        format!(" s=\"{style}\"")
    }
}

#[inline(always)]
fn put_number(xml: &mut Vec<u8>, value: f64) {
    let integer = value as i64;
    if integer as f64 == value {
        xml.extend_from_slice(itoa::Buffer::new().format(integer).as_bytes());
    } else {
        xml.extend_from_slice(zmij::Buffer::new().format_finite(value).as_bytes());
    }
}

/// Appends UTF-8 `text` with XML markup escaped and the characters XML 1.0 forbids dropped.
#[inline(always)]
fn escape_into(xml: &mut Vec<u8>, text: &[u8]) {
    let start = xml.len();
    let mut has_ef = false;
    let (blocks, tail) = text.as_chunks::<16>();
    for block in blocks {
        let mut special = false;
        for &byte in block {
            special |= (byte < b' ')
                | (byte == b'&')
                | (byte == b'<')
                | (byte == b'>')
                | (byte == 0x7F)
                | (byte == 0xEF);
        }
        if special {
            has_ef |= escape_bytes(xml, block);
        } else {
            xml.extend_from_slice(block);
        }
    }
    has_ef |= escape_bytes(xml, tail);
    if has_ef {
        drop_noncharacters(xml, start);
    }
}

/// Returns whether `part` holds 0xEF, the lead byte of U+FFFE and U+FFFF.
#[inline]
fn escape_bytes(xml: &mut Vec<u8>, part: &[u8]) -> bool {
    let mut has_ef = false;
    for &byte in part {
        match byte {
            b'&' => xml.extend_from_slice(b"&amp;"),
            b'<' => xml.extend_from_slice(b"&lt;"),
            b'>' => xml.extend_from_slice(b"&gt;"),
            b'\t' | b'\n' | b'\r' => xml.push(byte),
            0..=0x1F | 0x7F => {}
            _ => {
                has_ef |= byte == 0xEF;
                xml.push(byte);
            }
        }
    }
    has_ef
}

#[cold]
fn drop_noncharacters(xml: &mut Vec<u8>, start: usize) {
    let mut at = start;
    while at + 2 < xml.len() {
        if matches!(xml[at..at + 3], [0xEF, 0xBF, 0xBE | 0xBF]) {
            xml.drain(at..at + 3);
        } else {
            at += 1;
        }
    }
}
