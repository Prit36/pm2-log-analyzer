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

- `decompress/`: the decoders are upstream's code without the entry points,
  fields and diagnostics that nothing here reaches. The RAR4 decode thread,
  off by default upstream, the adaptive RAR5 mode and the `tracing` calls are
  gone as well.
- `signature.rs`, `path.rs`, `vint.rs`: the parts still in use.

## Rewritten

- `archive.rs`, `rar4.rs`, `rar5.rs`, `types.rs`, `error.rs`, `limits.rs`: the
  same formats, limits and error messages in one place each.
- `hash.rs`: checksums run while the data is written. CRC-32 comes from
  `wasm/simd-core`, which is about 5x faster than `crc32fast` in Wasm; BLAKE2sp runs on its own thread for members of 8 MiB or more.
- `blake2sp.rs`: replaces `blake2s_simd`, whose only browser path is scalar.

## Added

- `decompress/lz/split.rs`: one RAR5 member decoded by workers that share no
  memory, for the browser, which has no threads. RAR5 blocks start at byte
  boundaries with their sizes in their headers, and a block with Huffman
  tables needs nothing from earlier blocks to be read, so `SegmentDecoder`
  turns runs of whole blocks into operation tapes anywhere, and `SplitMember`
  (from `RarArchive::split_member`) applies them in order, or decodes a run
  itself, and checks the member's checksum in `RarArchive::finish_split`.
- Decoded blocks are a compact tape of `u32` words with byte-native literal
  runs instead of one enum per operation, and the apply loop copies without
  per-operation checks while nothing can need them: no filter queued, and
  room before the flush border, the decode limit and the end of the ring. A
  tape from another worker is bounds-checked as it is read.
- The RAR5 apply loop uses techniques from
  [rarchive](https://github.com/gelenmedya/rarchive) (no code is copied). Each
  head word carries the literal count before its match, so a match costs one
  dispatch. Matches that read the previous lap of the ring stay on the fast
  path. The ring is 64 bytes longer than the dictionary and the allocation 16
  bytes longer than the ring, so the fast path can copy matches and short
  literal runs 16 bytes at a time: the extra bytes it writes lie more than a
  dictionary behind every later match and are overwritten before they are
  flushed. Validity checks still use the dictionary size.

## Removed

Passwords and decryption, split volumes, recovery records, writing files and
links to disk, progress hooks, and archives that are still arriving. Opening
an archive with encrypted headers or extracting an encrypted member is an
error.

## Behaviour that differs from upstream

- RAR4 browser timestamps go through JavaScript `Date`, which keeps the local
  time zone and daylight saving rules.
- Browser builds leave out `rayon`: `lz/no_threads.rs` stands in for it, because
  members decode on one thread there.
- A header cut off inside its first seven bytes is an error.
- Single-threaded RAR5 decoding stops when the input ends inside a block.
  Upstream loops forever there, so a damaged file froze the browser import.
- `DecodeMode::Serial` stages its input like the parallel decoder and decodes
  blocks with the bounded block reader, which is about 15% faster in Wasm than
  upstream's streaming reader. Wasm builds leave that reader out for RAR5.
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
