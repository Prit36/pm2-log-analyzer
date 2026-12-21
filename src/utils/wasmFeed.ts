/**
 * Bytes copied into Wasm per `feed`. They are still in the CPU cache when the parser reads
 * them, the window the module keeps stays small, and the browser can switch to optimized
 * code between two calls.
 */
export const FEED_BYTES = 512 * 1024;

/** Free a file chunk that was fed now, instead of at some later garbage collection. */
export function freeChunk(chunk: Uint8Array<ArrayBuffer>) {
  // A view of a larger buffer does not own it.
  if (chunk.byteLength === chunk.buffer.byteLength) chunk.buffer.transfer(0);
}
