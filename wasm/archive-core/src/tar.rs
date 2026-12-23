//! TAR archives, with the GNU and PAX ways to store long names and large sizes.

use crate::damaged;
use std::io::{self, BufRead, Read};

const BLOCK: usize = 512;
/// The most bytes that one entry's name and attributes may take.
const METADATA_LIMIT: u64 = 1 << 20;

pub struct Entry {
    pub name: String,
    /// How many bytes follow the header.
    pub size: u64,
    /// Whether this is an ordinary file: no directory, link, or file with holes.
    pub is_file: bool,
}

/// What a header block announces.
pub enum Header {
    /// So many bytes about the next entry, for [`Headers::metadata`].
    Metadata(u64),
    /// An entry, whose data follows unless another block does that only describes it.
    Entry { entry: Entry, more_blocks: bool },
    /// The end of the archive.
    End,
}

/// Which kind of metadata comes next.
#[derive(Clone, Copy, PartialEq)]
enum Metadata {
    LongName,
    Attributes,
    Ignored,
}

/// Puts entries together from headers and the metadata in front of them.
#[derive(Default)]
pub struct Headers {
    next: Option<Metadata>,
    long_name: Option<String>,
    name: Option<String>,
    size: Option<u64>,
}

/// The size of an entry's data with the padding after it.
pub fn padded(size: u64) -> io::Result<u64> {
    let size = size.checked_next_multiple_of(BLOCK as u64);
    size.ok_or_else(|| damaged("The TAR entry's size is damaged"))
}

/// A header's text field, which ends at a zero.
fn text(field: &[u8]) -> String {
    let end = simd_core::find_byte(field, 0).unwrap_or(field.len());
    String::from_utf8_lossy(&field[..end]).into_owned()
}

/// A header's number: octal digits, or binary where the first bit is set.
fn number(field: &[u8]) -> Option<u64> {
    if field[0] & 0x80 != 0 {
        let first = u64::from(field[0] & 0x7F);
        return field[1..].iter().try_fold(first, |value, byte| {
            Some(value.checked_mul(256)? | u64::from(*byte))
        });
    }
    let text = field.split(|byte| *byte == 0).next()?.trim_ascii();
    text.iter().try_fold(0u64, |value, byte| match byte {
        b'0'..=b'7' => Some(value.checked_mul(8)? | u64::from(byte - b'0')),
        _ => None,
    })
}

/// Whether a block is a TAR header, going by its checksum.
pub fn is_header(block: &[u8; BLOCK]) -> bool {
    let sum: u32 = block.iter().map(|byte| u32::from(*byte)).sum();
    // The checksum's own field counts as eight spaces.
    let own: u32 = block[148..156].iter().map(|byte| u32::from(*byte)).sum();
    number(&block[148..156]) == Some(u64::from(sum - own) + 8 * 32) && own > 0
}

impl Headers {
    pub fn read(&mut self, block: &[u8; BLOCK]) -> io::Result<Header> {
        if block.iter().all(|byte| *byte == 0) {
            return match self.is_idle() {
                true => Ok(Header::End),
                false => Err(damaged("The TAR archive ends after an entry's metadata")),
            };
        }
        if !is_header(block) {
            return Err(damaged("A TAR header's checksum is wrong"));
        }
        let size =
            number(&block[124..136]).ok_or_else(|| damaged("A TAR entry's size is damaged"))?;
        let kind = block[156];
        self.next = match kind {
            b'L' => Some(Metadata::LongName),
            b'x' => Some(Metadata::Attributes),
            // The target of a long link, or attributes of the whole archive.
            b'K' | b'g' => Some(Metadata::Ignored),
            _ => None,
        };
        if self.next.is_some() {
            return match size {
                0..=METADATA_LIMIT => Ok(Header::Metadata(size)),
                _ => Err(damaged("A TAR entry's metadata is too long")),
            };
        }
        let name = self
            .long_name
            .take()
            .or(self.name.take())
            .unwrap_or_else(|| {
                let name = text(&block[..100]);
                // The standard format, not GNU's, has a field for more of the path.
                let prefix = text(&block[345..500]);
                if block[257..263] == *b"ustar\0" && !prefix.is_empty() {
                    format!("{prefix}/{name}")
                } else {
                    name
                }
            });
        let entry = Entry {
            name,
            size: self.size.take().unwrap_or(size),
            is_file: matches!(kind, b'0' | 0),
        };
        // A file with holes lists them, and may need more blocks for that.
        let more_blocks = kind == b'S' && block[482] != 0;
        Ok(Header::Entry { entry, more_blocks })
    }

    /// Takes the bytes that [`Header::Metadata`] announced.
    pub fn metadata(&mut self, bytes: &[u8]) -> io::Result<()> {
        match self.next.take() {
            Some(Metadata::LongName) => self.long_name = Some(text(bytes)),
            Some(Metadata::Attributes) => {
                self.attributes(bytes)
                    .ok_or_else(|| damaged("A TAR entry's attributes are damaged"))?;
            }
            _ => {}
        }
        Ok(())
    }

    /// Reads lines of the form `length key=value`.
    fn attributes(&mut self, mut bytes: &[u8]) -> Option<()> {
        while !bytes.is_empty() {
            let space = simd_core::find_byte(bytes, b' ')?;
            let length: usize = str::from_utf8(&bytes[..space]).ok()?.parse().ok()?;
            let line = bytes.get(space + 1..length)?.strip_suffix(b"\n")?;
            let equals = simd_core::find_byte(line, b'=')?;
            let value = &line[equals + 1..];
            match &line[..equals] {
                b"path" => self.name = Some(text(value)),
                b"size" => self.size = Some(str::from_utf8(value).ok()?.parse().ok()?),
                _ => {}
            }
            bytes = &bytes[length..];
        }
        Some(())
    }

    /// Whether no metadata waits for its entry.
    pub fn is_idle(&self) -> bool {
        self.long_name.is_none() && self.name.is_none() && self.size.is_none()
    }
}

/// Whether a block that describes a file's holes is followed by another one.
pub fn more_blocks(block: &[u8; BLOCK]) -> bool {
    block[504] != 0
}

/// Lists the entries of an archive that `read` gives access to at any offset, each with the
/// offset of its data.
pub fn list(
    length: u64,
    mut read: impl FnMut(u64, &mut [u8]) -> io::Result<()>,
) -> io::Result<Vec<(Entry, u64)>> {
    let mut headers = Headers::default();
    let mut entries = Vec::new();
    let mut block = [0; BLOCK];
    let mut at = 0;
    while at < length {
        let mut next = |at: &mut u64, bytes: &mut [u8]| {
            let start = *at;
            *at = padded(start + bytes.len() as u64)?;
            match start + bytes.len() as u64 <= length {
                true => read(start, bytes),
                false => Err(damaged("The TAR archive is cut off")),
            }
        };
        next(&mut at, &mut block)?;
        match headers.read(&block)? {
            Header::End => break,
            Header::Metadata(size) => {
                let mut bytes = vec![0; size as usize];
                next(&mut at, &mut bytes)?;
                headers.metadata(&bytes)?;
            }
            Header::Entry {
                entry,
                more_blocks: mut more,
            } => {
                while more {
                    next(&mut at, &mut block)?;
                    more = more_blocks(&block);
                }
                let start = at;
                let end = start.checked_add(entry.size).filter(|end| *end <= length);
                at = padded(end.ok_or_else(|| damaged("The TAR archive is cut off"))?)?;
                entries.push((entry, start));
            }
        }
    }
    if entries.is_empty() {
        return Err(damaged("The TAR archive is empty or damaged"));
    }
    Ok(entries)
}

/// Reads an archive from its start on.
pub struct Tar<R> {
    input: R,
    headers: Headers,
    /// How many bytes of the current entry are unread, and of the padding after it.
    left: u64,
    padding: u64,
    found: bool,
}

impl<R: BufRead> Tar<R> {
    pub fn new(input: R) -> Self {
        let headers = Headers::default();
        Self {
            input,
            headers,
            left: 0,
            padding: 0,
            found: false,
        }
    }

    fn fill(&mut self, bytes: &mut [u8]) -> io::Result<()> {
        self.input
            .read_exact(bytes)
            .map_err(|error| match error.kind() {
                io::ErrorKind::UnexpectedEof => damaged("The TAR archive is cut off"),
                _ => error,
            })
    }

    fn skip(&mut self, size: u64) -> io::Result<()> {
        self.left = size;
        while self.left > 0 {
            let count = self.fill_buf()?.len();
            self.consume(count);
        }
        Ok(())
    }

    /// The next entry, whose data `self` then reads. `None` at the end, where the rest of the
    /// input was read too, so that a compressed one had its checksum compared.
    pub fn next_entry(&mut self) -> io::Result<Option<Entry>> {
        self.skip(self.left + self.padding)?;
        self.padding = 0;
        let mut block = [0; BLOCK];
        loop {
            if self.input.fill_buf()?.is_empty() && self.headers.is_idle() {
                break;
            }
            self.fill(&mut block)?;
            match self.headers.read(&block)? {
                Header::End => break,
                Header::Metadata(size) => {
                    let mut bytes = vec![0; size as usize];
                    self.fill(&mut bytes)?;
                    self.headers.metadata(&bytes)?;
                    self.skip(padded(size)? - size)?;
                }
                Header::Entry {
                    entry,
                    more_blocks: mut more,
                } => {
                    while more {
                        self.fill(&mut block)?;
                        more = more_blocks(&block);
                    }
                    self.left = entry.size;
                    self.padding = padded(entry.size)? - entry.size;
                    self.found = true;
                    return Ok(Some(entry));
                }
            }
        }
        if !self.found {
            return Err(damaged("The TAR archive is empty or damaged"));
        }
        loop {
            let count = self.input.fill_buf()?.len();
            if count == 0 {
                return Ok(None);
            }
            self.input.consume(count);
        }
    }
}

/// Reads the current entry's data.
impl<R: BufRead> BufRead for Tar<R> {
    fn fill_buf(&mut self) -> io::Result<&[u8]> {
        if self.left == 0 {
            return Ok(&[]);
        }
        let bytes = self.input.fill_buf()?;
        if bytes.is_empty() {
            return Err(damaged("The TAR archive is cut off"));
        }
        Ok(&bytes[..usize::try_from(self.left).map_or(bytes.len(), |left| left.min(bytes.len()))])
    }

    fn consume(&mut self, count: usize) {
        self.left -= count as u64;
        self.input.consume(count);
    }
}

impl<R: BufRead> Read for Tar<R> {
    fn read(&mut self, bytes: &mut [u8]) -> io::Result<usize> {
        let count = self.fill_buf()?.read(bytes)?;
        self.consume(count);
        Ok(count)
    }
}
