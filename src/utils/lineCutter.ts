/** Whole lines of a log: a part of a buffer that is transferred with them. */
export type LinePiece = { buffer: ArrayBuffer; start: number; end: number };

/** Larger chunks are cut into pieces of about this size, so several workers can share them. */
const PIECE_BYTES = 8 * 1024 * 1024;
const NEWLINE = 10;

function concat(a: Uint8Array, b: Uint8Array): Uint8Array<ArrayBuffer> {
  const joined = new Uint8Array(a.byteLength + b.byteLength);
  joined.set(a);
  joined.set(b, a.byteLength);
  return joined;
}

function piece(bytes: Uint8Array<ArrayBuffer>): LinePiece {
  return { buffer: bytes.buffer, start: 0, end: bytes.byteLength };
}

/** Cuts the chunks of one log, which arrive in order, into pieces of whole lines. */
export class LineCutter {
  /** Bytes after the last newline, waiting for the rest of their line. */
  #carry: Uint8Array<ArrayBuffer> = new Uint8Array(0);

  /** Takes over `buffer`; only the lines at its edges are copied. */
  push(buffer: ArrayBuffer): LinePiece[] {
    const bytes = new Uint8Array(buffer);
    const end = bytes.lastIndexOf(NEWLINE) + 1;
    if (end === 0) {
      this.#carry = concat(this.#carry, bytes);
      return [];
    }
    const pieces: LinePiece[] = [];
    let start = 0;
    if (this.#carry.byteLength > 0) {
      start = bytes.indexOf(NEWLINE) + 1;
      pieces.push(piece(concat(this.#carry, bytes.subarray(0, start))));
    }
    this.#carry = bytes.slice(end);
    if (end - start <= 2 * PIECE_BYTES) {
      if (end > start) pieces.push({ buffer, start, end });
      return pieces;
    }
    while (start < end) {
      let stop = Math.min(end, start + PIECE_BYTES);
      // A newline ends the chunk's lines, so a cut inside them always finds one.
      if (stop < end) stop = bytes.indexOf(NEWLINE, stop - 1) + 1;
      pieces.push(piece(bytes.slice(start, stop)));
      start = stop;
    }
    return pieces;
  }

  /** The last line of a log that does not end with a newline, with one added. */
  finish(): LinePiece[] {
    const carry = this.#carry;
    this.#carry = new Uint8Array(0);
    return carry.byteLength > 0 ? [piece(concat(carry, Uint8Array.of(NEWLINE)))] : [];
  }
}
