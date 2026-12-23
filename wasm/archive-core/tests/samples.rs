//! Decodes small archives made by 7-Zip, xz and bzip2 that all hold the same text.

use archive_core::{Bzip2Decoder, Reader, XzDecoder, bzip2, sevenz, tar, xz};
use std::io::{self, BufRead, Read};

fn text() -> Vec<u8> {
    let line = |i: usize| {
        let (day, minute, second) = (i % 28 + 1, i * 7 % 60, i * 13 % 60);
        let (milliseconds, user, time) = (i * 97 % 1000, i * 7919 % 10007, i * 31 % 977);
        format!(
            "2026-01-{day:02} 10:{minute:02}:{second:02}.{milliseconds:03} \
             GET /api/v1/users/{user} 200 {time}ms\n"
        )
    };
    (0..400).map(line).collect::<String>().into_bytes()
}

fn read_from(archive: &[u8]) -> impl FnMut(u64, &mut [u8]) -> io::Result<()> {
    |at, bytes| (&archive[at as usize..]).read_exact(bytes)
}

fn read_7z(archive: &[u8]) -> io::Result<Vec<Vec<u8>>> {
    let index = sevenz::Archive::read(archive.len() as u64, read_from(archive))?;
    let mut files = Vec::new();
    index.visit(
        |_| true,
        |folder| folder.decode(&archive[folder.start as usize..][..folder.packed as usize]),
        |_, _, reader| {
            files.push(Vec::new());
            reader.read_to_end(files.last_mut().unwrap()).map(drop)
        },
    )?;
    Ok(files)
}

fn check_tar(reader: impl BufRead) {
    let mut archive = tar::Tar::new(reader);
    assert!(!archive.next_entry().unwrap().unwrap().is_file);
    let long_name = format!("logs/{}out.log", "service-".repeat(15));
    for (name, size) in [("api-out.log", usize::MAX), (&long_name, 5000)] {
        let entry = archive.next_entry().unwrap().unwrap();
        assert!(entry.is_file && entry.name == name);
        let mut bytes = Vec::new();
        archive.read_to_end(&mut bytes).unwrap();
        assert!(bytes == text()[..size.min(text().len())]);
    }
    assert!(archive.next_entry().unwrap().is_none());
}

#[test]
fn reads_7z() {
    for archive in [
        &include_bytes!("samples/lzma.7z")[..],
        include_bytes!("samples/lzma2.7z"),
        include_bytes!("samples/ppmd.7z"),
        include_bytes!("samples/bzip2.7z"),
        include_bytes!("samples/deflate.7z"),
    ] {
        assert!(read_7z(archive).unwrap() == [text(), text()[..5000].to_vec()]);
        // Damage anywhere is noticed, as is a missing end.
        for at in (0..archive.len())
            .step_by(37)
            .filter(|at| !(6..8).contains(at))
        {
            let mut damaged = archive.to_vec();
            damaged[at] ^= 0x10;
            assert!(read_7z(&damaged).is_err(), "byte {at}");
        }
        assert!(read_7z(&archive[..archive.len() - 1]).is_err());
    }
}

#[test]
fn reads_bzip2() {
    let packed = include_bytes!("samples/gnu.tar.bz2");
    // Small pieces of input make the decoder wait at every step.
    let pieces = io::BufReader::with_capacity(7, &packed[..]);
    check_tar(Reader::new(pieces, Bzip2Decoder::new(), u64::MAX));

    let mut marks = Vec::new();
    bzip2::scan(packed, |bit, is_end| marks.push((bit, is_end)));
    let [(32, false), (end, true)] = marks[..] else {
        panic!("{marks:?}");
    };
    assert!(bzip2::BlockDecoder::new().decode(packed, 32).ok() == Some(end));
}

#[test]
fn reads_xz() {
    let packed = include_bytes!("samples/pax.tar.xz");
    let pieces = io::BufReader::with_capacity(7, &packed[..]);
    check_tar(Reader::new(pieces, XzDecoder::new(), u64::MAX));

    let blocks = xz::blocks(packed.len() as u64, 16 << 20, read_from(packed));
    let (check, blocks) = blocks.unwrap().unwrap();
    assert!(blocks.len() > 1);
    let mut whole = Vec::new();
    for block in blocks {
        let start = whole.len();
        whole.resize(start + block.size as usize, 0);
        let input = &packed[block.start as usize..][..block.length as usize];
        let decoded = XzDecoder::new().decode_block(input, check, &mut whole[start..]);
        assert!(decoded.is_ok());
    }
    check_tar(&whole[..]);
    assert!(
        tar::list(whole.len() as u64, read_from(&whole))
            .unwrap()
            .len()
            == 3
    );
}
