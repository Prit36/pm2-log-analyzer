import { inflateRawSync } from "node:zlib";

/** The text of each file in a small ZIP archive. */
export function unzipEntries(archive) {
  const entries = {};
  const end = archive.lastIndexOf("PK\x05\x06");
  let at = archive.readUInt32LE(end + 16);
  for (let left = archive.readUInt16LE(end + 10); left > 0; left--) {
    const [size, nameLength, extra, comment] = [20, 28, 30, 32].map((offset) =>
      offset === 20 ? archive.readUInt32LE(at + offset) : archive.readUInt16LE(at + offset),
    );
    const local = archive.readUInt32LE(at + 42);
    const name = archive.toString("utf8", at + 46, at + 46 + nameLength);
    const start = local + 30 + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28);
    entries[name] = inflateRawSync(archive.subarray(start, start + size)).toString("utf8");
    at += 46 + nameLength + extra + comment;
  }
  return entries;
}
