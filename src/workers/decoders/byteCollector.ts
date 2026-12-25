/** Joins decoded pieces to one array, for archives inside other ones. */
export class ByteCollector {
  #bytes: Uint8Array<ArrayBuffer>;
  #length = 0;

  /** `size` is how many bytes to expect. More may come: the size in a gzip file can be wrong. */
  constructor(size: number) {
    this.#bytes = new Uint8Array(size);
  }

  add(piece: Uint8Array): void {
    const length = this.#length + piece.length;
    if (length > this.#bytes.length) {
      const grown = new Uint8Array(Math.max(length, this.#bytes.length * 2));
      grown.set(this.#bytes.subarray(0, this.#length));
      this.#bytes = grown;
    }
    this.#bytes.set(piece, this.#length);
    this.#length = length;
  }

  finish(): ArrayBuffer {
    const { buffer } = this.#bytes;
    return this.#length === buffer.byteLength ? buffer : buffer.slice(0, this.#length);
  }
}
