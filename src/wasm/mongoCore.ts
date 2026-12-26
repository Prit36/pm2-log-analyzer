import { type Bytes, Core, type WasmCore, type WasmObject } from "./core";
import url from "./mongo_core.wasm?url";

/** Has what logs say. Filters and queries are JSON, and so are the answers. */
export type MongoEngine = WasmObject & {
  feed(bytes: Uint8Array): void;
  /** Ends a part of a log. Returns all that the engine has, which is empty afterwards. */
  end_part(): Bytes;
  /** Adds the next part of the log, from another engine. */
  add(part: Uint8Array): void;
  /** Adds the next log. The other engine is gone afterwards. */
  merge(other: MongoEngine): void;

  report(filters: string): Bytes;
  detail(filters: string, kind: string, key: string): string;
  user_log(filters: string, query: string): string;
  log_line(kind: string, index: number): string;
};

export type MongoCore = WasmCore & { MongoEngine: new () => MongoEngine };

export const mongoCore = new Core<MongoCore>(url);
