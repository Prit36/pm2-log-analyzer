/** The PM2 report: an overview dashboard, then endpoints, cron jobs, days, hours and latency. */
import { filteredApi, sortedApi } from "../components/ApiTable";
import { cronRows } from "../components/CronTable";
import { bucketTime } from "../components/charts/time";
import type { AggregatedEndpoint, CronAggregated, DaySummary, HourlyBucket } from "../parser";
import { analysisStore, type AnalysisFilters, type ApiSortKey } from "../store/analysisStore";
import { formatDate, formatMs, formatNum, plural } from "../utils/format";
import { p95Range, sumLatencyBins } from "../utils/latencyBins";
import type { Chart } from "./chart";
import {
  countAxis,
  countChart,
  chartData,
  DAY_MS,
  days,
  ERROR,
  excelTime,
  fileStamp,
  FIRST_ROW,
  fillTime,
  generated,
  heatmapSheet,
  HOUR_MS,
  hourlyChart,
  hourLabels,
  latencyChart,
  latencySheet,
  MAX_TABLE_ROWS,
  methodRuns,
  methodTone,
  MUTED,
  overviewSheet,
  periodText,
  rateTotal,
  ratio,
  errorTone,
  formatPercent,
  saveWorkbook,
  sourceInfo,
  tableSheet,
  timeAxis,
  topBy,
  type Field,
  type Kit,
  type Kpi,
  type RankedItem,
  type TableInfo,
} from "./report";
import { sheetRef } from "./xlsx";

const LIST_ITEMS = 8;

const SORT_LABEL: Record<ApiSortKey, string> = {
  p95Ms: "p95",
  p99Ms: "p99",
  avgMs: "average",
  maxMs: "max",
  count: "requests",
  errorCount: "errors",
  path: "endpoint",
};

type State = ReturnType<typeof analysisStore.getState>;

/** Requests in one hour or day; times are null when there were none. */
export type Point = {
  t: number;
  count: number;
  errors: number;
  slow: number;
  avg: number | null;
  p95: number | null;
  p99: number | null;
  max: number | null;
};

const quiet = (t: number): Point => ({
  t,
  count: 0,
  errors: 0,
  slow: 0,
  avg: null,
  p95: null,
  p99: null,
  max: null,
});

function point(t: number, stats: HourlyBucket | DaySummary, slow = 0): Point {
  const timed = stats.count > 0;
  return {
    t,
    count: stats.count,
    errors: stats.errorCount,
    slow,
    avg: timed ? stats.avgMs : null,
    p95: timed ? stats.p95Ms : null,
    p99: timed ? stats.p99Ms : null,
    max: timed ? stats.maxMs : null,
  };
}

/** A cron run's "2026-08-06T00:26:35" as an Excel time. */
function runTime(stamp: string | undefined): number | null {
  const match = stamp?.match(/^(\d{4})-(\d\d)-(\d\d)[T ](\d\d):(\d\d)(?::(\d\d))?/);
  if (!match) return null;
  const [, y, mo, d, h, mi, s] = match.map(Number) as number[];
  return excelTime(Date.UTC(y!, mo! - 1, d!, h!, mi!, s || 0));
}

/** The filters that change an endpoint's numbers: all but methods and search. */
export function pm2FilterNotes(filters: AnalysisFilters): string[] {
  const notes: string[] = [];
  if (filters.dateFilter !== "all") notes.push(`Day ${formatDate(filters.dateFilter)}`);
  if (filters.statusFamily !== "all") notes.push(`Status ${filters.statusFamily}`);
  if (filters.minMs > 0) notes.push(`Response time ≥ ${formatMs(filters.minMs)}`);
  if (filters.normalizeMode === "stripQuery") notes.push("Query strings stripped");
  if (filters.normalizeMode === "exact") notes.push("Exact paths");
  return notes;
}

function filterNotes(filters: AnalysisFilters): string[] {
  const notes = pm2FilterNotes(filters);
  if (filters.methods.length > 0) notes.push(`Methods ${filters.methods.join(", ")}`);
  const query = filters.query.trim();
  if (query) notes.push(`Search "${query}"`);
  const cronQuery = filters.cronQuery.trim();
  if (cronQuery) notes.push(`Cron search "${cronQuery}"`);
  if (filters.cronMinMs > 0) notes.push(`Cron runs ≥ ${formatMs(filters.cronMinMs)}`);
  if (filters.cronShowFailedOnly) notes.push("Failed cron jobs only");
  return notes;
}

/** Days in view: all dated ones, or the one picked in the filter bar. */
export function daysInView(daily: readonly DaySummary[], dateFilter: string): DaySummary[] {
  return daily.filter(
    (d) => (dateFilter === "all" || d.date === dateFilter) && bucketTime(d.date) != null,
  );
}

function endpointFields(kit: Kit, requests: number, rows: AggregatedEndpoint[]) {
  const { f } = kit;
  let max = 0;
  let min = Infinity;
  for (const row of rows) {
    if (row.maxMs > max) max = row.maxMs;
    if (row.minMs < min) min = row.minMs;
  }
  const ms = (name: string, value: (row: AggregatedEndpoint) => number) =>
    ({ name, width: 10, kind: "number", format: f.ms, value }) satisfies Field<AggregatedEndpoint>;
  const fields: Field<AggregatedEndpoint>[] = [
    {
      name: "Method",
      width: 10,
      kind: "choice",
      value: (r) => r.method,
      tone: methodTone,
      mono: true,
      total: "label",
    },
    { name: "Endpoint", width: 60, kind: "text", mono: true, value: (r) => r.path },
    {
      name: "Requests",
      width: 13,
      kind: "number",
      format: f.count,
      value: (r) => r.count,
      total: "sum",
      look: "bar",
    },
    {
      name: "Share",
      width: 9,
      kind: "number",
      format: f.percent,
      value: (r) => ratio(r.count, requests),
      total: "sum",
    },
    {
      name: "Errors",
      width: 10,
      kind: "number",
      format: f.count,
      value: (r) => r.errorCount,
      total: "sum",
      look: "errors",
    },
    {
      name: "Error rate",
      width: 10,
      kind: "number",
      format: f.percent,
      value: (r) => ratio(r.errorCount, r.count),
      total: rateTotal("Errors", "Requests"),
      look: "rate",
    },
    {
      name: "Time spent",
      width: 12,
      kind: "number",
      format: f.duration,
      value: (r) => days(r.count * r.avgMs),
      total: "sum",
      look: "bar",
    },
    {
      ...ms("Avg", (r) => r.avgMs),
      total: {
        formula: (c) =>
          `IFERROR(SUBTOTAL(109,${c("Time spent")})*${DAY_MS}/SUBTOTAL(109,${c("Requests")}),0)`,
        value: (sum) => ratio(sum("Time spent") * DAY_MS, sum("Requests")),
      },
    },
    ms("p50", (r) => r.p50Ms),
    ms("p90", (r) => r.p90Ms),
    { ...ms("p95", (r) => r.p95Ms), style: { bold: true, color: kit.accent }, look: "latency" },
    ms("p99", (r) => r.p99Ms),
    {
      ...ms("Max", (r) => r.maxMs),
      total: { formula: (c) => `SUBTOTAL(104,${c("Max")})`, value: () => max },
    },
    {
      ...ms("Min", (r) => r.minMs),
      total: {
        formula: (c) => `SUBTOTAL(105,${c("Min")})`,
        value: () => (rows.length > 0 ? min : 0),
      },
    },
  ];
  return fields;
}

function cronFields(kit: Kit, rows: readonly CronAggregated[]): Field<CronAggregated>[] {
  const { f } = kit;
  // Days hold minutes and hours but no milliseconds, so short jobs are written in those.
  const long = rows.some((r) => Math.max(r.maxMs, r.lastDurationMs ?? 0) >= 60_000);
  const format = long ? f.duration : f.ms;
  const time = (ms: number) => (long ? days(ms) : ms);
  const duration = (name: string, value: (row: CronAggregated) => number) =>
    ({
      name,
      width: 10,
      kind: "number",
      format,
      value: (r) => (r.runs > 0 ? time(value(r)) : null),
    }) satisfies Field<CronAggregated>;
  return [
    { name: "Job", width: 46, kind: "text", mono: true, value: (r) => r.name, total: "label" },
    {
      name: "Runs",
      width: 10,
      kind: "number",
      format: f.count,
      value: (r) => r.runs,
      total: "sum",
      look: "bar",
    },
    {
      name: "Starts",
      width: 9,
      kind: "number",
      format: f.count,
      value: (r) => r.starts,
      total: "sum",
    },
    {
      name: "Fails",
      width: 9,
      kind: "number",
      format: f.count,
      value: (r) => r.fails,
      total: "sum",
      look: "errors",
    },
    {
      name: "Last run",
      width: 19,
      kind: "number",
      format: f.dateTime,
      value: (r) => runTime(r.lastRunTs),
      style: { align: "left" },
    },
    {
      name: "Last duration",
      width: 11,
      kind: "number",
      format,
      value: (r) => (r.lastDurationMs === undefined ? null : time(r.lastDurationMs)),
    },
    duration("Avg", (r) => r.avgMs),
    duration("p50", (r) => r.p50Ms),
    duration("p90", (r) => r.p90Ms),
    { ...duration("p95", (r) => r.p95Ms), style: { bold: true, color: kit.accent } },
    duration("p99", (r) => r.p99Ms),
    duration("Max", (r) => r.maxMs),
    duration("Min", (r) => r.minMs),
  ];
}

/** Requests per hour or day, with their errors and response times. */
function timeSheet(
  kit: Kit,
  spec: {
    name: string;
    title: string;
    table: string;
    meta: string[];
    rows: Point[];
    label: string;
    format: string;
    time: (t: number) => number;
    daily?: boolean;
  },
): Promise<TableInfo> {
  const { f } = kit;
  const ms = (name: string, value: (p: Point) => number | null) =>
    ({ name, width: 10, kind: "number", format: f.ms, value }) satisfies Field<Point>;
  const fields: Field<Point>[] = [
    {
      name: spec.label,
      width: spec.daily ? 14 : 19,
      kind: "number",
      format: spec.format,
      value: (p) => spec.time(p.t),
      style: { align: "left" },
      total: "label",
    },
  ];
  if (spec.daily)
    fields.push({
      name: "Weekday",
      width: 9,
      kind: "number",
      format: f.weekday,
      value: (p) => excelTime(p.t),
      style: { align: "left", color: MUTED },
    });
  fields.push(
    {
      name: "Requests",
      width: 12,
      kind: "number",
      format: f.count,
      value: (p) => p.count,
      total: "sum",
      look: "bar",
    },
    {
      name: "Below 400",
      width: 11,
      kind: "number",
      format: f.count,
      value: (p) => p.count - p.errors,
      total: "sum",
    },
    {
      name: "Errors",
      width: 10,
      kind: "number",
      format: f.count,
      value: (p) => p.errors,
      total: "sum",
      look: "errors",
    },
    {
      name: "Error rate",
      width: 10,
      kind: "number",
      format: f.percent,
      value: (p) => (p.count > 0 ? p.errors / p.count : null),
      total: rateTotal("Errors", "Requests"),
      look: "rate",
    },
  );
  if (spec.daily)
    fields.push({
      name: "Slow (≥ 3 s)",
      width: 11,
      kind: "number",
      format: f.count,
      value: (p) => p.slow,
      total: "sum",
    });
  fields.push(
    ms("Avg", (p) => p.avg),
    { ...ms("p95", (p) => p.p95), style: { bold: true, color: kit.accent }, look: "latency" },
    ms("p99", (p) => p.p99),
    ms("Max", (p) => p.max),
  );
  return tableSheet(kit, {
    name: spec.name,
    title: spec.title,
    meta: spec.meta,
    table: spec.table,
    fields,
    rows: spec.rows,
    freeze: 1,
  });
}

export type Times = {
  period: string | undefined;
  /** Dated days and hours, quiet ones included; empty for logs without dates. */
  days: Point[];
  hours: Point[];
  /** How the timeline charts count: "per hour", "per day" or "by hour of day". */
  step: string;
  /** Requests (below 400 and errors) and response times over time. */
  charts: [Chart, Chart];
  byHourOfDay: Chart | null;
  /** The timeline sheet's cells of a column, for sparklines. */
  trend: (column: "Requests" | "Error rate" | "p95") => string;
  contents: { sheet: string; detail: string }[];
};

/**
 * Writes Days (two or more days), Hours and Day × hour (two or more days) for the dated
 * `daily` stats, or an hour-of-day sheet from `profile` when no line had a date.
 */
export async function timeSheets(
  kit: Kit,
  daily: readonly DaySummary[],
  profile: readonly HourlyBucket[],
  note: string[],
): Promise<Times> {
  const { f } = kit;
  const byDay = new Map(daily.map((d) => [bucketTime(d.date)!, d]));
  const dayPoints = fillTime(
    daily.map((d) => point(bucketTime(d.date)!, d, d.slowCount)),
    DAY_MS,
    quiet,
  );
  const hourPoints: Point[] = [];
  for (const [t, d] of byDay)
    for (const h of d.hourlyStats) if (h.count > 0) hourPoints.push(point(t + h.hour * HOUR_MS, h));
  const undated = daily.length === 0;
  const hours = undated ? [] : fillTime(hourPoints, HOUR_MS, quiet);
  const period =
    dayPoints.length > 0
      ? periodText(dayPoints[0]!.t, dayPoints[dayPoints.length - 1]!.t)
      : undefined;
  const span = period ? [period] : [];

  let dayInfo: TableInfo | null = null;
  if (dayPoints.length >= 2)
    dayInfo = await timeSheet(kit, {
      name: "Days",
      title: "Requests per day",
      table: "Days",
      meta: [plural(dayPoints.length, "day"), ...span, ...note],
      rows: dayPoints,
      label: "Date",
      format: f.date,
      time: excelTime,
      daily: true,
    });

  // Logs without dates have only an hour-of-day profile.
  const hourOfDay = Array.from({ length: 24 }, (_, hour): Point => {
    const h = profile.find((bucket) => bucket.hour === hour);
    return h ? point(hour * HOUR_MS, h) : quiet(hour * HOUR_MS);
  });
  const hourRows = undated ? hourOfDay : hours;
  const hourInfo = await timeSheet(kit, {
    name: "Hours",
    title: undated ? "Requests by hour of day" : "Requests per hour",
    table: "Hours",
    meta: undated ? ["all days", ...note] : [plural(hours.length, "hour"), ...span, ...note],
    rows: hourRows,
    label: undated ? "Hour" : "Time",
    format: undated ? f.hour : f.dateTime,
    time: undated ? (t) => t / DAY_MS : excelTime,
  });

  const heat =
    dayPoints.length >= 2
      ? await heatmapSheet(kit, {
          name: "Day × hour",
          title: "Requests by day and hour",
          meta: [plural(dayPoints.length, "day"), ...note],
          days: dayPoints.map(({ t }) => {
            const counts = Array<number>(24).fill(0);
            for (const h of byDay.get(t)?.hourlyStats ?? []) counts[h.hour] = h.count;
            return { t, hours: counts };
          }),
        })
      : null;

  const byHour = !undated && (dayInfo === null || hourlyChart(hours));
  const info = byHour || undated ? hourInfo : dayInfo!;
  const rows = byHour || undated ? hourRows : dayPoints;
  const categories = info.ref(undated ? "Hour" : byHour ? "Time" : "Date");
  const axis = undated
    ? { values: hourOfDay.map(({ t }) => t / DAY_MS), format: f.hour, labelEvery: 3 }
    : timeAxis(
        kit,
        rows.map(({ t }) => t),
        byHour ? HOUR_MS : DAY_MS,
      );
  const titled = (title: string) => [title, ...note].join(" · ");
  const byHourTitle = titled("Requests by hour of day");
  const requests = countChart(undated ? byHourTitle : titled("Requests"), axis, categories, [
    {
      name: "Below 400",
      color: kit.accent,
      ...chartData(info, rows, "Below 400", (p) => p.count - p.errors),
    },
    { name: "Errors (≥ 400)", color: ERROR, ...chartData(info, rows, "Errors", (p) => p.errors) },
  ]);
  const latency = latencyChart(kit, titled("Response time"), axis, categories, [
    { name: "Avg", ...chartData(info, rows, "Avg", (p) => p.avg) },
    { name: "p95", ...chartData(info, rows, "p95", (p) => p.p95) },
    { name: "p99", ...chartData(info, rows, "p99", (p) => p.p99) },
  ]);

  let byHourOfDay: Chart | null = null;
  if (heat) {
    let peak = 0;
    for (const count of heat.profile) peak = Math.max(peak, count);
    byHourOfDay = {
      kind: "column",
      title: byHourTitle,
      categories: { ref: heat.header, values: hourLabels() },
      series: [{ name: "Requests", ref: heat.totals, values: heat.profile, color: kit.accent }],
      format: countAxis(peak),
      gap: 30,
    };
  }

  return {
    period,
    days: dayPoints,
    hours,
    step: undated ? "by hour of day" : byHour ? "per hour" : "per day",
    charts: [requests, latency],
    byHourOfDay,
    trend: (column) => info.ref(column),
    contents: [
      ...(dayInfo ? [{ sheet: "Days", detail: plural(dayPoints.length, "day") }] : []),
      { sheet: "Hours", detail: undated ? "24 hours" : plural(hours.length, "hour") },
      ...(heat ? [{ sheet: "Day × hour", detail: `${formatNum(dayPoints.length)} × 24` }] : []),
    ],
  };
}

export async function exportPm2Report(): Promise<void> {
  const state = analysisStore.getState();
  const endpoints = sortedApi();
  const cron = cronRows();
  if (!state.result || (endpoints.length === 0 && cron.length === 0)) {
    state.showToast("Nothing to export yet");
    return;
  }
  const from = sourceInfo(state);
  try {
    await saveWorkbook(
      "pm2",
      {
        title: `PM2 report · ${from.title}`,
        subject: from.title,
        fileName: `pm2-report-${fileStamp()}.xlsx`,
      },
      (kit) => buildReport(kit, state, from, endpoints, cron),
    );
    state.showToast("Excel report downloaded");
  } catch (error) {
    console.error(error);
    state.showToast("Excel export failed");
  }
}

async function buildReport(
  kit: Kit,
  state: State,
  from: ReturnType<typeof sourceInfo>,
  endpoints: AggregatedEndpoint[],
  cron: CronAggregated[],
): Promise<void> {
  await kit.book.ready;
  const { f } = kit;
  const result = state.result!;
  const filters = state.filters;
  const summary = result.summary;
  const all = filteredApi().all;
  // Methods and search pick endpoints only: the core's totals and times hold every one.
  const narrowed = filters.methods.length > 0 || filters.query.trim() !== "";
  let requests = 0;
  let errors = 0;
  let time = 0;
  let max = 0;
  for (const row of all) {
    requests += row.count;
    errors += row.errorCount;
    time += row.count * row.avgMs;
    if (row.maxMs > max) max = row.maxMs;
  }
  const total = narrowed ? requests : summary.matched;
  const errorTotal = narrowed ? errors : summary.errors;
  const avg = narrowed ? ratio(time, requests) : summary.avg;
  const slowest = narrowed ? max : summary.max;

  // ── Data sheets ──
  const endpointInfo = await tableSheet(kit, {
    name: "Endpoints",
    title: "Endpoints",
    meta: [
      plural(endpoints.length, "endpoint"),
      `${formatNum(requests)} requests`,
      `sorted by ${SORT_LABEL[filters.sortKey]}`,
    ],
    table: "Endpoints",
    fields: endpointFields(kit, requests, endpoints),
    rows: endpoints,
    freeze: 2,
  });

  if (cron.length > 0)
    await tableSheet(kit, {
      name: "Cron jobs",
      title: "Cron jobs",
      meta: [
        plural(cron.length, "job"),
        `${formatNum(result.cronSummary.starts)} starts`,
        `${formatNum(result.cronSummary.fails)} failed`,
      ],
      table: "CronJobs",
      fields: cronFields(kit, cron),
      rows: cron,
    });

  const times = await timeSheets(
    kit,
    daysInView(result.dailyStats, filters.dateFilter),
    result.hourlyStats,
    narrowed ? ["all endpoints"] : [],
  );

  const distribution = await latencySheet(kit, {
    name: "Latency",
    title: "Response times",
    meta: [`${formatNum(requests)} requests`, "17 ranges"],
    table: "Latency",
    unit: "Requests",
    series: [{ name: "Requests", bins: sumLatencyBins(all) }],
  });

  const samples = result.unmatchedSample;
  if (samples.length > 0)
    await tableSheet(kit, {
      name: "Unread lines",
      title: "Unread lines",
      meta: [`${formatNum(samples.length)} of ${formatNum(summary.unmatched)} unread lines`],
      table: "UnreadLines",
      fields: [
        { name: "#", width: 6, kind: "number", format: f.count, value: (s) => s.index },
        { name: "Line", width: 160, kind: "text", mono: true, value: (s) => s.line },
      ],
      rows: samples.map((line, i) => ({ index: i + 1, line })),
    });

  const charts: Chart[] = [...times.charts];
  if (distribution) charts.push(distribution);
  if (times.byHourOfDay) charts.push(times.byHourOfDay);

  // ── Ranked lists, each row opening its endpoint ──
  const byTime = topBy(all, LIST_ITEMS, (r) => r.count * r.avgMs);
  const byP95 = topBy(all, LIST_ITEMS, (r) => r.p95Ms);
  const byErrors = topBy(all, LIST_ITEMS, (r) => r.errorCount);
  const wanted = new Set([...byTime, ...byP95, ...byErrors]);
  const rowOf = new Map<AggregatedEndpoint, number>();
  const linked = Math.min(endpoints.length, MAX_TABLE_ROWS);
  for (let i = 0; i < linked && rowOf.size < wanted.size; i++)
    if (wanted.has(endpoints[i]!)) rowOf.set(endpoints[i]!, FIRST_ROW + i);
  const item = (r: AggregatedEndpoint, value: number): RankedItem => {
    const row = rowOf.get(r);
    return {
      label: methodRuns(r.method, r.path),
      value,
      ...(row ? { link: sheetRef(endpointInfo.sheet, 2, row) } : {}),
    };
  };

  // ── Overview ──
  // Hours are not kept per endpoint, so a search has no trend of its own.
  const trend = (column: Parameters<Times["trend"]>[0]) =>
    narrowed ? undefined : times.trend(column);
  const rate = ratio(errorTotal, total);
  const kpis: Kpi[] = [
    {
      label: "Error rate",
      value: rate,
      format: f.percent,
      tone: errorTone(rate),
      detail: `${formatNum(errorTotal)} responses ≥ 400`,
      trend: trend("Error rate"),
    },
    {
      label: "p95 latency",
      // Without the core's sketch, the p95 of some endpoints is known to a bin.
      value: narrowed ? p95Range(all) : summary.p95Ms,
      ...(narrowed ? {} : { format: f.ms }),
      tone: "accent",
      detail: `avg ${formatMs(avg)} · max ${formatMs(slowest)}`,
      trend: trend("p95"),
    },
  ];
  if (!narrowed)
    kpis.push({
      label: "Slow (≥ 3 s)",
      value: summary.slow,
      format: f.count,
      tone: summary.slow > 0 ? "warn" : undefined,
      detail: `${formatPercent(ratio(summary.slow, total))} of requests`,
    });
  kpis.push({
    label: "Time spent",
    value: days(time),
    format: f.duration,
    detail: `${formatMs(avg)} per request`,
  });
  const cronStats = result.cronSummary;
  if (cronStats.starts + cronStats.dones + cronStats.fails > 0)
    kpis.push({
      label: "Cron jobs",
      value: cronStats.jobs,
      format: f.count,
      tone: cronStats.fails > 0 ? "bad" : undefined,
      detail: cronStats.fails > 0 ? `${formatNum(cronStats.fails)} failed runs` : "no failed runs",
    });
  if (summary.unmatched > 0) {
    const unread = ratio(summary.unmatched, summary.unmatched + summary.matched);
    kpis.push({
      label: "Unread lines",
      value: summary.unmatched,
      format: f.count,
      tone: unread > 0.01 ? "warn" : undefined,
      detail: `${formatPercent(unread)} of lines`,
    });
  }

  await overviewSheet(kit, {
    kicker: "PM2 report",
    title: from.title,
    meta: [...(times.period ? [times.period] : []), ...from.meta, generated()],
    filters: filterNotes(filters),
    lead: {
      label: "Requests",
      value: total,
      format: f.count,
      detail: plural(all.length, "endpoint"),
      ...(narrowed ? {} : { aside: times.step }),
      trend: trend("Requests"),
    },
    kpis,
    charts,
    lists: [
      {
        title: "Most time spent",
        format: f.duration,
        items: byTime.map((r) => item(r, days(r.count * r.avgMs))),
      },
      { title: "Slowest by p95", format: f.ms, items: byP95.map((r) => item(r, r.p95Ms)) },
      { title: "Most errors", format: f.count, items: byErrors.map((r) => item(r, r.errorCount)) },
    ],
    contents: [
      { sheet: "Endpoints", detail: plural(endpoints.length, "row") },
      ...(cron.length > 0 ? [{ sheet: "Cron jobs", detail: plural(cron.length, "job") }] : []),
      ...times.contents,
      { sheet: "Latency", detail: "17 ranges" },
      ...(samples.length > 0
        ? [{ sheet: "Unread lines", detail: plural(samples.length, "sample") }]
        : []),
    ],
  });
}
