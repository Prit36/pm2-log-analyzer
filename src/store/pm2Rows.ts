/** The rows of the PM2 report that the filters of the page leave, for all that show them. */

import { createMemo, createRoot } from "solid-js";
import { sortCronJobs } from "../pm2/cronJobs";
import { filterEndpoints, sortEndpoints } from "../pm2/endpoints";
import type { AggregatedEndpoint, DaySummary } from "../pm2/types";
import { bucketTime } from "../preferences/timeBuckets";
import { shallowEqual } from "../utils/reactive";
import { pm2State } from "./pm2Store";

/** The same list each time, so that nothing that depends on it runs again. */
const NO_ENDPOINTS: AggregatedEndpoint[] = [];

type FilteredEndpoints = {
  /** Every endpoint matching the filters, in result order (the table sorts separately). */
  all: AggregatedEndpoint[];
  matchedEndpoints: number;
  matchedRequests: number;
};

/**
 * Endpoints after the client-side filters, shared by the table, the charts and the filter
 * bar. Sorting is a separate memo, so a sort re-runs only the table, not the chart aggregates.
 */
export const filteredEndpoints = createRoot(() => {
  const inputs = createMemo(
    () => {
      const f = pm2State.filters;
      return { api: pm2State.result?.api ?? NO_ENDPOINTS, methods: f.methods, query: f.query };
    },
    { equals: shallowEqual },
  );
  return createMemo((): FilteredEndpoints => {
    const { api, methods, query } = inputs();
    const filtered = filterEndpoints(api, methods, query);
    let matchedRequests = 0;
    for (const row of filtered) matchedRequests += row.count;
    return { all: filtered, matchedEndpoints: filtered.length, matchedRequests };
  });
});

/** The filtered endpoints in table order. */
export const sortedEndpoints = createRoot(() =>
  createMemo(() =>
    sortEndpoints(filteredEndpoints().all, pm2State.filters.sortKey, pm2State.filters.sortDir),
  ),
);

/** The first `topN` of the sorted endpoints: the rows the table shows. */
export const endpointRows = createRoot(() =>
  createMemo(() => sortedEndpoints().slice(0, pm2State.filters.topN)),
);

/** Cron jobs in table order. */
export const cronRows = createRoot(() =>
  createMemo(() => {
    const { cronSortKey, cronSortDir } = pm2State.filters;
    return sortCronJobs(pm2State.result?.cron ?? [], cronSortKey, cronSortDir);
  }),
);

/** Those of `days` with a date, or the one of the day that is picked in the filter bar. */
export function pickDays(days: DaySummary[]): DaySummary[] {
  const { dateFilter } = pm2State.filters;
  return days.filter(
    ({ date }) => (dateFilter === "all" || date === dateFilter) && bucketTime(date) !== null,
  );
}

/** The days that the charts are about. */
export const daysInView = createRoot(() =>
  createMemo(() => pickDays(pm2State.result?.dailyStats ?? [])),
);
