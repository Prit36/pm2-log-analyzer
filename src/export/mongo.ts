/** The MongoDB report: an overview dashboard, then queries, indexes, collections, runs and people. */
import {
  clientLabel,
  collectionLabel,
  indexLabel,
  ISSUE_LABELS,
  planText,
  readsPerResult,
  shapeIssues,
  shapeText,
  toolLabel,
  userLabel,
  userTools,
} from "../mongo/describe";
import {
  MONGO_ISSUES,
  type MongoAggregationResult,
  type MongoCollection,
  type MongoEvent,
  type MongoFilters,
  type MongoIndexUsage,
  type MongoIssue,
  type MongoMetrics,
  type MongoOperation,
  type MongoShape,
  type MongoSuggestion,
  type MongoTimeBucket,
  type MongoUser,
} from "../mongo/types";
import { mongoStore } from "../store/mongoStore";
import { formatDate, formatDuration, formatMs, formatNum, plural } from "../utils/format";
import type { Chart } from "./chart";
import {
  chartData,
  countAxis,
  countChart,
  DAY_MS,
  days,
  excelTime,
  fileStamp,
  FIRST_ROW,
  fillTime,
  formatPercent,
  generated,
  HOUR_MS,
  hourlyChart,
  INK,
  latencyChart,
  latencySheet,
  MAX_TABLE_ROWS,
  MONO,
  MUTED,
  overviewSheet,
  periodText,
  ratio,
  saveWorkbook,
  sourceInfo,
  TAG,
  tableSheet,
  timeAxis,
  topBy,
  type Fact,
  type Field,
  type Kit,
  type Kpi,
  type NumberField,
  type RankedItem,
  type TableInfo,
  type TagTone,
} from "./report";
import { sheetRef, type Run } from "./xlsx";

const LIST_ITEMS = 8;
/** The dashboard's color for collection scans. */
const COLLSCAN = "F47230";

const OP_TONES = new Map<string, TagTone>([
  ["find", "sky"],
  ["aggregate", "violet"],
  ["distinct", "indigo"],
  ["getMore", "teal"],
  ["update", "amber"],
  ["findAndModify", "amber"],
  ["delete", "rose"],
]);
const opTone = (op: string): TagTone => OP_TONES.get(op) ?? "slate";

const LEVELS = new Map<string, { label: string; tone: TagTone }>([
  ["W", { label: "Warning", tone: "amber" }],
  ["E", { label: "Error", tone: "rose" }],
  ["F", { label: "Fatal", tone: "rose" }],
]);
const levelLabel = (severity: string) => LEVELS.get(severity)?.label ?? "Info";
const levelTone = (label: string): TagTone =>
  [...LEVELS.values()].find((level) => level.label === label)?.tone ?? "slate";

const ORDER_LABEL: Record<MongoFilters["order"], string> = {
  duration: "duration",
  time: "total time",
  docs: "documents read",
  read: "storage wait",
  planning: "planning time",
};

/** A log time as Excel's; none for lines without one. */
const moment = (at: number) => (at > 0 ? excelTime(at) : null);

function filterNotes(filters: MongoFilters): string[] {
  const notes: string[] = [];
  if (filters.date !== "all") notes.push(`Day ${formatDate(filters.date)}`);
  if (filters.operation !== "all") notes.push(`Operation ${filters.operation}`);
  if (filters.collection !== "all") notes.push(`Collection ${collectionLabel(filters.collection)}`);
  if (filters.issue !== "all") notes.push(`Problem ${ISSUE_LABELS[filters.issue]}`);
  if (filters.minDurationMs > 0) notes.push(`Duration ≥ ${formatMs(filters.minDurationMs)}`);
  if (filters.user !== "all") notes.push(`User ${userLabel(filters.user)}`);
  if (filters.client !== "all") notes.push(`Client ${clientLabel(filters.client)}`);
  const search = filters.search.trim();
  if (search) notes.push(`Search "${search}"`);
  return notes;
}

/** The numbers every grouping of slow queries carries. */
function metricFields<R extends MongoMetrics>(kit: Kit, totalMs: number): Field<R>[] {
  const { f } = kit;
  const ms = (name: string, value: (row: R) => number): NumberField<R> => ({
    name,
    width: 10,
    kind: "number",
    format: f.ms,
    value,
  });
  const time = (name: string, value: (row: R) => number): NumberField<R> => ({
    name,
    width: 11,
    kind: "number",
    format: f.duration,
    value: (row) => days(value(row)),
    total: "sum",
  });
  const count = (name: string, value: (row: R) => number, width = 12): NumberField<R> => ({
    name,
    width,
    kind: "number",
    format: f.count,
    value,
    total: "sum",
  });
  return [
    { ...count("Slow queries", (r) => r.count), look: "bar" },
    { ...time("Total time", (r) => r.totalMs), look: "bar", width: 12 },
    {
      name: "Share of time",
      width: 9,
      kind: "number",
      format: f.percent,
      value: (r) => ratio(r.totalMs, totalMs),
      total: "sum",
    },
    ms("p50", (r) => r.p50Ms),
    { ...ms("p95", (r) => r.p95Ms), style: { bold: true, color: kit.accent }, look: "latency" },
    ms("p99", (r) => r.p99Ms),
    {
      ...ms("Max", (r) => r.maxMs),
      total: {
        formula: (c) => `SUBTOTAL(104,${c("Max")})`,
        value: () => 0,
      },
    },
    count("Docs read", (r) => r.docs, 17),
    count("Keys read", (r) => r.keysRead, 17),
    count("Returned", (r) => r.returned, 14),
    {
      name: "Read per result",
      width: 14,
      kind: "number",
      format: f.ratio,
      value: readsPerResult,
      total: {
        formula: (c) =>
          `IFERROR(SUBTOTAL(109,${c("Docs read")})/MAX(1,SUBTOTAL(109,${c("Returned")})),0)`,
        value: (sum) => sum("Docs read") / Math.max(1, sum("Returned")),
      },
    },
    time("Planning", (r) => r.planningMs),
    time("Storage wait", (r) => r.readMs),
    time("CPU", (r) => r.cpuMs),
    { ...count("Collection scans", (r) => r.collscans, 11), look: "flag" },
    { ...count("Mostly planning", (r) => r.slowPlans, 11), look: "flag" },
    { ...count("Failed", (r) => r.failed, 9), look: "errors" },
  ];
}

/** Fills each "Max" total, whose value only the rows know. */
function withMax<R extends MongoMetrics>(fields: Field<R>[], rows: readonly R[]): Field<R>[] {
  let max = 0;
  for (const row of rows) if (row.maxMs > max) max = row.maxMs;
  return fields.map((field) =>
    field.name === "Max" && field.total && typeof field.total === "object"
      ? { ...field, total: { ...field.total, value: () => max } }
      : field,
  );
}

const seen = <R>(name: string, kit: Kit, value: (row: R) => number): NumberField<R> => ({
  name,
  width: 17,
  kind: "number",
  format: kit.f.dateTime,
  value: (row) => moment(value(row)),
  style: { align: "left" },
});

const collection = <R>(value: (row: R) => string, total = true): Field<R> => ({
  name: "Collection",
  width: 30,
  kind: "text",
  mono: true,
  value: (row) => collectionLabel(value(row)),
  ...(total ? { total: "label" as const } : {}),
});

const operation = <R>(value: (row: R) => string): Field<R> => ({
  name: "Operation",
  width: 14,
  kind: "choice",
  value,
  tone: opTone,
  mono: true,
});

type TimeRow = MongoTimeBucket;

/** Slow queries per hour or day. */
function timeSheet(
  kit: Kit,
  spec: {
    name: string;
    title: string;
    table: string;
    meta: string[];
    rows: TimeRow[];
    daily: boolean;
  },
): Promise<TableInfo> {
  const { f } = kit;
  const timed = (value: (b: TimeRow) => number) => (b: TimeRow) => (b.count > 0 ? value(b) : null);
  const ms = (name: string, value: (b: TimeRow) => number): NumberField<TimeRow> => ({
    name,
    width: 10,
    kind: "number",
    format: f.ms,
    value: timed(value),
  });
  return tableSheet(kit, {
    name: spec.name,
    title: spec.title,
    meta: spec.meta,
    table: spec.table,
    rows: spec.rows,
    freeze: 1,
    fields: [
      {
        name: spec.daily ? "Date" : "Time",
        width: spec.daily ? 14 : 19,
        kind: "number",
        format: spec.daily ? f.date : f.dateTime,
        value: (b) => excelTime(b.t),
        style: { align: "left" },
        total: "label",
      },
      {
        name: "Slow queries",
        width: 12,
        kind: "number",
        format: f.count,
        value: (b) => b.count,
        total: "sum",
        look: "bar",
      },
      {
        name: "Other",
        width: 10,
        kind: "number",
        format: f.count,
        value: (b) => b.count - b.collscans,
        total: "sum",
      },
      {
        name: "Collection scans",
        width: 11,
        kind: "number",
        format: f.count,
        value: (b) => b.collscans,
        total: "sum",
        look: "flag",
      },
      {
        name: "Total time",
        width: 12,
        kind: "number",
        format: f.duration,
        value: (b) => days(b.totalMs),
        total: "sum",
      },
      ms("p50", (b) => b.p50Ms),
      { ...ms("p95", (b) => b.p95Ms), style: { bold: true, color: kit.accent }, look: "latency" },
      ms("Max", (b) => b.maxMs),
    ],
  });
}

export async function exportMongoReport(): Promise<void> {
  const state = mongoStore.getState();
  const result = state.result;
  if (!result || (result.summary.count === 0 && result.events.length === 0)) {
    state.showToast("Nothing to export yet");
    return;
  }
  const from = sourceInfo(state);
  try {
    await saveWorkbook(
      "mongo",
      {
        title: `MongoDB report · ${from.title}`,
        subject: from.title,
        fileName: `mongodb-report-${fileStamp()}.xlsx`,
      },
      (kit) => buildReport(kit, result, state.filters, from),
    );
    state.showToast("Excel report downloaded");
  } catch (error) {
    console.error(error);
    state.showToast("Excel export failed");
  }
}

async function buildReport(
  kit: Kit,
  result: MongoAggregationResult,
  filters: MongoFilters,
  from: ReturnType<typeof sourceInfo>,
): Promise<void> {
  await kit.book.ready;
  const { f } = kit;
  const { summary } = result;
  const total = summary.totalMs;

  // ── Data sheets ──
  const shapes = result.shapes;
  const shapeInfo = await tableSheet(kit, {
    name: "Queries",
    title: "Query shapes",
    meta: [plural(shapes.length, "shape"), `${formatNum(summary.count)} slow queries`],
    table: "Queries",
    freeze: 2,
    rows: shapes,
    fields: [
      collection<MongoShape>((r) => r.ns),
      operation<MongoShape>((r) => r.op),
      { name: "Query", width: 60, kind: "text", mono: true, value: shapeText },
      {
        name: "Problems",
        width: 42,
        kind: "text",
        value: (r) =>
          shapeIssues(r)
            .map(({ issue }) => ISSUE_LABELS[issue])
            .join(", "),
        style: { color: "B45309" },
      },
      ...withMax(metricFields(kit, total), shapes),
      { name: "Plan", width: 50, kind: "text", mono: true, value: (r) => planText(r.plan) },
      {
        name: "Plans",
        width: 7,
        kind: "number",
        format: f.count,
        value: (r) => r.planCount,
      },
      {
        name: "Missing indexes",
        width: 60,
        kind: "text",
        mono: true,
        value: (r) => r.indexCommands.join("; "),
      },
      seen<MongoShape>("First seen", kit, (r) => r.firstAt),
      seen<MongoShape>("Last seen", kit, (r) => r.lastAt),
    ],
  });

  const suggestions = result.suggestions;
  const suggestionInfo =
    suggestions.length > 0
      ? await tableSheet(kit, {
          name: "Missing indexes",
          title: "Missing indexes",
          meta: [
            plural(suggestions.length, "index", "indexes"),
            `${formatNum(suggestions.reduce((sum, s) => sum + s.count, 0))} slow queries`,
          ],
          table: "MissingIndexes",
          rows: suggestions,
          fields: [
            collection<MongoSuggestion>((r) => r.ns),
            { name: "Index", width: 40, kind: "text", mono: true, value: (r) => r.keys },
            {
              name: "Slow queries",
              width: 12,
              kind: "number",
              format: f.count,
              value: (r) => r.count,
              total: "sum",
              look: "bar",
            },
            {
              name: "Total time",
              width: 12,
              kind: "number",
              format: f.duration,
              value: (r) => days(r.totalMs),
              total: "sum",
              look: "bar",
            },
            {
              name: "Read per result",
              width: 14,
              kind: "number",
              format: f.ratio,
              value: readsPerResult,
            },
            {
              name: "Query shapes",
              width: 9,
              kind: "number",
              format: f.count,
              value: (r) => r.shapes.length,
            },
            {
              name: "Plan now",
              width: 40,
              kind: "text",
              mono: true,
              value: (r) => planText(r.plan),
            },
            { name: "Command", width: 90, kind: "text", mono: true, value: (r) => r.command },
          ],
        })
      : null;

  if (result.indexes.length > 0)
    await tableSheet(kit, {
      name: "Indexes used",
      title: "Indexes used",
      meta: [plural(result.indexes.length, "index", "indexes")],
      table: "IndexesUsed",
      freeze: 2,
      rows: result.indexes,
      fields: [
        collection<MongoIndexUsage>((r) => r.ns, false),
        { name: "Index", width: 40, kind: "text", mono: true, value: (r) => indexLabel(r.keys) },
        { name: "Query shapes", width: 9, kind: "number", format: f.count, value: (r) => r.shapes },
        // No totals: a query that reads several indexes counts for each of them.
        ...metricFields<MongoIndexUsage>(kit, total).map((field) => {
          const plain = { ...field };
          delete plain.total;
          return plain;
        }),
      ],
    });

  const collectionInfo = await tableSheet(kit, {
    name: "Collections",
    title: "Collections",
    meta: [plural(result.collections.length, "collection")],
    table: "Collections",
    freeze: 1,
    rows: result.collections,
    fields: [
      collection<MongoCollection>((r) => r.ns),
      { name: "Query shapes", width: 9, kind: "number", format: f.count, value: (r) => r.shapes },
      ...withMax(metricFields(kit, total), result.collections),
    ],
  });

  const operations = result.operations;
  const operationInfo =
    operations.length > 0
      ? await tableSheet(kit, {
          name: "Slowest runs",
          title: "Slowest runs",
          meta: [plural(operations.length, "run"), `sorted by ${ORDER_LABEL[filters.order]}`],
          table: "SlowestRuns",
          freeze: 1,
          rows: operations,
          fields: [
            seen<MongoOperation>("Time", kit, (r) => r.at),
            collection<MongoOperation>((r) => r.ns, false),
            operation<MongoOperation>((r) => r.op),
            {
              name: "Duration",
              width: 11,
              kind: "number",
              format: f.ms,
              value: (r) => r.durationMs,
              style: { bold: true, color: kit.accent },
              look: "latency",
            },
            {
              name: "Planning",
              width: 10,
              kind: "number",
              format: f.ms,
              value: (r) => r.planningMs,
            },
            {
              name: "Storage wait",
              width: 10,
              kind: "number",
              format: f.ms,
              value: (r) => r.readMs,
            },
            { name: "CPU", width: 10, kind: "number", format: f.ms, value: (r) => r.cpuMs },
            { name: "Docs read", width: 12, kind: "number", format: f.count, value: (r) => r.docs },
            {
              name: "Keys read",
              width: 12,
              kind: "number",
              format: f.count,
              value: (r) => r.keysRead,
            },
            {
              name: "Returned",
              width: 11,
              kind: "number",
              format: f.count,
              value: (r) => r.returned,
            },
            {
              name: "Response size",
              width: 11,
              kind: "number",
              format: f.bytes,
              value: (r) => r.responseBytes,
            },
            {
              name: "Problems",
              width: 42,
              kind: "text",
              value: (r) => r.issues.map((issue) => ISSUE_LABELS[issue]).join(", "),
              style: { color: "B45309" },
            },
            { name: "Plan", width: 44, kind: "text", mono: true, value: (r) => planText(r.plan) },
            {
              name: "Client",
              width: 22,
              kind: "text",
              mono: true,
              value: (r) => clientLabel(r.client),
            },
            { name: "User", width: 20, kind: "text", value: (r) => userLabel(r.user) },
          ],
        })
      : null;

  if (result.users.length > 0)
    await tableSheet(kit, {
      name: "Users",
      title: "Users",
      meta: [plural(result.users.length, "user")],
      table: "Users",
      freeze: 1,
      rows: result.users,
      fields: [
        { name: "User", width: 22, kind: "text", value: (r) => userLabel(r.name), total: "label" },
        { name: "Login database", width: 14, kind: "text", value: (r) => r.db },
        seen<MongoUser>("First activity", kit, (r) => r.active.from),
        seen<MongoUser>("Last activity", kit, (r) => r.active.to),
        {
          name: "Addresses",
          width: 10,
          kind: "number",
          format: f.count,
          value: (r) => r.clientCount,
        },
        { name: "Connected with", width: 28, kind: "text", value: (r) => userTools(r).join(", ") },
        {
          name: "Logins",
          width: 9,
          kind: "number",
          format: f.count,
          value: (r) => r.logins,
          total: "sum",
        },
        {
          name: "Failed logins",
          width: 9,
          kind: "number",
          format: f.count,
          value: (r) => r.failedLogins,
          total: "sum",
          look: "errors",
        },
        {
          name: "Denied commands",
          width: 10,
          kind: "number",
          format: f.count,
          value: (r) => r.denied,
          total: "sum",
          look: "errors",
        },
        {
          name: "Changes",
          width: 9,
          kind: "number",
          format: f.count,
          value: (r) => r.changes,
          total: "sum",
        },
        ...withMax(metricFields(kit, total), result.users),
      ],
    });

  if (result.clients.length > 0)
    await tableSheet(kit, {
      name: "Clients",
      title: "Clients",
      meta: [
        result.clients.length < result.clientCount
          ? `${formatNum(result.clients.length)} of ${formatNum(result.clientCount)} addresses`
          : plural(result.clientCount, "address", "addresses"),
      ],
      table: "Clients",
      freeze: 1,
      rows: result.clients,
      fields: [
        {
          name: "Address",
          width: 22,
          kind: "text",
          mono: true,
          value: (r) => clientLabel(r.name),
          total: "label",
        },
        {
          name: "Connections",
          width: 11,
          kind: "number",
          format: f.count,
          value: (r) => r.opened,
          total: "sum",
        },
        {
          name: "Logins",
          width: 9,
          kind: "number",
          format: f.count,
          value: (r) => r.logins,
          total: "sum",
        },
        {
          name: "Failed logins",
          width: 9,
          kind: "number",
          format: f.count,
          value: (r) => r.failedLogins,
          total: "sum",
          look: "errors",
        },
        { name: "Users", width: 28, kind: "text", value: (r) => r.users.map(userLabel).join(", ") },
        ...withMax(metricFields(kit, total), result.clients),
      ],
    });

  if (result.drivers.length > 0)
    await tableSheet(kit, {
      name: "Drivers",
      title: "Drivers",
      meta: [plural(result.drivers.length, "driver")],
      table: "Drivers",
      rows: result.drivers,
      fields: [
        { name: "Tool", width: 26, kind: "text", value: toolLabel, total: "label" },
        { name: "Driver", width: 30, kind: "text", mono: true, value: (r) => r.name },
        { name: "Version", width: 14, kind: "text", mono: true, value: (r) => r.version },
        { name: "Platform", width: 30, kind: "text", value: (r) => r.platform },
        { name: "OS", width: 24, kind: "text", value: (r) => r.os },
        {
          name: "Connections",
          width: 12,
          kind: "number",
          format: f.count,
          value: (r) => r.connections,
          total: "sum",
          look: "bar",
        },
      ],
    });

  if (result.events.length > 0)
    await tableSheet(kit, {
      name: "Server events",
      title: "Server events",
      meta: [
        plural(result.events.length, "event"),
        `${formatNum(result.events.reduce((sum, e) => sum + e.count, 0))} log lines`,
      ],
      table: "ServerEvents",
      rows: result.events,
      fields: [
        {
          name: "Level",
          width: 9,
          kind: "choice",
          value: (r) => levelLabel(r.severity),
          tone: levelTone,
          total: "label",
        },
        { name: "Component", width: 14, kind: "text", value: (r) => r.component },
        { name: "ID", width: 9, kind: "number", format: "0", value: (r) => r.id },
        { name: "Event", width: 48, kind: "text", value: (r) => r.message },
        { name: "Code", width: 22, kind: "text", mono: true, value: (r) => r.code },
        {
          name: "Times",
          width: 10,
          kind: "number",
          format: f.count,
          value: (r) => r.count,
          total: "sum",
          look: "bar",
        },
        seen<MongoEvent>("First seen", kit, (r) => r.firstAt),
        seen<MongoEvent>("Last seen", kit, (r) => r.lastAt),
        {
          name: "Users",
          width: 30,
          kind: "text",
          value: (r) =>
            r.users.some((user) => user.name)
              ? r.users
                  .map((user) => `${userLabel(user.name)} (${formatNum(user.count)})`)
                  .join(", ")
              : "",
        },
        {
          name: "Most common detail",
          width: 80,
          kind: "text",
          mono: true,
          value: (r) => r.details[0]?.text ?? "",
        },
      ],
    });

  // ── Time ──
  const quiet = (t: number): TimeRow => ({
    t,
    count: 0,
    collscans: 0,
    totalMs: 0,
    p50Ms: 0,
    p95Ms: 0,
    maxMs: 0,
  });
  const hours = fillTime(result.hourly, HOUR_MS, quiet);
  const dayRows = fillTime(result.daily, DAY_MS, quiet);
  const span = hours.length > 0 ? [periodText(hours[0]!.t, hours[hours.length - 1]!.t)] : [];
  const dayInfo =
    dayRows.length >= 2
      ? await timeSheet(kit, {
          name: "Days",
          title: "Slow queries per day",
          table: "Days",
          meta: [plural(dayRows.length, "day"), ...span],
          rows: dayRows,
          daily: true,
        })
      : null;
  const hourInfo =
    hours.length > 0
      ? await timeSheet(kit, {
          name: "Hours",
          title: "Slow queries per hour",
          table: "Hours",
          meta: [plural(hours.length, "hour"), ...span],
          rows: hours,
          daily: false,
        })
      : null;

  const connectionHours = fillTime(result.connections.hourly, HOUR_MS, (t) => ({
    t,
    opened: 0,
    closed: 0,
    peak: 0,
  }));
  const connectionInfo =
    connectionHours.length > 0
      ? await tableSheet(kit, {
          name: "Connections",
          title: "Connections per hour",
          meta: [
            `${formatNum(result.connections.opened)} opened`,
            `at most ${formatNum(result.connections.peak)} open`,
          ],
          table: "Connections",
          freeze: 1,
          rows: connectionHours,
          fields: [
            {
              name: "Time",
              width: 19,
              kind: "number",
              format: f.dateTime,
              value: (h) => excelTime(h.t),
              style: { align: "left" },
              total: "label",
            },
            {
              name: "Opened",
              width: 11,
              kind: "number",
              format: f.count,
              value: (h) => h.opened,
              total: "sum",
              look: "bar",
            },
            {
              name: "Closed",
              width: 11,
              kind: "number",
              format: f.count,
              value: (h) => h.closed,
              total: "sum",
            },
            { name: "Most open", width: 11, kind: "number", format: f.count, value: (h) => h.peak },
          ],
        })
      : null;

  const distribution = await latencySheet(kit, {
    name: "Durations",
    title: "Slow query durations",
    meta: [`${formatNum(summary.count)} slow queries`, "17 ranges"],
    table: "Durations",
    unit: "Slow queries",
    series: [{ name: "Slow queries", bins: result.durationBins }],
  });

  // ── Charts ──
  const charts: Chart[] = [];
  const byHour = hourInfo !== null && (dayInfo === null || hourlyChart(hours));
  const line = byHour ? hourInfo : dayInfo;
  const points = byHour ? hours : dayRows;
  if (line) {
    const name = byHour ? "Time" : "Date";
    const axis = timeAxis(
      kit,
      points.map(({ t }) => t),
      byHour ? HOUR_MS : DAY_MS,
    );
    charts.push(
      countChart("Slow queries", axis, line.ref(name), [
        {
          name: "Other",
          color: kit.accent,
          ...chartData(line, points, "Other", (b) => b.count - b.collscans),
        },
        {
          name: "Collection scan",
          color: COLLSCAN,
          ...chartData(line, points, "Collection scans", (b) => b.collscans),
        },
      ]),
      latencyChart(kit, "Duration", axis, line.ref(name), [
        { name: "p50", ...chartData(line, points, "p50", (b) => (b.count > 0 ? b.p50Ms : null)) },
        { name: "p95", ...chartData(line, points, "p95", (b) => (b.count > 0 ? b.p95Ms : null)) },
        { name: "Max", ...chartData(line, points, "Max", (b) => (b.count > 0 ? b.maxMs : null)) },
      ]),
    );
  }
  if (distribution) charts.push({ ...distribution, title: "Duration distribution" });
  if (connectionInfo && result.connections.opened > 0) {
    const axis = timeAxis(
      kit,
      connectionHours.map(({ t }) => t),
      HOUR_MS,
    );
    const opened = chartData(connectionInfo, connectionHours, "Opened", (h) => h.opened);
    let peak = 0;
    for (const value of opened.values) peak = Math.max(peak, value ?? 0);
    charts.push({
      kind: "column",
      title: "Connections opened",
      categories: { ref: connectionInfo.ref("Time"), values: axis.values, format: axis.format },
      series: [{ name: "Opened", color: MUTED, ...opened }],
      format: countAxis(peak),
      labelEvery: axis.labelEvery,
      gap: connectionHours.length > 60 ? 20 : 50,
    });
  }

  // ── Ranked lists, each row opening its table row ──
  const nsRuns = (op: string, ns: string, rest = ""): Run[] => [
    { text: op, bold: true, color: TAG[opTone(op)][1], size: 9, font: MONO },
    { text: `  ${collectionLabel(ns)}${rest}`, font: MONO, size: 9, color: INK },
  ];
  const linkTo = (info: TableInfo, i: number, column = 1) =>
    i < MAX_TABLE_ROWS ? { link: sheetRef(info.sheet, column, FIRST_ROW + i) } : {};
  const indexOf = <T>(rows: readonly T[]) => new Map(rows.map((row, i) => [row, i]));
  const shapeAt = indexOf(shapes);
  const shapeItems = topBy(shapes, LIST_ITEMS, (s) => s.totalMs).map((s): RankedItem => ({
    label: nsRuns(s.op, s.ns, `  ${shapeText(s)}`),
    value: days(s.totalMs),
    ...linkTo(shapeInfo, shapeAt.get(s)!),
  }));
  const collectionAt = indexOf(result.collections);
  const collectionItems = topBy(result.collections, LIST_ITEMS, (c) => c.totalMs).map(
    (c): RankedItem => ({
      label: collectionLabel(c.ns),
      value: days(c.totalMs),
      ...linkTo(collectionInfo, collectionAt.get(c)!),
    }),
  );
  const third =
    suggestionInfo !== null
      ? {
          title: "Missing indexes by time",
          format: f.duration,
          items: suggestions.slice(0, LIST_ITEMS).map((s, i): RankedItem => ({
            label: [
              { text: collectionLabel(s.ns), size: 9, color: INK },
              { text: `  ${s.keys}`, font: MONO, size: 9, color: MUTED },
            ],
            value: days(s.totalMs),
            ...linkTo(suggestionInfo, i),
          })),
        }
      : {
          title: "Slowest runs",
          format: f.ms,
          items: operationInfo
            ? topBy(operations, LIST_ITEMS, (o) => o.durationMs).map((o): RankedItem => ({
                label: nsRuns(o.op, o.ns),
                value: o.durationMs,
                ...linkTo(operationInfo, operations.indexOf(o)),
              }))
            : [],
        };

  // ── Overview ──
  const reads = readsPerResult(summary);
  const kpis: Kpi[] = [
    {
      label: "Total time",
      value: days(total),
      format: f.duration,
      detail: `slowest ${formatDuration(summary.maxMs)}`,
    },
    {
      label: "p95 duration",
      value: summary.p95Ms,
      format: f.ms,
      tone: "accent",
      detail: `p50 ${formatMs(summary.p50Ms)} · p99 ${formatMs(summary.p99Ms)}`,
      trend: line?.ref("p95"),
    },
    {
      label: "Read per result",
      value: reads,
      format: f.ratio,
      tone: reads >= 100 ? "warn" : undefined,
      detail: `${formatNum(summary.docs)} documents read`,
    },
  ];
  // Older servers do not log these times.
  if (summary.planningMs > 0)
    kpis.push({
      label: "Choosing plans",
      value: ratio(summary.planningMs, total),
      format: f.percent,
      tone: summary.planningMs > total / 5 ? "warn" : undefined,
      detail: `${formatDuration(summary.planningMs)} of total time`,
    });
  if (summary.readMs > 0)
    kpis.push({
      label: "Waiting on storage",
      value: ratio(summary.readMs, total),
      format: f.percent,
      detail: `${formatDuration(summary.readMs)} of total time`,
    });
  kpis.push(
    {
      label: "Collection scans",
      value: summary.collscans,
      format: f.count,
      tone: summary.collscans > 0 ? "warn" : undefined,
      detail: `${formatPercent(ratio(summary.collscans, summary.count))} of slow queries`,
      trend: line?.ref("Collection scans"),
    },
    {
      label: "Missing indexes",
      value: suggestions.length,
      format: f.count,
      tone: suggestions.length > 0 ? "warn" : undefined,
      detail: `${formatNum(suggestions.reduce((sum, s) => sum + s.count, 0))} slow queries`,
    },
  );

  const issue = (name: MongoIssue): Fact => ({
    label: ISSUE_LABELS[name],
    value: result.issues[name].count,
    format: f.count,
    tone: result.issues[name].count > 0 ? (name === "failed" ? "bad" : "warn") : undefined,
  });
  const { connections } = result;

  await overviewSheet(kit, {
    kicker: "MongoDB report",
    title: from.title,
    meta: [...span, ...from.meta, `${formatNum(result.totalLines)} log lines`, generated()],
    filters: filterNotes(filters),
    lead: {
      label: "Slow queries",
      value: summary.count,
      format: f.count,
      detail: `${formatNum(shapes.length)} distinct · ${plural(result.collections.length, "collection")}`,
      aside: byHour ? "per hour" : "per day",
      trend: line?.ref("Slow queries"),
    },
    kpis,
    charts,
    lists: [
      { title: "Query shapes by time", format: f.duration, items: shapeItems },
      { title: "Collections by time", format: f.duration, items: collectionItems },
      third,
    ],
    facts: {
      title: "Details",
      columns: [
        [
          { label: "Connections opened", value: connections.opened, format: f.count },
          { label: "Most open at once", value: connections.peak, format: f.count },
          { label: "Logins", value: connections.logins, format: f.count },
          {
            label: "Failed logins",
            value: connections.failedLogins,
            format: f.count,
            tone: connections.failedLogins > 0 ? "bad" : undefined,
          },
        ],
        MONGO_ISSUES.slice(0, 4).map(issue),
        MONGO_ISSUES.slice(4).map(issue),
      ],
    },
    contents: [
      { sheet: "Queries", detail: plural(shapes.length, "shape") },
      ...(suggestionInfo
        ? [{ sheet: "Missing indexes", detail: plural(suggestions.length, "index", "indexes") }]
        : []),
      ...(result.indexes.length > 0
        ? [{ sheet: "Indexes used", detail: plural(result.indexes.length, "index", "indexes") }]
        : []),
      { sheet: "Collections", detail: plural(result.collections.length, "collection") },
      ...(operationInfo
        ? [{ sheet: "Slowest runs", detail: plural(operations.length, "run") }]
        : []),
      ...(result.users.length > 0
        ? [{ sheet: "Users", detail: plural(result.users.length, "user") }]
        : []),
      ...(result.clients.length > 0
        ? [{ sheet: "Clients", detail: plural(result.clients.length, "address", "addresses") }]
        : []),
      ...(result.drivers.length > 0
        ? [{ sheet: "Drivers", detail: plural(result.drivers.length, "driver") }]
        : []),
      ...(result.events.length > 0
        ? [{ sheet: "Server events", detail: plural(result.events.length, "event") }]
        : []),
      ...(dayInfo ? [{ sheet: "Days", detail: plural(dayRows.length, "day") }] : []),
      ...(hourInfo ? [{ sheet: "Hours", detail: plural(hours.length, "hour") }] : []),
      ...(connectionInfo
        ? [{ sheet: "Connections", detail: plural(connectionHours.length, "hour") }]
        : []),
      { sheet: "Durations", detail: "17 ranges" },
    ],
  });
}
