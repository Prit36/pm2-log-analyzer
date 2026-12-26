/** An entry as the directory at the end of a ZIP file describes it. */
type ZipEntry = {
  path: string;
  isFolder: boolean;
  /** False if it is encrypted or compressed in another way than Deflate. */
  isReadable: boolean;
  isDeflated: boolean;
  /** Of the uncompressed bytes. */
  crc32: number;
  compressedSize: number;
  size: number;
  /** From its local header to the end of its bytes, or a little further. */
  start: number;
  end: number;
};

/** A file, or an archive in another one, which is in memory. */
export type Bytes = Blob | ArrayBuffer;

export const sizeOf = (bytes: Bytes) =>
  bytes instanceof ArrayBuffer ? bytes.byteLength : bytes.size;

/** Without a copy of the rest; a negative start counts from the end. */
export const readBytes = async (bytes: Bytes, start: number, end?: number) =>
  bytes instanceof ArrayBuffer ? bytes.slice(start, end) : bytes.slice(start, end).arrayBuffer();

const DIRECTORY_END = 0x06054b50;
const ZIP64_LOCATOR = 0x07064b50;
const ZIP64_END = 0x06064b50;
const DIRECTORY_ENTRY = 0x02014b50;
/** ZIP64 locator, end record and the longest possible comment. */
const TAIL_BYTES = 20 + 22 + 0xffff;

/** A ZIP64 value; sizes past 2^53 do not occur. */
const readUint64 = (view: DataView, offset: number) => Number(view.getBigUint64(offset, true));

/** Where the entry's ZIP64 extra field starts in the directory, if it has one. */
function findZip64Extra(view: DataView, start: number, end: number): number | undefined {
  for (let at = start; at + 4 <= end; at += 4 + view.getUint16(at + 2, true)) {
    if (view.getUint16(at, true) === 1) return at + 4;
  }
  return undefined;
}

/** Where the directory is and how many entries it has. */
async function findDirectory(zip: Bytes, tail: DataView) {
  let at = tail.byteLength - 22;
  while (at >= 0 && tail.getUint32(at, true) !== DIRECTORY_END) at--;
  if (at < 0) return undefined;
  const directory = {
    count: tail.getUint16(at + 10, true),
    size: tail.getUint32(at + 12, true),
    start: tail.getUint32(at + 16, true),
  };
  // An archive past the limits of these fields has a ZIP64 record with the real values.
  const locator = at - 20;
  if (locator >= 0 && tail.getUint32(locator, true) === ZIP64_LOCATOR) {
    const start = readUint64(tail, locator + 8);
    const record = new DataView(await readBytes(zip, start, start + 56));
    if (record.byteLength === 56 && record.getUint32(0, true) === ZIP64_END) {
      directory.count = readUint64(record, 32);
      directory.size = readUint64(record, 40);
      directory.start = readUint64(record, 48);
    }
  }
  return directory;
}

/** The entries of a ZIP file. Fails if it has no directory. */
export async function readZipDirectory(zip: Bytes): Promise<ZipEntry[]> {
  const zipSize = sizeOf(zip);
  const tailStart = Math.max(0, zipSize - TAIL_BYTES);
  const tail = await readBytes(zip, tailStart, zipSize);
  const directory = await findDirectory(zip, new DataView(tail));
  if (!directory || directory.start + directory.size > zipSize) {
    throw new Error("The ZIP file has no directory");
  }

  const { count, start, size } = directory;
  const isInTail = start >= tailStart;
  const buffer = isInTail ? tail : await readBytes(zip, start, start + size);
  const view = new DataView(buffer);
  const decoder = new TextDecoder();
  const entries: ZipEntry[] = [];
  let at = isInTail ? start - tailStart : 0;
  const limit = at + size;
  while (entries.length < count) {
    if (at + 46 > limit || view.getUint32(at, true) !== DIRECTORY_ENTRY)
      throw new Error("Incomplete ZIP directory");
    const isEncrypted = (view.getUint16(at + 8, true) & 1) !== 0;
    const method = view.getUint16(at + 10, true);
    let compressedSize = view.getUint32(at + 20, true);
    let entrySize = view.getUint32(at + 24, true);
    const nameLength = view.getUint16(at + 28, true);
    const extraLength = view.getUint16(at + 30, true);
    const commentLength = view.getUint16(at + 32, true);
    let entryStart = view.getUint32(at + 42, true);

    // The ZIP64 field holds only the values that do not fit above, in this order.
    const extraStart = at + 46 + nameLength;
    if (extraStart + extraLength + commentLength > limit)
      throw new Error("Incomplete ZIP directory entry");
    let zip64 = findZip64Extra(view, extraStart, extraStart + extraLength);
    if (zip64 !== undefined) {
      if (entrySize === 0xffffffff) {
        entrySize = readUint64(view, zip64);
        zip64 += 8;
      }
      if (compressedSize === 0xffffffff) {
        compressedSize = readUint64(view, zip64);
        zip64 += 8;
      }
      if (entryStart === 0xffffffff) entryStart = readUint64(view, zip64);
    }

    const path = decoder.decode(new Uint8Array(buffer, at + 46, nameLength));
    // Local extra fields can be longer than the directory's. Bound the slice by the next
    // header when entries are in file order. The decoder uses the actual local lengths.
    const previous = entries.at(-1);
    if (previous && previous.start < entryStart) previous.end = Math.min(previous.end, entryStart);
    entries.push({
      path,
      isFolder: path.endsWith("/"),
      isReadable: !isEncrypted && (method === 0 || method === 8),
      isDeflated: method === 8,
      crc32: view.getUint32(at + 16, true),
      compressedSize,
      size: entrySize,
      start: entryStart,
      end: Math.min(start, entryStart + 30 + nameLength + 0xffff + compressedSize),
    });
    at = extraStart + extraLength + commentLength;
  }
  return entries;
}
