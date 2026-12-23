//! Archives that are read from a browser file, through a callback that fills a buffer.

use archive_core::{Bzip2Decoder, Reader, XzDecoder, sevenz, tar};
use inflate_core::Gunzip;
use js_core::Function;
use json_core::to_json;
use std::io::{self, BufRead, BufReader, Read};

const WINDOW: usize = 1024 * 1024;

/// A browser file.
pub(crate) struct Blob {
    pub length: u64,
    /// Gets an offset and the bytes to fill.
    pub read: Function,
}

impl Blob {
    fn stream(&self, start: u64, length: u64) -> impl BufRead {
        let end = start.saturating_add(length).min(self.length);
        BufReader::with_capacity(
            WINDOW,
            BlobReader {
                blob: self,
                at: start,
                end,
            },
        )
    }
}

struct BlobReader<'a> {
    blob: &'a Blob,
    at: u64,
    end: u64,
}

impl Read for BlobReader<'_> {
    fn read(&mut self, output: &mut [u8]) -> io::Result<usize> {
        let count = self.end.saturating_sub(self.at).min(output.len() as u64) as usize;
        if count != 0 {
            self.blob.read.read(self.at, &mut output[..count])?;
            self.at += count as u64;
        }
        Ok(count)
    }
}

struct TarEntry {
    name: String,
    size: u64,
    offset: u64,
    directory: bool,
}

to_json!(snake_case TarEntry { name, size, offset, directory });

js_core::export! {
    /// Lists the entries of an uncompressed TAR archive.
    pub fn inspect_tar_blob(length: f64, read: Function) -> io::Result<String> {
        // Small files are close to each other, so their headers come with one read.
        const PIECE: u64 = 64 * 1024;
        let blob = Blob {
            length: length as u64,
            read,
        };
        let (mut piece, mut piece_at) = (Vec::new(), 0);
        let entries = tar::list(blob.length, |at, bytes| {
            let end = at + bytes.len() as u64;
            if at < piece_at || end > piece_at + piece.len() as u64 {
                piece_at = at;
                piece.resize(
                    PIECE.max(bytes.len() as u64).min(blob.length - at) as usize,
                    0,
                );
                blob.read.read(at, &mut piece)?;
            }
            bytes.copy_from_slice(&piece[(at - piece_at) as usize..][..bytes.len()]);
            Ok(())
        });
        let entry = |(entry, offset): (tar::Entry, u64)| TarEntry {
            name: entry.name,
            size: entry.size,
            offset,
            directory: !entry.is_file,
        };
        let entries: Vec<_> = entries?
            .into_iter()
            .map(entry)
            .collect();
        Ok(json_core::to_string(&entries))
    }
}

/// Where the entries of an archive go.
pub(crate) struct Output {
    /// Gets an entry's name and size, then `chunk` gets its bytes.
    pub begin: Function,
    pub chunk: Function,
    pub commit: Function,
    /// Gets the name of an entry that holds no log.
    pub skipped: Function,
    pub total: u64,
}

impl Output {
    pub fn begin(&self, name: &str, size: u64) -> io::Result<()> {
        if size > 0x7fff_ffff {
            return Err(io::Error::other(format!(
                "Archive entry exceeds the browser size limit: {name}"
            )));
        }
        self.begin.text(name, size)
    }

    pub fn chunk(&mut self, bytes: &[u8]) -> io::Result<()> {
        self.chunk.bytes(bytes)?;
        self.total += bytes.len() as u64;
        Ok(())
    }

    pub fn commit(&self) -> io::Result<()> {
        self.commit.call()
    }

    pub fn skip(&self, name: &str) -> io::Result<()> {
        self.skipped.text(name, 0)
    }

    fn entry(&mut self, name: &str, size: u64, reader: &mut dyn BufRead) -> io::Result<()> {
        self.begin(name, size)?;
        loop {
            let bytes = reader.fill_buf()?;
            let count = bytes.len();
            if count == 0 {
                return self.commit();
            }
            self.chunk(bytes)?;
            reader.consume(count);
        }
    }
}

/// Whether an entry may hold a log.
pub(crate) fn is_wanted(name: &str, size: u64) -> bool {
    size != 0 && !name.starts_with("__MACOSX/") && super::classify_by_name(name) != Some("skip")
}

struct ManifestEntry {
    name: String,
    size: u64,
    directory: bool,
}

to_json!(snake_case ManifestEntry { name, size, directory });

fn extract_7z(blob: &Blob, output: &mut Output, on_manifest: &Function) -> io::Result<()> {
    let archive = sevenz::Archive::read(blob.length, |at, bytes| blob.read.read(at, bytes))?;
    let entry = |file: &sevenz::File| ManifestEntry {
        name: file.name.clone(),
        size: file.size,
        directory: file.folder.is_none(),
    };
    let manifest: Vec<_> = archive.files.iter().map(entry).collect();
    on_manifest.text(&json_core::to_string(&manifest), 0)?;

    let wanted =
        |file: &sevenz::File| is_wanted(&file.name, file.size) && !archive.is_executable(file);
    for file in archive.files.iter().filter(|file| !wanted(file)) {
        output.skip(&file.name)?;
    }
    archive.visit(
        wanted,
        |folder| folder.decode(blob.stream(folder.start, folder.packed)),
        |_, file, reader| output.entry(&file.name, file.size, reader),
    )
}

fn extract_tar(blob: &Blob, format: &str, output: &mut Output) -> io::Result<()> {
    let source = blob.stream(0, blob.length);
    let reader: Box<dyn BufRead> = match format {
        "gz" => Box::new(Reader::new(source, Gunzip::new(), u64::MAX)),
        "bz2" => Box::new(Reader::new(source, Bzip2Decoder::new(), u64::MAX)),
        "xz" => Box::new(Reader::new(source, XzDecoder::new(), u64::MAX)),
        _ => Box::new(source),
    };
    let mut archive = tar::Tar::new(reader);
    while let Some(entry) = archive.next_entry()? {
        if entry.is_file && is_wanted(&entry.name, entry.size) {
            output.entry(&entry.name, entry.size, &mut archive)?;
        } else {
            output.skip(&entry.name)?;
        }
    }
    Ok(())
}

js_core::export! {
    /// Decodes a whole 7z archive, or a TAR one that may be compressed. Returns how many bytes
    /// its logs have.
    #[allow(clippy::too_many_arguments)]
    pub fn extract_archive_stream(
        length: f64,
        format: &str,
        read: Function,
        begin: Function,
        chunk: Function,
        commit: Function,
        skipped: Function,
        on_manifest: Function,
    ) -> io::Result<f64> {
        let blob = Blob {
            length: length as u64,
            read,
        };
        let mut output = Output {
            begin,
            chunk,
            commit,
            skipped,
            total: 0,
        };
        match format {
            "7z" => extract_7z(&blob, &mut output, &on_manifest),
            _ => extract_tar(&blob, format, &mut output),
        }?;
        Ok(output.total as f64)
    }
}
