# Reduced copy of unrar-rs

Based on the published `unrar-rs` 0.11.0 package from crates.io.
Upstream repository: https://github.com/scryer-media/rarpar

Published package SHA-256:
`374d56427700534ae07ae77280b6d95071ab11b02d1737493e02e425d20b00bf`

Both apps use this copy: the browser through `wasm/rar-core`, the desktop app
directly. It keeps what they call and nothing else: open a single-volume
RAR 1.4, RAR4 or RAR5 archive, list its members, and stream one member at a
time into a writer, in solid archives too.

Only `x86_64-pc-windows-msvc` and `wasm32-unknown-unknown` are supported. Code
for other platforms was removed.

## Kept from upstream

- `decompress/`: apart from the RAR5 block decoder (see below), the decoders are
  upstream's code without the entry points, fields and diagnostics that nothing
  here reaches. The RAR4 decode thread,
  off by default upstream, the adaptive RAR5 mode and the `tracing` calls are
  gone as well.
- `signature.rs`, `path.rs`, `vint.rs`: the parts still in use.

## Rewritten

- `archive.rs`, `rar4.rs`, `rar5.rs`, `types.rs`, `error.rs`, `limits.rs`: the
  same formats, limits and error messages in one place each.
- `hash.rs`: checksums run while the data is written. CRC-32 comes from
  `wasm/simd-core`, which is about 5x faster than `crc32fast` in Wasm; BLAKE2sp runs on its own thread for members of 8 MiB or more.
- `decompress/lz/mod.rs`, `tape.rs`, `split.rs`, `staged_input.rs`: the RAR5
  block decoder. All of its modes, on one thread, on all threads and in the
  browser's workers, now turn blocks into the same operation tapes and apply them
  with the same loop. Upstream's streaming reader, its batch planner and its
  parallel decoder are gone. The latter gave other bytes than its serial decoder
  for 4 of 6,500 generated archives; the new modes all agree with the serial one.
- `blake2sp.rs`: replaces `blake2s_simd`, whose only browser path is scalar.

## Added

- `decompress/lz/split.rs`: one RAR5 member decoded by workers that share no
  memory, for the browser, which has no threads. RAR5 blocks start at byte
  boundaries with their sizes in their headers, and a block with Huffman
  tables needs nothing from earlier blocks to be read, so `SegmentDecoder`
  turns runs of whole blocks into operation tapes anywhere, and `SplitMember`
  (from `RarArchive::split_member`) applies them in order, or decodes a run
  itself, and checks the member's checksum in `RarArchive::finish_split`.
- A tape is a list of `u32` words with byte-native literal runs. Each head word
  carries the literal count before its match, so a match costs one dispatch (a
  technique from [rarchive](https://github.com/gelenmedya/rarchive); no code is
  copied). The apply loop copies without per-operation checks while nothing can
  need them: no filter queued, and room before the flush border, the decode limit
  and the end of the ring. A tape from another worker is bounds-checked as it is
  read. The ring is `COPY_SLACK` bytes longer than the dictionary and the
  allocation as much longer than the ring, so the loop can copy in wide steps: the
  extra bytes it writes lie more than a dictionary behind every later match and are
  overwritten before they are flushed. Validity checks still use the dictionary size.
- `decompress/lz/ring.rs`: a writer can keep the decoded bytes it was given
  (`Keeper`, `Span`) and read them in the dictionary itself while the decoder goes
  on, so the desktop app parses a log without copying it.
- `RarArchive::open_bytes` reads an archive that is in memory in place, and
  `Entry::copy_unchecked` and `leaves_crc32` leave the CRC-32 of a member to the
  caller, which computes it on the threads that parse the bytes.

## Removed

Passwords and decryption, split volumes, recovery records, writing files and
links to disk, progress hooks, and archives that are still arriving. Opening
an archive with encrypted headers or extracting an encrypted member is an
error.

## Behaviour that differs from upstream

- Members decode on `wasm/pool-core` instead of `rayon`. Browser builds leave
  threads out, because members decode on one thread or in several workers there.
- File times are not read: the app shows none.
- A header cut off inside its first seven bytes is an error.
- Single-threaded RAR5 decoding stops when the input ends inside a block.
  Upstream loops forever there, so a damaged file froze the browser import.
- After a damaged member of a solid archive, the later ones can fail or give other
  bytes than upstream. Neither is reliable, because they copy from the damaged one.
- Skipping a member of a solid archive decodes it without checking its
  checksum, and links in solid archives can be skipped.
- RAR 1.4 checksums are verified in solid archives too.
- A member of unknown size reports the bytes written, not the size limit.
- Header checksum mismatches are ignored. Upstream only logged them.
- Decoded output is flushed every 256 KiB instead of 4 MiB, while it is
  still in the CPU cache. Writers get smaller pieces; the bytes are the same.
- Member names are not converted to Unicode NFC.

The complete upstream license is preserved in `LICENSE`: Apache-2.0 plus the
UnRAR decompression restriction. Binary redistributions must retain its related
license information.
