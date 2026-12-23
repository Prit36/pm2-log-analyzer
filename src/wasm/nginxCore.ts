import { Core, type WasmCore, type WasmObject } from "./core";
import url from "./nginx_core.wasm?url";

export type NginxEngine = WasmObject & {
  clear(): void;
  /** Where to write up to `length` bytes of the log for `feed`. */
  ingest_ptr(length: number): number;
  feed(length: number): void;
  end_source(): void;
  hit_count(): number;
  /** What an aggregator needs of this engine's requests. */
  partial(filtersJson: string): Uint8Array;
};

export type NginxAggregator = WasmObject & {
  add_partial(partial: Uint8Array): void;
  /** Returns the report as JSON. */
  finish(filtersJson: string): string;
};

export type NginxCore = WasmCore & {
  NginxEngine: new () => NginxEngine;
  NginxAggregator: new () => NginxAggregator;
};

export const nginxCore = new Core<NginxCore>(url);
