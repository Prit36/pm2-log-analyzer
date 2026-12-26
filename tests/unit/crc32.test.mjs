/** The Rust tests only run the native CRC-32. This one is for the loop that Wasm has instead. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { crc32 } from "node:zlib";
import { Core } from "../../src/wasm/core.ts";

test("CRC-32 in Wasm is the one that ZIP files have", async () => {
  const wasm = readFileSync(new URL("../../src/wasm/zip_core.wasm", import.meta.url));
  const zip = await new Core("").open(WebAssembly.compile(wasm));
  const bytes = Uint8Array.from({ length: 70_000 }, (_, index) => (index * 2654435761) >>> 24);
  // Around the lengths where another step of the loop starts, and the rest of a vector.
  const lengths = [4018, 5810, 7602, 18_354, 20_146].flatMap((length) =>
    Array.from({ length: 35 }, (_, index) => length - 17 + index),
  );
  for (const length of [0, 1, 15, 16, 17, 999, ...lengths, 69_999]) {
    const [first, second] = [
      bytes.subarray(1, 1 + length / 3),
      bytes.subarray(1 + length / 3, 1 + length),
    ];
    const expected = crc32(second, crc32(first));
    assert.equal(zip.crc32(second, zip.crc32(first, 0)) >>> 0, expected, `${length} in two parts`);
    const whole = bytes.subarray(1, 1 + length);
    assert.equal(zip.crc32(whole, 0) >>> 0, crc32(whole), `${length}`);
  }
});
