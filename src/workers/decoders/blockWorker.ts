import type { Bytes } from "../../wasm/core";
import {
  type BzipBlockDecoder,
  type Lzma2PartDecoder,
  type XzBlockDecoder,
  type ZipCore,
  zipCore,
} from "../../wasm/zipCore";
import { inOrder, serve, transfer } from "../rpc";

/** Positions in bits. */
type BzipBlock = { file: File; start: number; end: number };
type DecodedBzipBlock = { bytes: Bytes; crc: number; end: number; length: number };
export type XzBlock = {
  file: File;
  start: number;
  size: number;
  uncompressed: number;
  check: number;
};
/** `parts` are the ranges of the output whose CRC-32 is needed. */
type Lzma2Part = {
  input: Blob;
  size: number;
  parts: { offset: number; length: number }[];
};
type DecodedLzma2Part = { bytes: Bytes; checksums: number[] };

/** 900,000 symbols of up to 20 bits, with the tables in front of them. */
const MAX_BZIP_INPUT = 2_400_016;

const read = async (blob: Blob) => new Uint8Array(await blob.arrayBuffer());

/** Decodes the blocks of an archive that can be decoded without the ones before. */
export class BlockDecoder {
  /** Set by `open`, which is the first call. */
  #zip!: ZipCore;
  #bzip: BzipBlockDecoder | undefined;
  #xz: XzBlockDecoder | undefined;
  #lzma2: Lzma2PartDecoder | undefined;

  async open(module: WebAssembly.Module): Promise<void> {
    this.#zip = await zipCore.open(module);
  }

  async bzip({ file, start, end }: BzipBlock): Promise<DecodedBzipBlock> {
    const decoder = (this.#bzip ??= new this.#zip.BzipBlockDecoder());
    const from = Math.floor(start / 8);
    const limit = from + MAX_BZIP_INPUT;
    let pointer: number;
    try {
      const input = await read(file.slice(from, Math.min(Math.ceil(end / 8), limit)));
      pointer = decoder.decode(input, start % 8);
    } catch (error) {
      // What looks like the next block can be inside this one. Whoever asks for the blocks
      // leaves out those that this one goes past.
      if (!String(error).includes("Truncated")) throw error;
      pointer = decoder.decode(await read(file.slice(from, limit)), start % 8);
    }
    const bytes = this.#output(pointer, decoder.output_len());
    const [crc, endBit, length] = [decoder.crc(), decoder.end_bit(), decoder.block_length()];
    return transfer({ bytes, crc, end: from * 8 + endBit, length }, [bytes.buffer]);
  }

  async xz({ file, start, size, uncompressed, check }: XzBlock): Promise<Bytes> {
    const decoder = (this.#xz ??= new this.#zip.XzBlockDecoder());
    const input = await read(file.slice(start, start + size));
    const bytes = this.#output(decoder.decode(input, check, uncompressed), uncompressed);
    return transfer(bytes, [bytes.buffer]);
  }

  async lzma2({ input, size, parts }: Lzma2Part): Promise<DecodedLzma2Part> {
    const decoder = (this.#lzma2 ??= new this.#zip.Lzma2PartDecoder());
    const pointer = decoder.decode(await read(input), size);
    const checksums = parts.map(({ offset, length }) => decoder.output_crc(offset, length));
    const bytes = this.#output(pointer, size);
    return transfer({ bytes, checksums }, [bytes.buffer]);
  }

  #output(pointer: number, length: number): Bytes {
    return new Uint8Array(this.#zip.memory.buffer, pointer, length).slice();
  }
}

serve(inOrder(new BlockDecoder()));
