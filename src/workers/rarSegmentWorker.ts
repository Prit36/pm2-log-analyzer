import { rarCore, type RarSegmentDecoder } from "../wasm/rarCore";

/** Whole blocks of one RAR5 member, then padding; `id` numbers the segment. */
export type RarSegmentJob = { id: number; buffer: ArrayBuffer; length: number; version: number };

export type RarSegmentReply =
  | { ready: true }
  | { id: number; words: ArrayBuffer; literals: ArrayBuffer }
  | { id: number; error: string };

declare const self: {
  onmessage:
    | ((event: MessageEvent<{ module: WebAssembly.Module } | RarSegmentJob>) => Promise<void>)
    | null;
  postMessage(message: RarSegmentReply, transfer?: Transferable[]): void;
};

let decoder: RarSegmentDecoder;
let memory: WebAssembly.Memory;

// Decodes segments into tapes for `rarSegments.ts`, which applies them in order.
self.onmessage = async ({ data }) => {
  if ("module" in data) {
    const rar = await rarCore.open(data.module);
    memory = rar.memory;
    decoder = new rar.RarSegmentDecoder();
    self.postMessage({ ready: true });
    return;
  }
  const { id } = data;
  try {
    decoder.decode(new Uint8Array(data.buffer), data.length, data.version);
    const words = new Uint32Array(memory.buffer, decoder.words_ptr(), decoder.words_len()).slice()
      .buffer;
    const literals = memory.buffer.slice(
      decoder.literals_ptr(),
      decoder.literals_ptr() + decoder.literals_len(),
    );
    self.postMessage({ id, words, literals }, [words, literals]);
  } catch (error) {
    self.postMessage({ id, error: error instanceof Error ? error.message : String(error) });
  }
};
