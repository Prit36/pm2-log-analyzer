import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { crc32 } from "node:zlib";
import { Core } from "../../src/wasm/core.ts";
import { readRange } from "../../src/workers/parsers/readRange.ts";
import { FEED_BYTES, feedAll } from "../../src/workers/parsers/wasmFeed.ts";

test("a file range survives buffer reuse, an unaligned start and a short final read", async () => {
  const bytes = Uint8Array.from({ length: 2 * FEED_BYTES + 123 }, (_, i) => i % 251);
  const file = new Blob([bytes]);
  const end = bytes.length - 7;
  let at = 11;
  for await (const part of readRange(file, at, end)) {
    assert.deepEqual(part, bytes.subarray(at, at + part.length));
    at += part.length;
  }
  assert.equal(at, end);
  assert.deepEqual(await Array.fromAsync(readRange(file, end, end)), []);
});

test("a regular blob stream is cancelled when the parser stops early", async () => {
  let cancelled = false;
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(Uint8Array.of(42));
    },
    cancel() {
      cancelled = true;
    },
  });
  const file = { slice: () => ({ stream: () => stream }) };
  for await (const part of readRange(file, 0, 1)) {
    assert.deepEqual(part, Uint8Array.of(42));
    break;
  }
  assert.ok(cancelled);
});

test("the parser passes small views through and feeds larger views in order", () => {
  const parts = [];
  const engine = { feed: (bytes) => parts.push(bytes) };
  const bytes = new Uint8Array(1024 * 1024 + 17);
  const small = bytes.subarray(3, 100);
  feedAll(engine, bytes.subarray(0, 0));
  feedAll(engine, small);
  assert.equal(parts.length, 1);
  assert.equal(parts.pop(), small);

  const large = bytes.subarray(5, bytes.length - 2);
  feedAll(engine, large);
  assert.ok(parts.length > 1);
  let offset = large.byteOffset;
  for (const part of parts) {
    assert.equal(part.buffer, bytes.buffer);
    assert.equal(part.byteOffset, offset);
    offset += part.byteLength;
  }
  assert.equal(offset, large.byteOffset + large.byteLength);
});

test("Wasm receives exactly the bytes of a view, including multi-byte elements", async () => {
  const wasm = readFileSync(new URL("../../src/wasm/zip_core.wasm", import.meta.url));
  const zip = await new Core("").open(WebAssembly.compile(wasm));
  const words = Uint32Array.of(0, 0x12345678, 0xfedcba98, 0);
  const bytes = new Uint8Array(words.buffer, 4, 8);
  assert.equal(zip.crc32(bytes, 0) >>> 0, crc32(bytes));
  assert.equal(zip.crc32(words.subarray(1, 3), 0) >>> 0, crc32(bytes));
});
