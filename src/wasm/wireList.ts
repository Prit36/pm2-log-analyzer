import type { Bytes } from "./core";

/** Joins what Rust encoded to what `wire_core` reads as a list of it. */
export function wireList(items: readonly Uint8Array[]): Bytes {
  const list = new Uint8Array(items.reduce((sum, item) => sum + item.byteLength, 4));
  new DataView(list.buffer).setUint32(0, items.length, true);
  let at = 4;
  for (const item of items) {
    list.set(item, at);
    at += item.byteLength;
  }
  return list;
}
