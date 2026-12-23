import { Core, type WasmCore, type WasmObject } from "./core";
import url from "./pm2_core.wasm?url";

export type Pm2Engine = WasmObject & {
  clear(): void;
  /** Where to write up to `length` bytes of the log for `feed` or `feed_stream`. */
  ingest_ptr(length: number): number;

  begin_shard(start: number, end: number, fileSize: number): void;
  feed(length: number, offset: number): number;
  end_shard(): void;

  begin_stream(id: number, start: number, end: number, fileSize: number): void;
  feed_stream(id: number, length: number, offset: number): number;
  /** Returns the length of the cron events, those, and the unmatched lines. */
  end_stream(id: number): Uint8Array;
  settle_streams(mode: number): void;
  finish_streams(): void;

  ensure_mode(mode: number): void;
  hit_count(): number;
  unmatched_count(): number;
  path_count(): number;
  methods_mask(): number;
  cron_wire(): Uint8Array;
  unmatched_sample_wire(): Uint8Array;
  hourly_wire(): Uint8Array;
  daily_wire(): Uint8Array;
  dates_wire(): Uint8Array;

  reaggregate(
    mode: number,
    statusFamily: number,
    minMs: number,
    dateFilter: Uint8Array,
    needSummary: boolean,
  ): Uint8Array;
  endpoint_timeline(
    mode: number,
    statusFamily: number,
    minMs: number,
    dateFilter: Uint8Array,
    method: number,
    path: Uint8Array,
  ): Uint8Array;
  endpoint_detail(
    mode: number,
    statusFamily: number,
    minMs: number,
    dateFilter: Uint8Array,
    method: number,
    path: Uint8Array,
  ): Uint8Array;
};

export type Pm2Core = WasmCore & {
  Pm2Engine: new () => Pm2Engine;
  /** Merges the partials that lie one after the other in `wires`. */
  merge_pm2_columns(
    wires: Uint8Array,
    lengths: Uint32Array,
    methodCount: number,
    getIndex: number,
  ): Uint8Array;
};

export const pm2Core = new Core<Pm2Core>(url);
