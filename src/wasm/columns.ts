/** Reads the sections that `json_core::Columns` wrote, in their order. */
export class Columns {
  readonly #buffer: ArrayBuffer;
  #at = 0;

  constructor(buffer: ArrayBuffer) {
    this.#buffer = buffer;
  }

  json<T>(): T {
    // SAFETY: `T` declares what the Rust side of this report writes.
    return JSON.parse(this.text()) as T;
  }

  text(): string {
    return new TextDecoder().decode(this.#section());
  }

  floats(): Float64Array {
    const { buffer, byteOffset, byteLength } = this.#section();
    return new Float64Array(buffer, byteOffset, byteLength / 8);
  }

  integers(): Uint32Array {
    const { buffer, byteOffset, byteLength } = this.#section();
    return new Uint32Array(buffer, byteOffset, byteLength / 4);
  }

  /** Its length, and the bytes; both are padded to 8 bytes. */
  #section(): Uint8Array<ArrayBuffer> {
    const start = this.#at + 8;
    const length = new DataView(this.#buffer).getUint32(this.#at, true);
    this.#at = start + Math.ceil(length / 8) * 8;
    return new Uint8Array(this.#buffer, start, length);
  }
}
