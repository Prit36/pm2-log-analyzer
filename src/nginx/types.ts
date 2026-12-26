import type { NormalizeMode, StatusFamily } from "../logs/requests";

export type NginxMetric = "request" | "upstream";
/** What the client, referrer and user agent lists are ranked by. */
export const NGINX_SOURCE_SORTS = ["count", "clientErrors", "serverErrors", "bytes"] as const;
type NginxSourceSort = (typeof NGINX_SOURCE_SORTS)[number];
export const NGINX_SORT_KEYS = [
  ...NGINX_SOURCE_SORTS,
  "path",
  "avgMs",
  "p95Ms",
  "p99Ms",
  "totalMs",
] as const;
export type NginxSortKey = (typeof NGINX_SORT_KEYS)[number];
/** "site" is a referrer's host. */
export type NginxFocusField = "endpoint" | "client" | "referrer" | "site" | "agent";

/** Requests with one of these exact values; an endpoint is `METHOD path` as grouped. */
export type NginxFocus = { field: NginxFocusField; values: string[]; label: string };

export type NginxFilters = {
  normalizeMode: NormalizeMode;
  statusFamily: StatusFamily;
  /** Exact HTTP status; 0 matches every status. */
  statusCode: number;
  minMs: number;
  methods: string[];
  query: string;
  dateFilter: string;
  metric: NginxMetric;
  /** Every entry has to match. */
  focus: NginxFocus[];
  sortKey: NginxSortKey;
  sortDir: "asc" | "desc";
  topN: number;
  sourceSort: NginxSourceSort;
};

/** A report on part of the requests, with the requests themselves. */
export type NginxQuery = NginxFilters & {
  requests?: number;
  requestSort?: "time" | "duration";
  /** Minutes per `fineStats` bucket; 0 or absent picks it from the time span. */
  fineMinutes?: number;
};

export type NginxLatency = {
  count: number;
  totalMs: number;
  avgMs: number | null;
  minMs: number | null;
  maxMs: number | null;
  p50Ms: number | null;
  p90Ms: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
};

/** `errorCount` is 4xx and 5xx together. */
export type NginxCounts = {
  count: number;
  errorCount: number;
  serverErrorCount: number;
  bodyBytes: number;
};

type NginxSummary = NginxCounts & {
  uniqueClients: number;
  requestTime: NginxLatency;
  upstreamTime: NginxLatency;
  /** Timed requests per latency bin (`LATENCY_BIN_EDGES_MS`); empty when untimed. */
  requestBins: number[];
  upstreamBins: number[];
};

export type NginxEndpoint = NginxCounts & {
  method: string;
  path: string;
  requestTime: NginxLatency;
  upstreamTime: NginxLatency;
};

/** One error status on one endpoint. */
export type NginxErrorGroup = {
  status: number;
  method: string;
  path: string;
  count: number;
  /** The endpoint's requests with any status. */
  endpointCount: number;
  clients: number;
  /** Epoch ms, reading the log-local time as UTC. */
  first: number;
  last: number;
};

export type NginxBreakdown = NginxCounts & { value: string };

/** A referring site with its number of distinct referrers. */
export type NginxSite = NginxBreakdown & { pages: number };

export type NginxTimeBucket = NginxCounts & {
  /** Epoch ms of the start, reading the log-local time as UTC. */
  t: number;
  requestTime: NginxLatency;
  upstreamTime: NginxLatency;
};

/** A single request, as logged. */
export type NginxRequest = {
  t: number;
  method: string;
  path: string;
  status: number;
  bodyBytes: number;
  requestMs: number | null;
  upstreamMs: number | null;
  client: string;
  referrer: string;
  agent: string;
};

export type NginxResult = {
  summary: NginxSummary;
  endpoints: NginxEndpoint[];
  endpointCount: number;
  /** The most frequent 4xx and 5xx groups. */
  errors: NginxErrorGroup[];
  /** Distinct 4xx and 5xx groups, listed or not. */
  errorGroupCounts: [number, number];
  /** Minutes per `fineStats` bucket; 0 when the log is too long for them. */
  fineMinutes: number;
  fineStats: NginxTimeBucket[];
  hourlyStats: NginxTimeBucket[];
  dailyStats: NginxTimeBucket[];
  clients: NginxBreakdown[];
  referrers: NginxBreakdown[];
  sites: NginxSite[];
  userAgents: NginxBreakdown[];
  clientCount: number;
  referrerCount: number;
  siteCount: number;
  userAgentCount: number;
  statusCounts: { status: number; count: number }[];
  /** Requests per status family (index 2 is 2xx) whatever status is filtered on. */
  familyCounts: number[];
  requests: NginxRequest[];
  dates: string[];
  methods: string[];
  diagnostics: {
    totalLines: number;
    matchedLines: number;
    unmatchedCount: number;
    invalidTimingCount: number;
    unmatchedSample: string[];
  };
};

export const DEFAULT_NGINX_FILTERS: NginxFilters = {
  normalizeMode: "collapseIds",
  statusFamily: "all",
  statusCode: 0,
  minMs: 0,
  methods: [],
  query: "",
  dateFilter: "all",
  metric: "request",
  focus: [],
  sortKey: "count",
  sortDir: "desc",
  topN: 50,
  sourceSort: "count",
};

/** What the detail drawer is about: a value, a status, or a status within a value. */
export type NginxSelection = {
  kind: NginxFocusField | "status";
  /** Finds the row in its table. */
  key: string;
  focus?: NginxFocus;
  status?: number;
};

export function countActiveNginxFilters(filters: NginxFilters): number {
  return (
    filters.focus.length +
    Number(filters.query.trim() !== "") +
    Number(filters.statusFamily !== "all") +
    Number(filters.statusCode !== 0) +
    Number(filters.methods.length > 0) +
    Number(filters.dateFilter !== "all") +
    Number(filters.minMs > 0)
  );
}
