import { type Bytes, Core, type WasmCore, type WasmObject } from "./core";
import url from "./nginx_core.wasm?url";

/** Has the requests of logs. Filters are JSON. */
export type NginxEngine = WasmObject & {
  feed(bytes: Uint8Array): void;
  /** Ends a part of a log. Returns its first unread lines, whose order counts. */
  end_part(): Bytes;
  /** What `report` needs of the requests. */
  partial(filters: string): Bytes;
};

export type NginxCore = WasmCore & {
  NginxEngine: new () => NginxEngine;
  /** The report as JSON, from `wireList`s of partials and of the unread lines of parts. */
  report(partials: Uint8Array, unread: Uint8Array, filters: string): Bytes;
};

export const nginxCore = new Core<NginxCore>(url);
