/** Totals over a set of slow queries; every grouping in the report carries them. */
export type MongoMetrics = {
  count: number;
  totalMs: number;
  minMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
  /** Documents examined. */
  docs: number;
  /** Index keys examined. */
  keysRead: number;
  /** Documents returned. */
  returned: number;
  responseBytes: number;
  planningMs: number;
  readMs: number;
  readKb: number;
  cpuMs: number;
  /** Queries with each problem. */
  collscans: number;
  sorts: number;
  /** Queries that spent at least half their time choosing a plan. */
  slowPlans: number;
  disk: number;
  replanned: number;
  failed: number;
  /** Epoch ms in the server's own time. */
  firstAt: number;
  lastAt: number;
};

/** Problems the core finds in a query, in the order the filter bar offers them. */
export const MONGO_ISSUES = [
  "collscan",
  "regex",
  "scan",
  "planning",
  "sort",
  "disk",
  "replanned",
  "failed",
] as const;
export type MongoIssue = (typeof MONGO_ISSUES)[number];

/** Queries of one collection and operation that differ only in their values. */
export type MongoShape = MongoMetrics & {
  id: string;
  ns: string;
  op: string;
  text: string;
  /** Fields searched with a regular expression, comma separated. */
  regex: string;
  /** The plan that took the most time, and how many plans ran. */
  plan: string;
  planCount: number;
  /** Commands creating the indexes this shape lacks. */
  indexCommands: string[];
};

export type MongoSuggestion = {
  ns: string;
  keys: string;
  command: string;
  /** The plan the queries it would serve use now. */
  plan: string;
  count: number;
  totalMs: number;
  docs: number;
  returned: number;
  /** Ids of those query shapes, slowest first. */
  shapes: string[];
};

export type MongoIndexUsage = MongoMetrics & { ns: string; keys: string; shapes: number };
export type MongoCollection = MongoMetrics & { ns: string; shapes: number };

export type MongoClient = MongoMetrics & {
  name: string;
  opened: number;
  logins: number;
  failedLogins: number;
  users: string[];
  /** Positions in the report's `drivers`. */
  drivers: number[];
};

/** When something was first and last seen, in epoch ms; 0 without a timestamp. */
type MongoSpan = { from: number; to: number };

/** What users do apart from slow queries. */
type MongoActionCounts = {
  logins: number;
  failedLogins: number;
  /** Commands refused for lack of rights. */
  denied: number;
  /** Changes to collections and indexes, with the ones that failed. */
  changes: number;
};

export type MongoUser = MongoMetrics &
  MongoActionCounts & {
    /** Empty for queries on connections whose login is not in the log. */
    name: string;
    db: string;
    active: MongoSpan;
    clientCount: number;
    /** The addresses with the most connections. */
    clients: string[];
    /** Positions in the report's `drivers`. */
    drivers: number[];
    /** Everything the user did, over equal parts of the report's `span`. */
    trend: number[];
  };

export type MongoDriver = {
  name: string;
  version: string;
  platform: string;
  os: string;
  app: string;
  connections: number;
};

export type MongoOperation = {
  /** Identifies the query for `fetchMongoLine`. */
  row: number;
  at: number;
  ns: string;
  op: string;
  shape: string;
  plan: string;
  client: string;
  user: string;
  durationMs: number;
  planningMs: number;
  readMs: number;
  readKb: number;
  cpuMs: number;
  docs: number;
  keysRead: number;
  returned: number;
  responseBytes: number;
  issues: MongoIssue[];
};

/** One hour or day of slow queries; `t` is its start in epoch ms. */
export type MongoTimeBucket = {
  t: number;
  count: number;
  collscans: number;
  totalMs: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
};

type MongoConnectionHour = { t: number; opened: number; closed: number; peak: number };

/** Repeats of one problem the server logged. */
export type MongoEvent = {
  /** Identifies the event for `fetchMongoLine`. */
  index: number;
  severity: string;
  id: number;
  component: string;
  message: string;
  /** Error code name, or empty. */
  code: string;
  count: number;
  firstAt: number;
  lastAt: number;
  hourly: { t: number; count: number }[];
  /** The most frequent details, out of `detailCount` different ones. */
  details: { text: string; count: number }[];
  detailCount: number;
  /** The parser stopped telling further details apart. */
  detailsCut: boolean;
  /** Who was logged in on the connections it happened on; the name is empty when unknown. */
  users: { name: string; count: number }[];
};

type MongoReport = {
  totalLines: number;
  summary: MongoMetrics;
  /** Counted over the queries that pass every filter but the problem. */
  issues: Record<"all" | MongoIssue, { count: number; totalMs: number }>;
  suggestions: MongoSuggestion[];
  collections: MongoCollection[];
  indexes: MongoIndexUsage[];
  shapes: MongoShape[];
  hourly: MongoTimeBucket[];
  daily: MongoTimeBucket[];
  /** Queries per duration bin (`LATENCY_BIN_EDGES_MS`). */
  durationBins: number[];
  operations: MongoOperation[];
  clientCount: number;
  clients: MongoClient[];
  /** The time everything users did falls in. */
  span: MongoSpan;
  users: MongoUser[];
  drivers: MongoDriver[];
  connections: {
    opened: number;
    closed: number;
    peak: number;
    logins: number;
    failedLogins: number;
    hourly: MongoConnectionHour[];
  };
  events: MongoEvent[];
  /** What the filter menus offer, whatever the current filters are. */
  options: { operations: string[]; collections: string[]; users: string[]; days: number[] };
};

export type MongoResult = MongoReport & {
  /** "YYYY-MM-DD" of every day in the log. */
  dates: string[];
};

/** Adds what the UI derives to a report from the parser. */
export function mongoResult(report: MongoReport): MongoResult {
  return {
    ...report,
    dates: report.options.days.map((day) => new Date(day).toISOString().slice(0, 10)),
  };
}

/** What a detail drawer shows. */
export type MongoDetailKind = "shape" | "collection" | "client" | "user" | "index";
export type MongoNamed = MongoMetrics & { name: string };

export type MongoDetail = {
  summary: MongoMetrics;
  hourly: MongoTimeBucket[];
  daily: MongoTimeBucket[];
  durationBins: number[];
  /** Each list holds the top rows by time; the counts are of all of them. */
  shapesCount: number;
  shapes: MongoShape[];
  plansCount: number;
  plans: MongoNamed[];
  collectionsCount: number;
  collections: MongoNamed[];
  clientsCount: number;
  clients: MongoNamed[];
  usersCount: number;
  users: MongoNamed[];
  operations: MongoOperation[];
  /** For a user. */
  activity?: MongoUserActivity;
};

type MongoCount = { name: string; count: number };

/** A collection a user queried, was kept out of or changed. */
export type MongoTouched = {
  ns: string;
  /** Slow queries, their time and their operations. */
  count: number;
  totalMs: number;
  ops: MongoCount[];
  denied: number;
  changes: number;
  lastAt: number;
};

/** A command a user was refused, with the collections or databases it was for. */
export type MongoDenied = MongoCount & { lastAt: number; targets: MongoCount[] };

/** A change a user made or tried to make, such as `createIndexes`. */
export type MongoChange = MongoCount & {
  target: string;
  /** The index or the new name. */
  detail: string;
  failed: number;
  /** Why the last failed one did. */
  error: string;
  lastAt: number;
};

/** An address and driver a user connected with. */
export type MongoOrigin = MongoActionCounts & {
  client: string;
  /** Position in the report's `drivers`, or -1. */
  driver: number;
  queries: number;
  lastAt: number;
};

export type MongoActivityHour = MongoActionCounts & { t: number; queries: number };

export type MongoUserActivity = MongoActionCounts & {
  active: MongoSpan;
  failedChanges: number;
  hourly: MongoActivityHour[];
  touched: MongoTouched[];
  deniedCommands: MongoDenied[];
  changed: MongoChange[];
  origins: MongoOrigin[];
};

export type MongoLogKind = "all" | "query" | "login" | "denied" | "change";

/** One thing a user did, or several of the same within a minute. */
export type MongoLogEntry = {
  at: number;
  until: number;
  count: number;
  client: string;
  /** Position in the report's `drivers`, or -1. */
  driver: number;
} & (
  | { kind: "query"; totalMs: number; /** The slowest. */ run: MongoOperation }
  | {
      kind: "login" | "failedLogin" | "denied" | "change";
      /** The command, or why a login failed. */
      name: string;
      target: string;
      detail: string;
      /** Why a change failed. */
      error: string;
      /** The most frequent targets of denied commands, out of `targetCount`. */
      targets: string[];
      targetCount: number;
    }
);

export type MongoLogQuery = {
  name: string;
  kind: MongoLogKind;
  oldestFirst: boolean;
  offset: number;
  limit: number;
};

/** A page of what a user did in time order; the counts are of everything. */
export type MongoUserLog = MongoActionCounts & {
  queries: number;
  total: number;
  entries: MongoLogEntry[];
};

/** `exact` is false when the line is the slowest query of the same shape instead. */
export type MongoLogLine = { exact: boolean; line: string };

/** What the operations list is ranked by. */
export const MONGO_ORDERS = ["duration", "time", "docs", "read", "planning"] as const;
export type MongoOrder = (typeof MONGO_ORDERS)[number];

/** Passed to the parser as is; "all" leaves a filter off. */
export type MongoFilters = {
  operation: string;
  issue: "all" | MongoIssue;
  minDurationMs: number;
  collection: string;
  search: string;
  user: string;
  client: string;
  /** "YYYY-MM-DD". */
  date: string;
  order: MongoOrder;
};

export const DEFAULT_MONGO_FILTERS: MongoFilters = {
  operation: "all",
  issue: "all",
  minDurationMs: 0,
  collection: "all",
  search: "",
  user: "all",
  client: "all",
  date: "all",
  order: "duration",
};

/** What the detail drawer is about. */
export type MongoSelection =
  | { kind: MongoDetailKind; key: string }
  | { kind: "suggestion"; key: string; suggestion: MongoSuggestion }
  | { kind: "operation"; key: string; operation: MongoOperation }
  | { kind: "event"; key: string };

export function countActiveMongoFilters(filters: MongoFilters): number {
  const { order: _, search, ...rest } = filters;
  let count = search.trim() ? 1 : 0;
  for (const value of Object.values(rest)) if (value !== "all" && value !== 0) count++;
  return count;
}

/** "db.collection" split at the database; collection names may hold dots. */
export function splitNamespace(ns: string): { db: string; name: string } {
  const dot = ns.indexOf(".");
  return dot < 0 ? { db: "", name: ns } : { db: ns.slice(0, dot), name: ns.slice(dot + 1) };
}
