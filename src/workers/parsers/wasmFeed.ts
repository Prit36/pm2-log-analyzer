/**
 * Bytes copied into Wasm per `feed`. They are still in the CPU cache when the parser reads
 * them, and the browser can switch to optimized code between two calls.
 */
export const FEED_BYTES = 512 * 1024;

export function feedAll(engine: { feed(bytes: Uint8Array): void }, bytes: Uint8Array): void {
  if (bytes.length <= FEED_BYTES) {
    if (bytes.length > 0) engine.feed(bytes);
    return;
  }
  for (let offset = 0; offset < bytes.length; offset += FEED_BYTES) {
    engine.feed(bytes.subarray(offset, offset + FEED_BYTES));
  }
}
