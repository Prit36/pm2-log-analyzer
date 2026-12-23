import type { Pm2Engine } from "../wasm/pm2Core";
import type { ShardParsed, ShardTiming } from "./shardParserWorker";

/** The buffer of bytes from the core, which it returns in an array of their own. */
export function ownedBuffer(bytes: Uint8Array): ArrayBuffer {
  // SAFETY: `core.ts` copies results out of the Wasm memory, so nothing else shares this buffer.
  return bytes.buffer as ArrayBuffer;
}

/**
 * What the coordinator needs of a parsed shard, and the buffers to transfer with it. With a
 * normalize mode that includes the endpoints' partial for the default filters.
 */
export function reportShard(
  engine: Pm2Engine,
  memory: WebAssembly.Memory,
  { shardIndex, epoch }: { shardIndex: number; epoch: number },
  timing: Omit<ShardTiming, "metaWireMs" | "shardWallMs">,
  mode?: number,
): [ShardParsed, ArrayBuffer[]] {
  let partial: { partialWire?: ArrayBuffer } = {};
  if (mode !== undefined) {
    engine.ensure_mode(mode);
    partial = { partialWire: ownedBuffer(engine.reaggregate(mode, 0, 0, new Uint8Array(), true)) };
  }
  const start = performance.now();
  const wires = {
    cronWire: ownedBuffer(engine.cron_wire()),
    unmatchedWire: ownedBuffer(engine.unmatched_sample_wire()),
    hourlyWire: ownedBuffer(engine.hourly_wire()),
    datesWire: ownedBuffer(engine.dates_wire()),
    dailyWire: ownedBuffer(engine.daily_wire()),
    ...partial,
  };
  const metaWireMs = performance.now() - start;
  const { readMs, copyIngestMs, feedMs, endShardMs } = timing;
  const parsed: ShardParsed = {
    type: "SHARD_PARSED",
    shardIndex,
    epoch,
    hitCount: engine.hit_count(),
    unmatchedCount: engine.unmatched_count(),
    methodsMask: engine.methods_mask(),
    ...wires,
    wasmHeapBytes: memory.buffer.byteLength,
    pathCount: engine.path_count(),
    timing: {
      ...timing,
      metaWireMs,
      shardWallMs: readMs + copyIngestMs + feedMs + endShardMs + metaWireMs,
    },
  };
  return [parsed, Object.values(wires)];
}
