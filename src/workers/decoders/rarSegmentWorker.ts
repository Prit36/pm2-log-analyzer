import type { Bytes } from "../../wasm/core";
import { type RarCore, rarCore, type RarSegmentDecoder } from "../../wasm/rarCore";
import { inOrder, serve, transfer } from "../rpc";

/** What a segment does to the dictionary of its member, whose bytes it does not need. */
export type RarTape = { words: Uint32Array<ArrayBuffer>; literals: Bytes };

/** Decodes segments of RAR5 members into tapes, which `rarSegments.ts` applies in order. */
export class RarSegments {
  /** Set by `open`, which is the first call. */
  #rar!: RarCore;
  #decoder!: RarSegmentDecoder;

  async open(module: WebAssembly.Module): Promise<void> {
    this.#rar = await rarCore.open(module);
    this.#decoder = new this.#rar.RarSegmentDecoder();
  }

  /** `length` bytes of whole blocks, then padding. */
  decode(blocks: Bytes, length: number, version: number): RarTape {
    const decoder = this.#decoder;
    decoder.decode(blocks, length, version);
    const { buffer } = this.#rar.memory;
    const words = new Uint32Array(buffer, decoder.words_ptr(), decoder.words_len()).slice();
    const literals = new Uint8Array(buffer, decoder.literals_ptr(), decoder.literals_len()).slice();
    return transfer({ words, literals }, [words.buffer, literals.buffer]);
  }
}

serve(inOrder(new RarSegments()));
