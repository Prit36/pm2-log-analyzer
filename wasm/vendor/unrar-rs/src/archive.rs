//! RarArchive: open, list members, and stream one member at a time.

use std::io::{self, Cursor, Read, Seek, SeekFrom, Write};
use std::sync::Arc;

use crate::DecodeMode;
use crate::decompress::lz::ring::Keeper;
use crate::decompress::lz::split::SplitMember;
use crate::decompress::lz::{self, LzDecoder};
use crate::decompress::rar4_old::{self, Rar4Decoder};
use crate::error::{RarError, RarResult};
use crate::hash::{Checksums, HashingWriter};
use crate::limits::{MAX_DICT_SIZE, MAX_MEMBER_DATA_SIZE, RAR_PPMD_MAX_ARENA_SIZE};
use crate::types::{ArchiveFormat, Checksum, CompressionMethod, FileHeader, MemberInfo};
use crate::{rar4, rar5, signature};

const STORE_COPY_BUFFER_BYTES: usize = 4 * 1024 * 1024;

/// Trait alias for Read + Seek so we can use trait objects.
trait ReadSeek: Read + Seek + Send {}
impl<T: Read + Seek + Send> ReadSeek for T {}

/// A parsed single-volume RAR archive.
pub struct RarArchive {
    reader: Box<dyn ReadSeek>,
    /// The archive's bytes, if they are in memory.
    bytes: Option<Arc<dyn AsRef<[u8]> + Send + Sync>>,
    format: ArchiveFormat,
    is_solid: bool,
    more_volumes: bool,
    members: Vec<FileHeader>,
    decode_mode: DecodeMode,
    /// Decoders are kept between members: solid ones carry their dictionary
    /// over, the others reuse the allocated window.
    rar5_decoder: Option<LzDecoder>,
    rar4_decoder: Option<Rar4Decoder>,
    keeper: Option<Keeper>,
    /// The member a solid archive has to decode next.
    solid_next_index: usize,
    /// The member that left the solid decoder mid-stream, and why. The
    /// dictionary no longer matches any member boundary then, so every later
    /// solid member is refused.
    solid_poison: Option<(usize, String)>,
}

/// Bytes that a reader shares.
struct Shared(Arc<dyn AsRef<[u8]> + Send + Sync>);

impl AsRef<[u8]> for Shared {
    fn as_ref(&self) -> &[u8] {
        (*self.0).as_ref()
    }
}

impl RarArchive {
    /// [`open`](Self::open) for an archive in memory, whose packed data then is not copied.
    pub fn open_bytes(bytes: impl AsRef<[u8]> + Send + Sync + 'static) -> RarResult<Self> {
        let bytes: Arc<dyn AsRef<[u8]> + Send + Sync> = Arc::new(bytes);
        let archive = Self::open(Cursor::new(Shared(bytes.clone())))?;
        Ok(Self {
            bytes: Some(bytes),
            ..archive
        })
    }

    /// Open an archive and read its headers.
    pub fn open(reader: impl Read + Seek + Send + 'static) -> RarResult<Self> {
        let mut reader: Box<dyn ReadSeek> = Box::new(reader);
        reader.seek(SeekFrom::Start(0))?;
        let format = signature::read_signature(&mut reader)?;
        let headers = match format {
            ArchiveFormat::Rar14 => rar4::parse_rar14_headers(&mut reader)?,
            ArchiveFormat::Rar4 => rar4::parse_headers(&mut reader)?,
            ArchiveFormat::Rar5 => rar5::parse_headers(&mut reader)?,
        };
        Ok(Self {
            reader,
            bytes: None,
            format,
            is_solid: headers.is_solid,
            more_volumes: headers.more_volumes,
            members: headers.files,
            decode_mode: DecodeMode::Auto,
            rar5_decoder: None,
            rar4_decoder: None,
            keeper: None,
            solid_next_index: 0,
            solid_poison: None,
        })
    }

    /// Choose whether members may be decoded on several threads.
    pub fn set_decode_mode(&mut self, mode: DecodeMode) {
        self.decode_mode = mode;
    }

    /// Whether members share one dictionary and must be consumed in order.
    pub fn is_solid(&self) -> bool {
        self.is_solid
    }

    /// Whether the archive continues in another volume.
    pub fn more_volumes(&self) -> bool {
        self.more_volumes
    }

    /// Whether the member stored under `raw_name` ends in this volume.
    pub fn is_extractable(&self, raw_name: &str) -> bool {
        self.members
            .iter()
            .find(|member| member.name == raw_name)
            .is_some_and(|member| !member.split_after)
    }

    /// List the members in index order. Nothing is decompressed.
    pub fn entries(&self) -> impl Iterator<Item = MemberInfo> + '_ {
        self.members.iter().map(|member| MemberInfo {
            name: crate::path::sanitize_member_path(self.format, member.host_os, &member.name),
            raw_name: member.name.clone(),
            unpacked_size: member.unpacked_size,
            compressed_size: member.data_size,
            is_directory: member.is_directory,
            crc32: match member.checksum {
                Some(Checksum::Crc32(crc)) => Some(crc),
                _ => None,
            },
            compression: member.compression,
            is_encrypted: member.is_encrypted,
            is_symlink: member.is_symlink,
            is_hardlink: member.is_hardlink,
            is_file_copy: member.is_file_copy,
        })
    }

    /// Where the raw bytes of a stored member are in the archive, when they need
    /// no decoding, decryption, or BLAKE2sp check.
    pub fn stored_range(&self, index: usize) -> Option<StoredRange> {
        let member = self.members.get(index)?;
        let info = &member.compression;
        let is_plain = !self.is_solid
            && !info.solid
            && info.method == CompressionMethod::Store
            && !member.is_encrypted
            && !member.is_directory
            && !member.is_symlink
            && !member.is_hardlink
            && !member.is_file_copy
            && !member.split_after
            && member.blake2sp.is_none()
            && matches!(member.checksum, None | Some(Checksum::Crc32(_)))
            && member.unpacked_size == Some(member.data_size)
            && check_limits(member).is_ok();
        is_plain.then_some(StoredRange {
            offset: member.data_offset,
            len: member.data_size,
            crc32: match member.checksum {
                Some(Checksum::Crc32(crc)) => Some(crc),
                _ => None,
            },
        })
    }

    /// Where the packed data of a member is, when its blocks can be decoded by
    /// several workers ([`SegmentDecoder`](crate::SegmentDecoder)): a
    /// compressed RAR5 member of known size outside a solid archive.
    pub fn split_range(&self, index: usize) -> Option<SplitRange> {
        let member = self.members.get(index)?;
        let info = &member.compression;
        let splits = info.format == ArchiveFormat::Rar5
            && !self.is_solid
            && !info.solid
            && info.method != CompressionMethod::Store
            && !member.is_encrypted
            && !member.is_directory
            && member.unpacked_size.is_some()
            && check_limits(member).is_ok();
        splits.then_some(SplitRange {
            offset: member.data_offset,
            len: member.data_size,
            version: info.version,
        })
    }

    /// Starts decoding a member from [`split_range`](Self::split_range) in
    /// segments. Hand it to [`finish_split`](Self::finish_split) at the end.
    pub fn split_member(&mut self, index: usize) -> RarResult<SplitMember> {
        let range = self.split_range(index).ok_or(RarError::CorruptArchive {
            detail: "RAR member cannot be decoded in segments".into(),
        })?;
        let member = self.members[index].clone();
        let dict_size = window_size(&member) as usize;
        let decoder = match self.rar5_decoder.take() {
            Some(mut decoder) => {
                decoder.prepare_reuse(dict_size, range.version)?;
                decoder
            }
            None => LzDecoder::try_new(dict_size, range.version, None)?,
        };
        let unpacked_size = member.unpacked_size.unwrap_or(0);
        Ok(SplitMember::new(decoder, member, unpacked_size))
    }

    /// Writes the rest of a split member and checks its checksum. Returns the
    /// bytes written for it, like [`Entry::copy_to`].
    pub fn finish_split<W: Write + ?Sized>(
        &mut self,
        mut split: SplitMember,
        writer: &mut W,
    ) -> RarResult<u64> {
        let result = split.finish(writer);
        self.rar5_decoder = Some(split.decoder);
        result
    }

    /// Lets writers keep the bytes of RAR5 members, see [`Entry::keeper`]. Call it before any
    /// member is decoded. `extra` is how many bytes they may keep at once.
    pub fn keep_output(&mut self, extra: usize) {
        self.keeper = Some(Keeper::new(extra));
    }

    /// Acquire the member at `index` (the order of [`entries`](Self::entries)).
    pub fn by_index(&mut self, index: usize) -> RarResult<Entry<'_>> {
        if index >= self.members.len() {
            return Err(RarError::MemberIndexOutOfRange {
                index,
                len: self.members.len(),
            });
        }
        Ok(Entry {
            archive: self,
            index,
        })
    }

    /// With `leaves_crc32`, the caller checks that itself.
    fn extract<W: Write + ?Sized>(
        &mut self,
        index: usize,
        writer: &mut W,
        leaves_crc32: bool,
    ) -> RarResult<u64> {
        let member = self.members[index].clone();
        if member.is_encrypted {
            return Err(RarError::EncryptedMember {
                member: member.name,
            });
        }
        check_limits(&member)?;
        let continues_dictionary = self.is_solid || member.compression.solid;
        if continues_dictionary {
            if !self.is_solid {
                return Err(RarError::CorruptArchive {
                    detail: format!("member {} is not in a solid archive", member.name),
                });
            }
            self.advance_solid_cursor_to(index)?;
            if member.is_directory {
                self.solid_next_index = index + 1;
                return Ok(0);
            }
        }

        let mut sums = Checksums::new(&member);
        if leaves_crc32 {
            sums.skip_crc32();
        }
        let written = self.decode(&member, &mut HashingWriter::new(writer, &mut sums))?;
        writer.flush()?;
        sums.verify(&member)?;
        if continues_dictionary {
            self.solid_next_index = index + 1;
        }
        Ok(written)
    }

    /// Decode the members before `index` that were not consumed, because
    /// their data is part of the shared dictionary.
    fn advance_solid_cursor_to(&mut self, index: usize) -> RarResult<()> {
        while self.solid_next_index < index {
            let member = self.members[self.solid_next_index].clone();
            check_limits(&member)?;
            if member.compression.method != CompressionMethod::Store && !member.is_directory {
                if member.is_encrypted {
                    return Err(RarError::EncryptedMember {
                        member: member.name,
                    });
                }
                self.decode(&member, &mut io::sink())?;
            }
            self.solid_next_index += 1;
        }
        Ok(())
    }

    /// Write a member's unpacked bytes, unchecked.
    fn decode(&mut self, member: &FileHeader, writer: &mut impl Write) -> RarResult<u64> {
        self.reader.seek(SeekFrom::Start(member.data_offset))?;
        let packed = PackedData {
            reader: &mut *self.reader,
            remaining: member.data_size,
        };
        let info = &member.compression;
        if info.method == CompressionMethod::Store {
            return copy_stored(packed, member.unpacked_size, writer);
        }

        let unpacked_size = member.unpacked_size.unwrap_or(MAX_MEMBER_DATA_SIZE);
        let written = if info.format.is_rar4_family() {
            Rar4Decoder::prepare_slot(
                &mut self.rar4_decoder,
                info.solid,
                window_size(member) as usize,
                info.version,
                info.method.code(),
                RAR_PPMD_MAX_ARENA_SIZE,
            )?
            .decompress_reader_to_writer(packed, unpacked_size, writer)?
        } else {
            let dict_size = window_size(member) as usize;
            let decoder = match &mut self.rar5_decoder {
                Some(decoder) if self.is_solid => {
                    decoder.ensure_solid_member_compat(dict_size, info.version)?;
                    decoder.prepare_solid_continuation();
                    decoder
                }
                Some(decoder) => {
                    decoder.prepare_reuse(dict_size, info.version)?;
                    decoder
                }
                empty => empty.insert(LzDecoder::try_new(
                    dict_size,
                    info.version,
                    self.keeper.clone(),
                )?),
            };
            // Where the member starts, there is more than its own bytes to read.
            let bytes = self
                .bytes
                .as_deref()
                .map_or(&[][..], |bytes| bytes.as_ref());
            let start = usize::try_from(member.data_offset)
                .ok()
                .and_then(|at| bytes.get(at..));
            let length = usize::try_from(member.data_size).unwrap_or(usize::MAX);
            let rest = |skipped: u64| {
                packed
                    .reader
                    .seek(SeekFrom::Start(member.data_offset + skipped))?;
                Ok(PackedData {
                    remaining: packed.remaining - skipped,
                    ..packed
                })
            };
            decoder.decompress((start.unwrap_or(&[]), length), rest, unpacked_size, writer)?
        };
        if member.unpacked_size.is_none() && written >= MAX_MEMBER_DATA_SIZE {
            return Err(RarError::ResourceLimit {
                detail: format!(
                    "member {} output size exceeded maximum {MAX_MEMBER_DATA_SIZE} bytes",
                    member.name
                ),
            });
        }
        Ok(written)
    }
}

/// The raw bytes of a stored member that needs no decoding.
#[derive(Clone, Copy, Debug)]
pub struct StoredRange {
    /// Where the data starts in the archive.
    pub offset: u64,
    pub len: u64,
    /// Optional CRC-32 stored in the member header.
    pub crc32: Option<u32>,
}

/// The packed data of a member that decodes in segments.
#[derive(Clone, Copy, Debug)]
pub struct SplitRange {
    /// Where the data starts in the archive.
    pub offset: u64,
    pub len: u64,
    /// The member's unpack version, for [`SegmentDecoder::decode`](crate::SegmentDecoder::decode).
    pub version: u8,
}

/// One member of an archive, ready to be consumed.
///
/// Members of a solid archive share one dictionary, so they must be consumed
/// in ascending index order. Asking for one further ahead decodes the members
/// in between. If a solid member fails partway through, every later one raises
/// [`RarError::SolidStatePoisoned`].
pub struct Entry<'a> {
    archive: &'a mut RarArchive,
    index: usize,
}

impl Entry<'_> {
    /// Lets the writer of [`copy_to`](Self::copy_to) keep bytes without copying them, after
    /// [`RarArchive::keep_output`].
    pub fn keeper(&self) -> Option<Keeper> {
        self.archive.keeper.clone()
    }

    /// Stream the member's verified bytes into `writer` and return how many
    /// were produced. Nothing is buffered beyond the decoder's own window.
    pub fn copy_to<W: Write + ?Sized>(self, writer: &mut W) -> RarResult<u64> {
        let index = self.index;
        self.consume(|archive| archive.extract(index, writer, false))
    }

    /// [`copy_to`](Self::copy_to), but a CRC-32 is not checked: it is returned, and the caller
    /// has to compare it with that of the bytes.
    pub fn copy_unchecked<W: Write + ?Sized>(
        self,
        writer: &mut W,
    ) -> RarResult<(u64, Option<u32>)> {
        let index = self.index;
        let crc32 = match self.archive.members[index].checksum {
            Some(Checksum::Crc32(crc32)) => Some(crc32),
            _ => None,
        };
        let written = self.consume(|archive| archive.extract(index, writer, true))?;
        Ok((written, crc32))
    }

    /// Walk past the member without producing its bytes.
    ///
    /// Costs nothing on a non-solid member. A solid one is decoded to keep the
    /// shared dictionary in step.
    pub fn skip(self) -> RarResult<()> {
        if !self.archive.is_solid {
            return Ok(());
        }
        let index = self.index;
        self.consume(|archive| archive.advance_solid_cursor_to(index + 1))
    }

    fn consume<T>(self, run: impl FnOnce(&mut RarArchive) -> RarResult<T>) -> RarResult<T> {
        let Self { archive, index } = self;
        let _decode = archive.decode_mode.enter();
        if !archive.is_solid {
            return run(archive);
        }
        if let Some((member, detail)) = &archive.solid_poison {
            return Err(RarError::SolidStatePoisoned {
                member: member.to_string(),
                detail: detail.clone(),
            });
        }
        if index < archive.solid_next_index {
            return Err(RarError::SolidOrderViolation {
                required: format!("member index {}", archive.solid_next_index),
                requested: archive.members[index].name.clone(),
            });
        }
        let result = run(archive);
        if let Err(error) = &result {
            archive.solid_poison = Some((index, error.to_string()));
        }
        result
    }
}

/// The dictionary a member is decoded with; stored members need none.
fn window_size(member: &FileHeader) -> u64 {
    let info = &member.compression;
    if info.method == CompressionMethod::Store {
        0
    } else if info.format.is_rar4_family() {
        rar4_old::effective_rar4_window_size(info.dict_size)
    } else {
        lz::effective_lz_window_size(info.dict_size)
    }
}

fn check_limits(member: &FileHeader) -> RarResult<()> {
    for (what, size) in [
        ("compressed data", member.data_size),
        ("unpacked", member.unpacked_size.unwrap_or(0)),
    ] {
        if size > MAX_MEMBER_DATA_SIZE {
            return Err(RarError::ResourceLimit {
                detail: format!(
                    "member {} {what} size {size} exceeds maximum {MAX_MEMBER_DATA_SIZE}",
                    member.name
                ),
            });
        }
    }
    let dict_size = window_size(member);
    if dict_size > MAX_DICT_SIZE {
        return Err(RarError::DictionaryTooLarge {
            size: dict_size,
            max: MAX_DICT_SIZE,
        });
    }
    Ok(())
}

/// A member's packed bytes inside the archive.
struct PackedData<'a> {
    reader: &'a mut dyn ReadSeek,
    remaining: u64,
}

impl Read for PackedData<'_> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let wanted = self.remaining.min(buf.len() as u64) as usize;
        if wanted == 0 {
            return Ok(0);
        }
        let read = self.reader.read(&mut buf[..wanted])?;
        if read == 0 {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "unexpected EOF in archive volume segment",
            ));
        }
        self.remaining -= read as u64;
        Ok(read)
    }
}

/// Copy a stored member: exactly `size` bytes, or all there are if unknown.
fn copy_stored(
    mut packed: PackedData<'_>,
    size: Option<u64>,
    writer: &mut impl Write,
) -> RarResult<u64> {
    let limit = size.unwrap_or(u64::MAX);
    if limit == 0 {
        return Ok(0);
    }
    let buf_size = (STORE_COPY_BUFFER_BYTES as u64).min(limit) as usize;
    let mut buffer = vec![0u8; buf_size];
    let mut written = 0u64;
    while written < limit {
        let wanted = (limit - written).min(buffer.len() as u64) as usize;
        let read = packed.read(&mut buffer[..wanted])?;
        if read == 0 {
            if size.is_some() {
                return Err(RarError::Io(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "unexpected EOF while copying member data",
                )));
            }
            break;
        }
        writer.write_all(&buffer[..read])?;
        written += read as u64;
    }
    Ok(written)
}
