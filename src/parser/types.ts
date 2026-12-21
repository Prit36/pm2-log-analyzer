export type LogMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD";

export type NormalizeMode = "exact" | "stripQuery" | "collapseIds";

export type StatusFamily = "all" | "2xx" | "3xx" | "4xx" | "5xx";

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

export type LogSummary = {
  matched: number;
  unmatched: number;
  max: number;
  avg: number;
  p95Ms: number;
  errors: number;
  slow: number;
};

export type CronSummary = {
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

export type ParseOptions = {
  normalizeMode: NormalizeMode;
  methodFilter: string[] | null;
  statusFamily: StatusFamily;
  minMs: number;
  cronQuery: string;
  cronMinMs: number;
  cronShowFailedOnly: boolean;
  dateFilter?: string | null | undefined;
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

export type AggregatedResult = {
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
export type EndpointPaths = {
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

export type CronEventCompact = {
  ts?: string | undefined;
  event: "start" | "done" | "fail";
  name: string;
  durationMs?: number | undefined;
};

export const METHODS: LogMethod[] = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"];

export const EMPTY_RESULT: AggregatedResult = {
  api: [],
  cron: [],
  summary: { matched: 0, unmatched: 0, max: 0, avg: 0, p95Ms: 0, errors: 0, slow: 0 },
  cronSummary: { starts: 0, dones: 0, fails: 0, jobs: 0, slowestRun: 0 },
  hourlyStats: [],
  methods: [],
  unmatchedSample: [],
  unmatchedCount: 0,
  dates: [],
  dailyStats: [],
};
