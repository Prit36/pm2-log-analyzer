import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { inflateParallel } from "../../src/engine/browser/parallelInflate.ts";
import { Core } from "../../src/wasm/core.ts";
import { CHUNK_BYTES, decodeChunks } from "../../src/workers/decoders/chunkDecoder.ts";
import { sampleLog } from "../../src/workers/parsers/sampleLogs.ts";

test("parallel ZIP checks the decoded size and gzip also checks its trailer", async () => {
  const wasm = readFileSync(new URL("../../src/wasm/zip_core.wasm", import.meta.url));
  const module = await WebAssembly.compile(wasm);
  const log = Buffer.concat(Array(6).fill(sampleLog("pm2")));
  const gzip = gzipSync(log);
  const deflate = gzip.subarray(10, -8);
  assert.ok(deflate.length > CHUNK_BYTES);

  // Run both sides of the handover with their own Wasm instances in this thread.
  const ports = [];
  const thread = () => {
    const worker = {
      call: {
        async decodeChunks(job) {
          ports.push(job.previous, job.next);
          const zip = await new Core("").open(module);
          const inflater = new zip.ChunkInflater();
          try {
            await decodeChunks(job, inflater, zip.memory, (part) => {
              assert.equal(part.crc32 !== undefined, job.checksum);
              worker.onEvent({ type: "part", part });
            });
          } finally {
            inflater.free();
          }
        },
      },
    };
    return worker;
  };
  const run = async (job) => {
    const chunks = [];
    try {
      await inflateParallel(
        [thread(), thread()],
        { name: "api.log", size: log.length, ...job },
        (event) => {
          if (event.type === "chunk") chunks.push(Buffer.from(event.buffer));
        },
      );
      assert.deepEqual(Buffer.concat(chunks), log);
    } finally {
      for (const port of ports.splice(0)) port.close();
    }
  };
  const header = new Uint8Array(30);
  header.set([0x50, 0x4b, 3, 4]);
  const entry = {
    format: "deflate",
    source: new Blob([header, deflate]),
    compressedSize: deflate.length,
  };
  await run(entry);
  await assert.rejects(run({ ...entry, size: log.length + 1 }), /size mismatch/);
  await run({ format: "gzip", source: new Blob([gzip]) });
  gzip[gzip.length - 8] ^= 1;
  await assert.rejects(run({ format: "gzip", source: new Blob([gzip]) }), /Checksum mismatch/);
});
