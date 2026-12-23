//! 7z archives.
//!
//! ponytail: folders with one method only. Two or more mean encryption or a filter, and those
//! that 7-Zip uses are for executables, which hold no logs.

use crate::{
    Bzip2Decoder, Lzma2Decoder, LzmaDecoder, PpmdDecoder, Reader, damaged, xz::window_size,
};
use inflate_core::Inflater;
use simd_core::crc32;
use std::io::{self, BufRead, Read};

pub const MAGIC: &[u8; 6] = b"7z\xBC\xAF\x27\x1C";
/// Where packed data starts.
const START: u64 = 32;
/// Far more than the header of any archive that people make.
const MAX_HEADER: u64 = 256 << 20;

#[derive(Clone, Debug, PartialEq)]
pub enum Method {
    Copy,
    Lzma {
        properties: u8,
        window: usize,
    },
    Lzma2 {
        window: usize,
    },
    Ppmd {
        order: u32,
        memory: u32,
    },
    Bzip2,
    Deflate,
    /// A filter for executables with any method.
    Executable,
    Encrypted,
    Unknown,
}

/// A run of packed data that holds files one after another.
#[derive(Clone, Debug)]
pub struct Folder {
    pub method: Method,
    /// Where the packed data is, and its length.
    pub start: u64,
    pub packed: u64,
    pub size: u64,
    pub crc: Option<u32>,
    /// How many files it holds.
    pub files: usize,
}

#[derive(Debug)]
pub struct File {
    pub name: String,
    pub size: u64,
    pub crc: Option<u32>,
    /// `None` for directories and empty files.
    pub folder: Option<usize>,
}

pub struct Archive {
    pub folders: Vec<Folder>,
    /// In the order of the folders and of the data in them, but for those without data.
    pub files: Vec<File>,
}

/// Reads the numbers and lists that a header is made of. `None` at its end.
struct Fields<'a>(&'a [u8]);

impl<'a> Fields<'a> {
    fn bytes(&mut self, count: usize) -> Option<&'a [u8]> {
        let (bytes, rest) = self.0.split_at_checked(count)?;
        self.0 = rest;
        Some(bytes)
    }

    fn byte(&mut self) -> Option<u8> {
        Some(self.bytes(1)?[0])
    }

    /// The ones at the top of the first byte tell how many bytes follow, and its other bits
    /// are the number's highest.
    fn number(&mut self) -> Option<u64> {
        let first = self.byte()?;
        let count = first.leading_ones() as usize;
        let mut bytes = [0; 8];
        bytes[..count].copy_from_slice(self.bytes(count)?);
        let high = u64::from(first & (0x7F_u8.checked_shr(count as u32).unwrap_or(0)));
        Some(u64::from_le_bytes(bytes) | high.checked_shl(count as u32 * 8).unwrap_or(0))
    }

    fn size(&mut self) -> Option<usize> {
        self.number()?.try_into().ok()
    }

    /// A number of things that each take a byte or more of what is left.
    fn count(&mut self) -> Option<usize> {
        self.size().filter(|count| *count <= self.0.len())
    }

    fn flags(&mut self, count: usize) -> Option<Vec<bool>> {
        let bytes = self.bytes(count.div_ceil(8))?;
        Some(
            (0..count)
                .map(|at| bytes[at / 8] >> (7 - at % 8) & 1 != 0)
                .collect(),
        )
    }

    fn checksums(&mut self, count: usize) -> Option<Vec<Option<u32>>> {
        let known = match self.byte()? {
            0 => self.flags(count)?,
            _ => vec![true; count],
        };
        let mut checksum = |known| match known {
            true => Some(Some(u32::from_le_bytes(*self.bytes(4)?.first_chunk()?))),
            false => Some(None),
        };
        known.into_iter().map(&mut checksum).collect()
    }

    /// Goes on to the section `wanted`, past any that this has no use for.
    fn expect(&mut self, wanted: u8) -> Option<()> {
        (self.byte()? == wanted).then_some(())
    }
}

mod id {
    pub const END: u8 = 0x00;
    pub const HEADER: u8 = 0x01;
    pub const PROPERTIES: u8 = 0x02;
    pub const STREAMS: u8 = 0x04;
    pub const FILES: u8 = 0x05;
    pub const PACKED: u8 = 0x06;
    pub const FOLDERS: u8 = 0x07;
    pub const PARTS: u8 = 0x08;
    pub const SIZE: u8 = 0x09;
    pub const CRC: u8 = 0x0A;
    pub const FOLDER: u8 = 0x0B;
    pub const UNPACKED_SIZE: u8 = 0x0C;
    pub const PART_COUNT: u8 = 0x0D;
    pub const EMPTY_STREAM: u8 = 0x0E;
    pub const NAMES: u8 = 0x11;
    pub const ENCODED_HEADER: u8 = 0x17;
}

/// Reads a folder's methods. Returns them as one, the number of packed streams, and how many
/// sizes it has and which of them is that of its output.
fn read_methods(fields: &mut Fields) -> Option<(Method, usize, usize, usize)> {
    let count = fields.number().filter(|count| (1..=32).contains(count))?;
    let (mut inputs, mut outputs) = (0, 0);
    let mut methods = Vec::new();
    for _ in 0..count {
        let flags = fields.byte()?;
        let name = fields.bytes(usize::from(flags & 0x0F))?;
        let (ins, outs) = match flags & 0x10 {
            0 => (1, 1),
            _ => (fields.number()?, fields.number()?),
        };
        inputs += ins.min(33);
        outputs += outs.min(33);
        let properties = match flags & 0x20 {
            0 => &[][..],
            _ => {
                let size = fields.size()?;
                fields.bytes(size)?
            }
        };
        let word = |at: usize| Some(u32::from_le_bytes(*properties.get(at..)?.first_chunk()?));
        methods.push(match name {
            [0] => Method::Copy,
            [3, 1, 1] => Method::Lzma {
                properties: *properties.first()?,
                window: word(1)? as usize,
            },
            [0x21] => match window_size(*properties.first()?) {
                Some(window) => Method::Lzma2 { window },
                None => Method::Unknown,
            },
            [3, 4, 1] => Method::Ppmd {
                order: u32::from(*properties.first()?),
                memory: word(1)?,
            },
            [4, 2, 2] => Method::Bzip2,
            [4, 1, 8] => Method::Deflate,
            [6, 0xF1, 7, 1] => Method::Encrypted,
            [3..=0x0B] | [3, 3, ..] => Method::Executable,
            _ => Method::Unknown,
        });
    }
    let (inputs, outputs) = (inputs as usize, outputs as usize);
    let bound = outputs.checked_sub(1)?;
    let mut is_output = vec![true; outputs];
    for _ in 0..bound {
        let (_, output) = (fields.number()?, fields.size()?);
        *is_output.get_mut(output)? = false;
    }
    let packed = inputs.checked_sub(bound)?;
    if packed > 1 {
        for _ in 0..packed {
            fields.number()?;
        }
    }
    let output = is_output.iter().position(|is_output| *is_output)?;
    let has = |wanted| methods.contains(&wanted);
    let method = match methods.as_slice() {
        [_] => methods.remove(0),
        _ if has(Method::Encrypted) => Method::Encrypted,
        _ if has(Method::Executable) => Method::Executable,
        _ => Method::Unknown,
    };
    Some((method, packed, outputs, output))
}

/// The files in the folders, as far as the streams' section describes them.
struct Parts {
    size: u64,
    crc: Option<u32>,
    folder: usize,
}

fn read_streams(fields: &mut Fields) -> Option<(Vec<Folder>, Vec<Parts>)> {
    let mut packed = Vec::new();
    let mut start = START;
    let mut folders = Vec::new();
    let mut parts = Vec::new();
    loop {
        match fields.byte()? {
            id::END => break,
            id::PACKED => {
                start = start.checked_add(fields.number()?)?;
                let count = fields.count()?;
                loop {
                    match fields.byte()? {
                        id::END => break,
                        id::SIZE => {
                            packed = (0..count).map(|_| fields.number()).collect::<Option<_>>()?;
                        }
                        id::CRC => drop(fields.checksums(count)?),
                        _ => return None,
                    }
                }
            }
            id::FOLDERS => {
                fields.expect(id::FOLDER)?;
                let count = fields.count()?;
                // The folders could be in another stream, which 7-Zip never does.
                fields.expect(0)?;
                let mut shapes = Vec::new();
                let mut packed = packed.iter();
                for _ in 0..count {
                    let (method, inputs, sizes, output) = read_methods(fields)?;
                    let mut folder = Folder {
                        method,
                        start,
                        packed: 0,
                        size: 0,
                        crc: None,
                        files: 1,
                    };
                    for size in packed.by_ref().take(inputs) {
                        folder.packed = *size;
                        start = start.checked_add(*size)?;
                    }
                    folders.push(folder);
                    shapes.push((sizes, output));
                }
                fields.expect(id::UNPACKED_SIZE)?;
                for (folder, (sizes, output)) in folders.iter_mut().zip(shapes) {
                    for index in 0..sizes {
                        let size = fields.number()?;
                        if index == output {
                            folder.size = size;
                        }
                    }
                }
                loop {
                    match fields.byte()? {
                        id::END => break,
                        id::CRC => {
                            let checksums = fields.checksums(count)?;
                            for (folder, crc) in folders.iter_mut().zip(checksums) {
                                folder.crc = crc;
                            }
                        }
                        _ => return None,
                    }
                }
            }
            id::PARTS => {
                let mut kind = fields.byte()?;
                if kind == id::PART_COUNT {
                    for folder in &mut folders {
                        folder.files = fields.size()?;
                    }
                    kind = fields.byte()?;
                }
                for (index, folder) in folders.iter().enumerate() {
                    let mut left = folder.size;
                    for file in 0..folder.files {
                        let size = match file + 1 == folder.files {
                            // The last size is what the others leave.
                            true => left,
                            false if kind == id::SIZE => fields.number()?,
                            false => return None,
                        };
                        left = left.checked_sub(size)?;
                        parts.push(Parts {
                            size,
                            crc: None,
                            folder: index,
                        });
                    }
                }
                if kind == id::SIZE {
                    kind = fields.byte()?;
                }
                // Checksums are only listed where the folder's is not the file's as well.
                let known = |folder: &Folder| folder.crc.filter(|_| folder.files == 1);
                let unknown = parts
                    .iter()
                    .filter(|part| known(&folders[part.folder]).is_none())
                    .count();
                let mut listed = Vec::new();
                while kind != id::END {
                    if kind != id::CRC {
                        return None;
                    }
                    listed = fields.checksums(unknown)?;
                    kind = fields.byte()?;
                }
                let mut listed = listed.into_iter();
                for part in &mut parts {
                    part.crc = known(&folders[part.folder]).or_else(|| listed.next().flatten());
                }
            }
            _ => return None,
        }
    }
    if parts.is_empty() && folders.iter().any(|folder| folder.files != 0) {
        let whole = |(index, folder): (usize, &Folder)| Parts {
            size: folder.size,
            crc: folder.crc,
            folder: index,
        };
        parts = folders.iter().enumerate().map(whole).collect();
    }
    Some((folders, parts))
}

fn read_archive(fields: &mut Fields) -> Option<Archive> {
    let (mut folders, mut parts) = (Vec::new(), Vec::new());
    let mut files = Vec::new();
    loop {
        match fields.byte()? {
            id::END => break,
            id::PROPERTIES => {
                while fields.byte()? != id::END {
                    let size = fields.size()?;
                    fields.bytes(size)?;
                }
            }
            id::STREAMS => (folders, parts) = read_streams(fields)?,
            id::FILES => {
                let count = fields.count()?;
                let mut names = Vec::new();
                let mut has_data = vec![true; count];
                loop {
                    let kind = fields.byte()?;
                    if kind == id::END {
                        break;
                    }
                    let size = fields.size()?;
                    let mut property = Fields(fields.bytes(size)?);
                    match kind {
                        id::EMPTY_STREAM => {
                            has_data = property
                                .flags(count)?
                                .into_iter()
                                .map(|empty| !empty)
                                .collect();
                        }
                        id::NAMES => {
                            property.expect(0)?;
                            let units = property
                                .0
                                .as_chunks()
                                .0
                                .iter()
                                .map(|unit| u16::from_le_bytes(*unit));
                            let units: Vec<u16> = units.collect();
                            names = units
                                .split(|unit| *unit == 0)
                                .take(count)
                                .map(String::from_utf16_lossy)
                                .collect();
                        }
                        // Times, attributes, and which files are empty rather than directories.
                        _ => {}
                    }
                }
                if names.len() != count {
                    return None;
                }
                let mut parts = parts.drain(..);
                for (name, has_data) in names.into_iter().zip(has_data) {
                    files.push(match has_data {
                        true => {
                            let Parts { size, crc, folder } = parts.next()?;
                            File {
                                name,
                                size,
                                crc,
                                folder: Some(folder),
                            }
                        }
                        false => File {
                            name,
                            size: 0,
                            crc: None,
                            folder: None,
                        },
                    });
                }
            }
            _ => return None,
        }
    }
    Some(Archive { folders, files })
}

impl Archive {
    /// Reads the header of an archive that `read` gives access to at any offset.
    pub fn read(
        length: u64,
        mut read: impl FnMut(u64, &mut [u8]) -> io::Result<()>,
    ) -> io::Result<Self> {
        let wrong = || damaged("The 7z archive's header is damaged");
        let mut start = [0; START as usize];
        if length < START {
            return Err(wrong());
        }
        read(0, &mut start)?;
        let word = |at: usize| u32::from_le_bytes(*start[at..].first_chunk().unwrap());
        let long = |at: usize| u64::from(word(at)) | u64::from(word(at + 4)) << 32;
        if !start.starts_with(MAGIC) || crc32(&start[12..], 0) != word(8) {
            return Err(wrong());
        }
        let (offset, size, crc) = (long(12), long(20), word(28));
        if size == 0 {
            return Ok(Self {
                folders: Vec::new(),
                files: Vec::new(),
            });
        }
        let at = START.checked_add(offset).ok_or_else(wrong)?;
        let mut section = |start: u64, size: u64| {
            if size > MAX_HEADER || start.checked_add(size).is_none_or(|end| end > length) {
                return Err(damaged("The 7z archive is cut off"));
            }
            let mut bytes = vec![0; size as usize];
            read(start, &mut bytes)?;
            Ok(bytes)
        };
        let mut header = section(at, size)?;
        if crc32(&header, 0) != crc {
            return Err(wrong());
        }
        // The header may be packed, and in theory more than once.
        for _ in 0..4 {
            let mut fields = Fields(&header);
            match fields.byte() {
                Some(id::HEADER) => {
                    let archive = read_archive(&mut fields).ok_or_else(wrong)?;
                    let is_inside = |folder: &Folder| {
                        let end = folder.start.checked_add(folder.packed);
                        end.is_some_and(|end| end <= length)
                    };
                    return match archive.folders.iter().all(is_inside) {
                        true => Ok(archive),
                        false => Err(damaged("The 7z archive is cut off")),
                    };
                }
                Some(id::ENCODED_HEADER) => {}
                _ => break,
            }
            let (folders, _) = read_streams(&mut fields).ok_or_else(wrong)?;
            let [folder] = folders.as_slice() else { break };
            if folder.size > MAX_HEADER {
                break;
            }
            let packed = section(folder.start, folder.packed)?;
            let mut unpacked = Vec::new();
            folder.decode(&packed[..])?.read_to_end(&mut unpacked)?;
            if unpacked.len() as u64 != folder.size
                || folder.crc.is_some_and(|crc| crc != crc32(&unpacked, 0))
            {
                break;
            }
            header = unpacked;
        }
        Err(wrong())
    }

    /// Whether a file was packed with a filter for executables, and so cannot be read.
    pub fn is_executable(&self, file: &File) -> bool {
        file.folder
            .is_some_and(|folder| self.folders[folder].method == Method::Executable)
    }

    /// Reads every file that `wanted` picks, in order. `open` starts a folder's output, and
    /// `visit` also gets the file's place in the archive.
    pub fn visit<'a>(
        &self,
        wanted: impl Fn(&File) -> bool,
        mut open: impl FnMut(&Folder) -> io::Result<Box<dyn BufRead + 'a>>,
        mut visit: impl FnMut(usize, &File, &mut dyn BufRead) -> io::Result<()>,
    ) -> io::Result<()> {
        let mut files = self
            .files
            .iter()
            .enumerate()
            .filter(|(_, file)| file.folder.is_some());
        for folder in &self.folders {
            let files: Vec<_> = files.by_ref().take(folder.files).collect();
            // What follows the last wanted file does not have to be decoded.
            let Some(last) = files.iter().rposition(|(_, file)| wanted(file)) else {
                continue;
            };
            let mut reader = open(folder)?;
            for (index, file) in &files[..=last] {
                let is_wanted = wanted(file);
                let mut part = Part {
                    reader: &mut *reader,
                    left: file.size,
                    crc: file.crc.filter(|_| is_wanted).map(|crc| (crc, 0)),
                };
                if is_wanted {
                    visit(*index, file, &mut part)?;
                }
                while part.left > 0 {
                    let count = part.fill_buf()?.len();
                    part.consume(count);
                }
                if part.crc.is_some_and(|(wanted, crc)| wanted != crc) {
                    return Err(damaged(&format!("{} is damaged", file.name)));
                }
            }
        }
        Ok(())
    }
}

impl Folder {
    /// Decodes the folder from its packed bytes.
    pub fn decode<'a>(&self, packed: impl BufRead + 'a) -> io::Result<Box<dyn BufRead + 'a>> {
        let size = self.size;
        let unsupported = |what: &str| io::Error::new(io::ErrorKind::Unsupported, what);
        let wrong = || damaged("The 7z archive's header is damaged");
        Ok(match self.method {
            Method::Copy => Box::new(packed),
            Method::Lzma { properties, window } => {
                let decoder = LzmaDecoder::new(properties, window).ok_or_else(wrong)?;
                Box::new(Reader::new(packed, decoder, size))
            }
            Method::Lzma2 { window } => {
                Box::new(Reader::new(packed, Lzma2Decoder::with_window(window), size))
            }
            Method::Ppmd { order, memory } => {
                let decoder = PpmdDecoder::new(order, memory)?;
                Box::new(Reader::new(packed, decoder, size))
            }
            Method::Bzip2 => Box::new(Reader::new(packed, Bzip2Decoder::new(), size)),
            Method::Deflate => Box::new(Reader::new(packed, Inflater::new(), size)),
            Method::Encrypted => {
                return Err(unsupported("Password-protected archives are not supported"));
            }
            Method::Executable | Method::Unknown => {
                return Err(unsupported(
                    "The 7z archive uses an unsupported compression method",
                ));
            }
        })
    }
}

/// One file's part of a folder's output.
struct Part<'a> {
    reader: &'a mut dyn BufRead,
    left: u64,
    /// The checksum the file should have, and that of what was read.
    crc: Option<(u32, u32)>,
}

impl BufRead for Part<'_> {
    fn fill_buf(&mut self) -> io::Result<&[u8]> {
        if self.left == 0 {
            return Ok(&[]);
        }
        let bytes = self.reader.fill_buf()?;
        if bytes.is_empty() {
            return Err(damaged("The 7z archive's data is cut off"));
        }
        Ok(&bytes[..usize::try_from(self.left).map_or(bytes.len(), |left| left.min(bytes.len()))])
    }

    fn consume(&mut self, count: usize) {
        if let (Some((_, crc)), Ok(bytes)) = (&mut self.crc, self.reader.fill_buf()) {
            *crc = crc32(&bytes[..count], *crc);
        }
        self.reader.consume(count);
        self.left -= count as u64;
    }
}

impl Read for Part<'_> {
    fn read(&mut self, bytes: &mut [u8]) -> io::Result<usize> {
        let count = self.fill_buf()?.read(bytes)?;
        self.consume(count);
        Ok(count)
    }
}
