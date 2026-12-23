import { Core, type WasmCore, type WasmObject } from "./core";
import url from "./mongo_core.wasm?url";

type Filters = [
  op: string,
  issue: string,
  minDurationMs: number,
  collection: string,
  search: string,
  user: string,
  client: string,
  date: string,
];

export type MongoEngine = WasmObject & {
  clear(): void;
  /** Where to write up to `length` bytes of the log for `feed`. */
  ingest_ptr(length: number): number;
  feed(length: number, offset: number): number;
  end_shard(): void;

  encode_shard(): Uint8Array;
  merge_shard_bytes(shard: Uint8Array): void;
  /** Takes the other engine, which is gone afterwards. */
  merge(other: MongoEngine): void;

  /** These return JSON. */
  reaggregate(...args: [...Filters, order: string]): string;
  detail(...args: [...Filters, kind: string, key: string]): string;
  user_log(
    ...args: [
      ...Filters,
      name: string,
      kind: string,
      oldestFirst: boolean,
      offset: number,
      limit: number,
    ]
  ): string;
  log_line(kind: string, index: number): string;
};

export type MongoCore = WasmCore & { MongoEngine: new () => MongoEngine };

export const mongoCore = new Core<MongoCore>(url);
