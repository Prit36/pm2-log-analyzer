/**
 * What the drawers and the export show beside the reports, within the filters that are set. Those
 * of drawers run one at a time, and give null if a newer one took over.
 */

import type {
  MongoDetail,
  MongoDetailKind,
  MongoLogLine,
  MongoLogQuery,
  MongoUserLog,
} from "../mongo/types";
import type { NginxQuery, NginxResult, NginxSelection } from "../nginx/types";
import type { EndpointDetail, EndpointTimeline } from "../pm2/types";
import { nginxStore } from "../store/nginxStore";
import { createLatest } from "../utils/latest";
import { engine } from "./engine";
import { filtersOf } from "./reports";

const latestTimeline = createLatest<EndpointTimeline>();
const latestDetail = createLatest<MongoDetail | null>();
const latestLine = createLatest<MongoLogLine | null>();
const latestUserLog = createLatest<MongoUserLog | null>();
const latestNginx = createLatest<NginxResult>();

/** The requests of an endpoint over time. */
export function fetchEndpointTimeline(
  method: string,
  path: string,
): Promise<EndpointTimeline | null> {
  return latestTimeline(() => engine.endpointTimeline({ filters: filtersOf("pm2"), method, path }));
}

/** Everything about an endpoint, for its export. */
export function fetchEndpointDetail(method: string, path: string): Promise<EndpointDetail> {
  return engine.endpointDetail({ filters: filtersOf("pm2"), method, path });
}

export function fetchMongoDetail(kind: MongoDetailKind, key: string): Promise<MongoDetail | null> {
  return latestDetail(() => engine.mongoDetail(filtersOf("mongo"), kind, key));
}

export function fetchMongoUserLog(query: MongoLogQuery): Promise<MongoUserLog | null> {
  return latestUserLog(() => engine.mongoUserLog(filtersOf("mongo"), query));
}

/** The raw line of a slow query or server event. */
export function fetchMongoLine(
  kind: "query" | "event",
  index: number,
): Promise<MongoLogLine | null> {
  return latestLine(() => engine.mongoLogLine(kind, index));
}

/** A report beside the one of the dashboard, for its export. */
export function queryNginx(query: NginxQuery): Promise<NginxResult> {
  return engine.report("nginx", query);
}

/** The requests of an endpoint, client, status and so on. */
export function fetchNginxDetail(
  { focus, status }: NginxSelection,
  requestSort: "time" | "duration",
): Promise<NginxResult | null> {
  return latestNginx(() => {
    const { filters, result } = nginxStore.getState();
    return queryNginx({
      ...filters,
      ...(status === undefined ? {} : { statusCode: status, statusFamily: "all" }),
      focus: focus ? [...filters.focus, focus] : filters.focus,
      sortKey: "count",
      sortDir: "desc",
      topN: 50,
      sourceSort: "count",
      requests: 50,
      requestSort,
      fineMinutes: result?.fineMinutes ?? 0,
    });
  });
}
