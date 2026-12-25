import { type Bytes, Core, type WasmCore, type WasmObject } from "./core";
import url from "./pm2_core.wasm?url";

/** Has the requests of logs. Filters and queries are JSON. */
export type Pm2Engine = WasmObject & {
  /** Gets ready for about so many bytes and a report with these filters. */
  expect(bytes: number, filters: string): void;
  feed(bytes: Uint8Array): void;
  /** Ends a part of a log. Returns its cron runs and unread lines, whose order counts. */
  end_part(): Bytes;
  /** What every report needs of the requests, whatever the filters are. */
  overview(): Bytes;
  endpoints(filters: string): Bytes;
  endpoint_hours(query: string): Bytes;
  endpoint_detail(query: string): Bytes;
};

/** Makes reports from what the engines answer, given as `wireList`s. */
type Pm2Reporter = WasmObject & {
  /** Adds the overviews of engines and the results of their parts in the order of the logs. */
  add(overviews: Uint8Array, parts: Uint8Array): void;
  /** Returns the `Columns` that `readPm2Report` reads. */
  report(endpoints: Uint8Array, filters: string): Bytes;
};

export type Pm2Core = WasmCore & {
  Pm2Engine: new () => Pm2Engine;
  Pm2Reporter: new () => Pm2Reporter;
  /** Joins the answers to `endpoint_hours` to an `EndpointTimeline` as JSON. */
  endpoint_timeline(hours: Uint8Array): string;
  /** Joins the answers to `endpoint_detail` to the `Columns` that `readEndpointDetail` reads. */
  endpoint_detail(details: Uint8Array): Bytes;
};

export const pm2Core = new Core<Pm2Core>(url);
