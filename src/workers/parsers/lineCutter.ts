/** Lines of a log: a part of a file, or of a buffer. */
export type Lines<Source = Blob | ArrayBuffer> = { source: Source; start: number; end: number };

/** Larger chunks are cut into parts of about this size, so several threads can share them. */
const PART_BYTES = 8 * 1024 * 1024;
const NEWLINE = 10;

function concat(a: Uint8Array, b: Uint8Array): Uint8Array<ArrayBuffer> {
  const joined = new Uint8Array(a.byteLength + b.byteLength);
  joined.set(a);
  joined.set(b, a.byteLength);
  return joined;
}

const linesOf = (bytes: Uint8Array<ArrayBuffer>) => ({
  source: bytes.buffer,
  start: 0,
  end: bytes.byteLength,
});

/** Cuts the chunks of one log, which arrive in order, into parts with whole lines. */
export class LineCutter {
  /** Bytes after the last newline, waiting for the rest of their line. */
  #carry: Uint8Array<ArrayBuffer> = new Uint8Array(0);

  /** Takes over `buffer`; only the lines at its edges are copied. */
  push(buffer: ArrayBuffer): Lines<ArrayBuffer>[][] {
    const bytes = new Uint8Array(buffer);
    const end = bytes.lastIndexOf(NEWLINE) + 1;
    if (end === 0) {
      this.#carry = concat(this.#carry, bytes);
      return [];
    }
    let part: Lines<ArrayBuffer>[] = [];
    let start = 0;
    if (this.#carry.byteLength > 0) {
      start = bytes.indexOf(NEWLINE) + 1;
      part.push(linesOf(concat(this.#carry, bytes.subarray(0, start))));
    }
    this.#carry = bytes.slice(end);
    if (end - start <= 2 * PART_BYTES) {
      if (end > start) part.push({ source: buffer, start, end });
      return [part];
    }
    const parts = [];
    while (start < end) {
      let stop = Math.min(end, start + PART_BYTES);
      // A newline ends the chunk's lines, so a cut inside them always finds one.
      if (stop < end) stop = bytes.indexOf(NEWLINE, stop - 1) + 1;
      part.push(linesOf(bytes.slice(start, stop)));
      parts.push(part);
      part = [];
      start = stop;
    }
    return parts;
  }

  /** The last line of a log that does not end with a newline. */
  finish(): Lines<ArrayBuffer>[][] {
    const carry = this.#carry;
    this.#carry = new Uint8Array(0);
    return carry.byteLength > 0 ? [[linesOf(carry)]] : [];
  }
}

/** Where the first line that starts at `offset` or later starts. */
async function lineStart(file: Blob, offset: number): Promise<number> {
  // The byte before may be the newline that ends the line before.
  for (let at = offset - 1; at < file.size; at += 65_536) {
    const bytes = new Uint8Array(await file.slice(at, at + 65_536).arrayBuffer());
    const newline = bytes.indexOf(NEWLINE);
    if (newline >= 0) return at + newline + 1;
  }
  return file.size;
}

/** Cuts a file into `count` parts with whole lines, or less when a line is that long. */
export async function cutFile(file: Blob, count: number): Promise<Lines<Blob>[]> {
  const inner = Array.from({ length: count - 1 }, (_, index) =>
    lineStart(file, Math.floor((file.size * (index + 1)) / count)),
  );
  const cuts = [0, ...(await Promise.all(inner)), file.size];
  return cuts
    .slice(1)
    .map((end, index) => ({ source: file, start: cuts[index]!, end }))
    .filter(({ start, end }) => end > start);
}
