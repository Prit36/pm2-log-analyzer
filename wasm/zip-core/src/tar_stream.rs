//! TAR archives that arrive in pieces, from workers that decode them.

use crate::browser_archive::{Output, is_wanted};
use archive_core::tar::{Header, Headers, more_blocks, padded};
use js_core::Function;
use std::io;

const BLOCK: usize = 512;

#[derive(Clone, Copy)]
enum State {
    Header,
    /// Collects so many bytes, without the padding, that belong to the next entry.
    Metadata(usize),
    /// Passes blocks over that only describe a file with holes, whose data has this size.
    Holes(u64),
    /// Data and padding that are left, and whether the data is wanted.
    Data(u64, u64, bool),
    End,
}

pub struct TarStream {
    state: State,
    headers: Headers,
    /// A header or metadata that has not arrived completely.
    partial: Vec<u8>,
    has_entries: bool,
    output: Output,
}

/// Moves bytes over until `partial` has `size`, and returns whether it does.
fn collect(partial: &mut Vec<u8>, size: usize, input: &mut &[u8]) -> bool {
    let (bytes, rest) = input.split_at(input.len().min(size - partial.len()));
    partial.extend_from_slice(bytes);
    *input = rest;
    partial.len() == size
}

impl TarStream {
    fn read(&mut self, mut input: &[u8]) -> io::Result<()> {
        loop {
            match self.state {
                State::Header => {
                    if !collect(&mut self.partial, BLOCK, &mut input) {
                        return Ok(());
                    }
                    self.state = self.header()?;
                    self.partial.clear();
                }
                State::Metadata(size) => {
                    if !collect(&mut self.partial, size.next_multiple_of(BLOCK), &mut input) {
                        return Ok(());
                    }
                    self.headers.metadata(&self.partial[..size])?;
                    self.partial.clear();
                    self.state = State::Header;
                }
                State::Holes(size) => {
                    if !collect(&mut self.partial, BLOCK, &mut input) {
                        return Ok(());
                    }
                    if !more_blocks(self.partial.first_chunk().unwrap()) {
                        self.state = State::Data(size, padded(size)? - size, false);
                    }
                    self.partial.clear();
                }
                State::Data(left, padding, wanted) => {
                    let count = left.min(input.len() as u64) as usize;
                    if wanted && count != 0 {
                        self.output.chunk(&input[..count])?;
                    }
                    if count as u64 != left {
                        self.state = State::Data(left - count as u64, padding, wanted);
                        return Ok(());
                    }
                    if wanted {
                        self.output.commit()?;
                    }
                    input = &input[count..];
                    // Padding is passed over like data that is not wanted.
                    self.state = match padding {
                        0 => State::Header,
                        _ => State::Data(padding, 0, false),
                    };
                }
                // What follows still has to be decoded, so that its checksum is compared.
                State::End => return Ok(()),
            }
        }
    }

    fn header(&mut self) -> io::Result<State> {
        let (entry, more) = match self.headers.read(self.partial.first_chunk().unwrap())? {
            Header::End => return Ok(State::End),
            Header::Metadata(size) => return Ok(State::Metadata(size as usize)),
            Header::Entry { entry, more_blocks } => (entry, more_blocks),
        };
        self.has_entries = true;
        let wanted = entry.is_file && is_wanted(&entry.name, entry.size);
        if wanted {
            self.output.begin(&entry.name, entry.size)?;
        } else {
            self.output.skip(&entry.name)?;
        }
        Ok(match more {
            true => State::Holes(entry.size),
            false => State::Data(entry.size, padded(entry.size)? - entry.size, wanted),
        })
    }
}

js_core::export! {
    impl TarStream {
        pub fn new(
            begin: Function,
            chunk: Function,
            commit: Function,
            skipped: Function,
        ) -> TarStream {
            Self {
                state: State::Header,
                headers: Headers::default(),
                partial: Vec::new(),
                has_entries: false,
                output: Output {
                    begin,
                    chunk,
                    commit,
                    skipped,
                    total: 0,
                },
            }
        }

        pub fn feed(&mut self, bytes: &[u8]) -> io::Result<()> {
            self.read(bytes)
        }

        /// Returns how many bytes the logs had.
        pub fn finish(&self) -> Result<f64, &'static str> {
            let is_complete = match self.state {
                State::End => true,
                State::Header => self.partial.is_empty() && self.headers.is_idle(),
                _ => false,
            };
            if !is_complete {
                return Err("The TAR archive is cut off");
            }
            if !self.has_entries {
                return Err("The TAR archive is empty or damaged");
            }
            Ok(self.output.total as f64)
        }
    }
}
