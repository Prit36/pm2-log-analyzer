//! Reading 7z, xz, bzip2, gzip and TAR archives.

pub mod bzip2;
mod lzma;
mod ppmd;
mod reader;
pub mod sevenz;
pub mod tar;
pub mod xz;

pub use bzip2::Bzip2Decoder;
pub use lzma::{Lzma2Decoder, LzmaDecoder, decode_lzma2, lzma2_parts};
pub use ppmd::{PpmdDecoder, RarPpmd, Stop};
pub use reader::Reader;
pub use xz::XzDecoder;

use inflate_core::{Gunzip, Inflater, WINDOW};
use std::io;

/// Whether a file is an archive by its name.
pub fn has_archive_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    [
        ".rar", ".7z", ".tar", ".tar.gz", ".tgz", ".tar.bz2", ".tbz", ".tbz2", ".tar.xz", ".txz",
    ]
    .iter()
    .any(|suffix| lower.ends_with(suffix))
}

/// Whether a file cannot hold a log to show: hidden files, macOS metadata and error logs.
/// The browser decides the same in `isIgnoredFile`.
pub fn is_ignored_file(path: &str) -> bool {
    let path = path.to_ascii_lowercase();
    let name = path.rsplit(['/', '\\']).next().unwrap_or(&path);
    name.starts_with('.')
        || name.starts_with("__macosx")
        || path.starts_with("__macosx/")
        || path.starts_with("__macosx\\")
        || (name.contains("error") && !name.ends_with(".zip") && !has_archive_name(name))
}

fn damaged(what: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, what)
}

/// Why a decoder cannot go on.
#[derive(Debug, PartialEq)]
pub enum Fault {
    /// The data is damaged, or cut off where no more input follows.
    Damaged,
    Unsupported(&'static str),
}

impl From<()> for Fault {
    fn from((): ()) -> Self {
        Self::Damaged
    }
}

/// Memory that a decoder writes to and copies earlier output from: all of the output, or a
/// ring that starts over at its end.
pub struct Output<'a> {
    pub bytes: &'a mut [u8],
    /// Where the next byte goes.
    pub at: usize,
    /// Where to stop for now.
    pub limit: usize,
    /// How far back a copy may reach. A ring has to be larger by `COPY_SLACK`.
    pub reach: usize,
}

/// Why a decoder stopped.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Status {
    /// The next step takes so many bytes of input, with those that were left.
    NeedInput(usize),
    /// The output is at its limit.
    NeedRoom,
    /// The next step copies from up to so far back. All output so far has to be read, as it
    /// makes way for a new window.
    NeedWindow(usize),
    /// The stream has ended.
    Done,
}

/// A decoder that takes its input in pieces and can stop anywhere in its output.
pub trait Decode {
    /// How many bytes have to stay in front of the output, for a decoder that cannot copy
    /// across the end of a ring.
    const HISTORY: usize = 0;

    /// Returns how many bytes of `input` were used; the rest has to come again. `more` tells
    /// that other input follows.
    fn run(
        &mut self,
        input: &[u8],
        more: bool,
        output: &mut Output,
    ) -> Result<(usize, Status), Fault>;
}

impl From<Fault> for io::Error {
    fn from(fault: Fault) -> Self {
        match fault {
            Fault::Damaged => damaged("The data is damaged"),
            Fault::Unsupported(what) => {
                Self::new(io::ErrorKind::Unsupported, format!("It uses {what}"))
            }
        }
    }
}

/// The decoders of `inflate-core` as this crate's.
macro_rules! deflate {
    ($($decoder:ty),*) => {$(
        impl Decode for $decoder {
            const HISTORY: usize = WINDOW;

            fn run(
                &mut self,
                input: &[u8],
                more: bool,
                output: &mut Output,
            ) -> Result<(usize, Status), Fault> {
                if output.reach < WINDOW {
                    return Ok((0, Status::NeedWindow(WINDOW)));
                }
                let out = &mut output.bytes[..output.limit];
                let (used, status) = self.run(input, more, out, &mut output.at)?;
                let status = match status {
                    // More than any header takes but one with a long name or comment.
                    inflate_core::Status::NeedInput => {
                        Status::NeedInput(((input.len() - used) * 2).max(1024))
                    }
                    inflate_core::Status::NeedRoom => Status::NeedRoom,
                    inflate_core::Status::Done => Status::Done,
                };
                Ok((used, status))
            }
        }
    )*};
}

deflate!(Inflater, Gunzip);
