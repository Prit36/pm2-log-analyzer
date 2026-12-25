import type { NormalizeMode, StatusFamily } from "../logs/requests";

/** In the order of `Method::ALL` in `wasm/pm2-core/src/parse.rs`. */
export const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"] as const;
type LogMethod = (typeof METHODS)[number];

export type AggregatedEndpoint = {
  key: string;
  method: LogMethod;
  path: string;
  count: number;
  avgMs: number;
  p50Ms: number;
  p90Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
  minMs: number;
  errorCount: number;
  /** Requests per latency histogram bin (`LATENCY_BIN_EDGES_MS`). */
  latencyBins: ArrayLike<number>;
};

export type CronAggregated = {
  name: string;
  runs: number;
  starts: number;
  fails: number;
  avgMs: number;
  p50Ms: number;
  p90Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
  minMs: number;
  lastRunTs?: string;
  lastDurationMs?: number;
};

type LogSummary = {
  matched: number;
  unmatched: number;
  max: number;
  avg: number;
  p95Ms: number;
  errors: number;
  slow: number;
};

type CronSummary = {
  starts: number;
  dones: number;
  fails: number;
  jobs: number;
  slowestRun: number;
};

export type DaySummary = {
  date: string;
  count: number;
  errorCount: number;
  avgMs: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
  slowCount: number;
  hourlyStats: HourlyBucket[];
};

export type HourlyBucket = {
  hour: number;
  label: string;
  count: number;
  errorCount: number;
  avgMs: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
};

export type Pm2Result = {
  api: AggregatedEndpoint[];
  cron: CronAggregated[];
  summary: LogSummary;
  cronSummary: CronSummary;
  hourlyStats: HourlyBucket[];
  methods: string[];
  unmatchedSample: string[];
  unmatchedCount: number;
  dates: string[];
  dailyStats: DaySummary[];
};

/** One endpoint's filtered requests over time, in the dashboard's day / hour shapes. */
export type EndpointTimeline = {
  dailyStats: DaySummary[];
  /** Hour-of-day profile over every day, for logs without dates. */
  hourlyStats: HourlyBucket[];
};

/** One endpoint's filtered requests with one status code. */
export type EndpointStatus = {
  status: number;
  count: number;
  avgMs: number;
  minMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
};

/** The exact paths behind one endpoint, busiest first: one entry per path in each column. */
type EndpointPaths = {
  path: string[];
  count: ArrayLike<number>;
  clientErrors: ArrayLike<number>;
  serverErrors: ArrayLike<number>;
  avgMs: ArrayLike<number>;
  minMs: ArrayLike<number>;
  maxMs: ArrayLike<number>;
  /** `YYYYMMDD * 32 + hour` of the first and last dated request; 0 when none had a date. */
  firstSeen: ArrayLike<number>;
  lastSeen: ArrayLike<number>;
};

/** One endpoint's filtered requests by status code and exact path; its hours are an `EndpointTimeline`. */
export type EndpointDetail = {
  /** Busiest first. */
  statuses: EndpointStatus[];
  paths: EndpointPaths;
};

export type SortDirection = "asc" | "desc";
export type ApiSortKey = "p95Ms" | "p99Ms" | "avgMs" | "maxMs" | "count" | "errorCount" | "path";
export type CronSortKey =
  | "p95Ms"
  | "p99Ms"
  | "avgMs"
  | "maxMs"
  | "runs"
  | "fails"
  | "starts"
  | "lastDurationMs"
  | "name";

/** Passed to the parser as is; it leaves out what the tables do themselves. */
export type Pm2Filters = {
  normalizeMode: NormalizeMode;
  statusFamily: StatusFamily;
  minMs: number;
  /** "YYYY-MM-DD", or "all". */
  dateFilter: string;
  cronQuery: string;
  cronMinMs: number;
  cronShowFailedOnly: boolean;

  // Of the tables.
  methods: string[];
  query: string;
  sortKey: ApiSortKey;
  sortDir: SortDirection;
  topN: number;
  cronSortKey: CronSortKey;
  cronSortDir: SortDirection;
};

export const DEFAULT_PM2_FILTERS: Pm2Filters = {
  normalizeMode: "collapseIds",
  statusFamily: "all",
  minMs: 0,
  dateFilter: "all",
  cronQuery: "",
  cronMinMs: 0,
  cronShowFailedOnly: false,
  methods: [],
  query: "",
  sortKey: "p95Ms",
  sortDir: "desc",
  topN: 50,
  cronSortKey: "p95Ms",
  cronSortDir: "desc",
};

export function countActivePm2Filters(filters: Pm2Filters): number {
  let count = 0;
  if (filters.query.trim()) count++;
  if (filters.normalizeMode !== "collapseIds") count++;
  if (filters.statusFamily !== "all") count++;
  if (filters.minMs > 0) count++;
  if (filters.methods.length > 0) count++;
  if (filters.dateFilter !== "all") count++;
  if (filters.topN !== 50) count++;
  if (filters.sortKey !== "p95Ms" || filters.sortDir !== "desc") count++;
  if (filters.cronQuery.trim()) count++;
  if (filters.cronMinMs > 0) count++;
  if (filters.cronShowFailedOnly) count++;
  return count;
}

/** One endpoint, whose path is as the normalize mode shows it. */
export type EndpointQuery = { filters: Pm2Filters; method: string; path: string };
