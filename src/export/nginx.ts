/** The Nginx report: an overview dashboard, then endpoints, errors, sources, times and latency. */
import { queryNginx } from "../hooks/useNginxParserWorker";
import { agentLabel, clientErrors, noCounts, statusText, valueLabel } from "../nginx/describe";
import { countryName, ipInfoStore } from "../nginx/ipLookup";
import type {
  NginxBreakdown,
  NginxCounts,
  NginxEndpoint,
  NginxErrorGroup,
  NginxFilters,
  NginxLatency,
  NginxResult,
  NginxSite,
  NginxSortKey,
  NginxTimeBucket,
} from "../nginx/types";
import {
  agentKindLabel,
  parseUserAgent,
  type AgentKind,
  type ParsedAgent,
} from "../nginx/userAgent";
import { nginxStore } from "../store/nginxStore";
import { formatDate, formatMs, formatNum, plural } from "../utils/format";
import type { Chart } from "./chart";
import {
  bytesAxis,
  chartData,
  countAxis,
  countChart,
  DAY_MS,
  days,
  ERROR,
  excelTime,
  fileStamp,
  fillTime,
  FIRST_ROW,
  formatPercent,
  generated,
  heatmapSheet,
  HOUR_MS,
  hourlyChart,
  hourLabels,
  INK,
  latencyChart,
  latencySheet,
  MAX_TABLE_ROWS,
  methodRuns,
  methodTone,
  MONO,
  MUTED,
  overviewSheet,
  periodText,
  ratio,
  saveWorkbook,
  sourceInfo,
  statusColor,
  statusTone,
  tableSheet,
  TAG,
  timeAxis,
  topBy,
  WARN,
  type Fact,
  type Field,
  type Kit,
  type Kpi,
  type NumberField,
  type RankedItem,
  type RankedList,
  type TableInfo,
  type TagTone,
} from "./report";
import { sheetRef } from "./xlsx";

const LIST_ITEMS = 8;
const MINUTE_MS = 60_000;

const SORT_LABEL: Record<NginxSortKey, string> = {
  count: "requests",
  clientErrors: "4xx",
  serverErrors: "5xx",
  bytes: "data sent",
  path: "endpoint",
  avgMs: "average",
  p95Ms: "p95",
  p99Ms: "p99",
  totalMs: "time spent",
};

const KIND_TONES: Record<AgentKind, TagTone> = {
  browser: "sky",
  bot: "amber",
  tool: "emerald",
  unknown: "slate",
};

type Timed = { requestTime: NginxLatency; upstreamTime: NginxLatency };
/** A logged time: its name, the prefix of its columns, and where a row keeps it. */
type Metric = { name: string; prefix: string; of: (row: Timed) => NginxLatency };

/** Sizes in the units of the sheets' byte format. */
function sizeText(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(2)} GB`;
  if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(1)} MB`;
  return `${(bytes / 1e3).toFixed(1)} KB`;
}

const msText = (ms: number | null) => (ms === null ? "–" : formatMs(ms));

function filterNotes(filters: NginxFilters): string[] {
  const notes = filters.focus.map(({ label }) => label);
  if (filters.dateFilter !== "all") notes.push(`Day ${formatDate(filters.dateFilter)}`);
  if (filters.statusFamily !== "all") notes.push(`Status ${filters.statusFamily}`);
  if (filters.statusCode !== 0) notes.push(`Status ${filters.statusCode}`);
  if (filters.methods.length > 0) notes.push(`Methods ${filters.methods.join(", ")}`);
  if (filters.minMs > 0)
    notes.push(
      `${filters.metric === "request" ? "Request" : "Upstream"} time ≥ ${formatMs(filters.minMs)}`,
    );
  const query = filters.query.trim();
  if (query) notes.push(`Search "${query}"`);
  if (filters.normalizeMode === "stripQuery") notes.push("Query strings stripped");
  if (filters.normalizeMode === "exact") notes.push("Exact paths");
  return notes;
}

function countField<R>(name: string, width: number, value: (row: R) => number): NumberField<R> {
  return { name, width, kind: "number", format: "#,##0", value, total: "sum" };
}

/** Requests, errors and data: the numbers every grouping carries. */
function countFields<R extends NginxCounts>(kit: Kit, total: number): Field<R>[] {
  const { f } = kit;
  return [
    { ...countField<R>("Requests", 13, (r) => r.count), look: "bar" },
    {
      name: "Share",
      width: 9,
      kind: "number",
      format: f.percent,
      value: (r) => ratio(r.count, total),
      total: "sum",
    },
    { ...countField<R>("4xx", 10, clientErrors), look: "flag" },
    { ...countField<R>("5xx", 10, (r) => r.serverErrorCount), look: "errors" },
    {
      name: "Error rate",
      width: 10,
      kind: "number",
      format: f.percent,
      value: (r) => (r.count > 0 ? r.errorCount / r.count : null),
      total: {
        formula: (c) =>
          `IFERROR((SUBTOTAL(109,${c("4xx")})+SUBTOTAL(109,${c("5xx")}))/SUBTOTAL(109,${c("Requests")}),0)`,
        value: (sum) => ratio(sum("4xx") + sum("5xx"), sum("Requests")),
      },
      look: "rate",
    },
    {
      name: "Data sent",
      width: 11,
      kind: "number",
      format: f.bytes,
      value: (r) => r.bodyBytes,
      total: "sum",
    },
  ];
}

/** "Request p95" where both times were logged, else "p95" or "Max". */
function columnTitle({ prefix }: Metric, name: string): string {
  if (prefix) return `${prefix} ${name}`;
  return /^p\d/.test(name) ? name : name[0]!.toUpperCase() + name.slice(1);
}

/** The times of one metric; blank where nothing was measured. */
function timeFields<R extends Timed>(kit: Kit, metric: Metric, rows: readonly R[]): Field<R>[] {
  const { f } = kit;
  const title = (name: string) => columnTitle(metric, name);
  const ms = (name: string, key: "avgMs" | "p50Ms" | "p90Ms" | "p95Ms" | "p99Ms" | "maxMs") =>
    ({
      name: title(name),
      width: 10,
      kind: "number",
      format: f.ms,
      value: (r) => metric.of(r)[key],
    }) satisfies NumberField<R>;
  let max = 0;
  for (const row of rows) max = Math.max(max, metric.of(row).maxMs ?? 0);
  const maxName = title("max");
  return [
    {
      name: title("time spent"),
      width: 12,
      kind: "number",
      format: f.duration,
      value: (r) => days(metric.of(r).totalMs),
      total: "sum",
      look: "bar",
    },
    ms("avg", "avgMs"),
    ms("p50", "p50Ms"),
    ms("p90", "p90Ms"),
    { ...ms("p95", "p95Ms"), style: { bold: true, color: kit.accent }, look: "latency" },
    ms("p99", "p99Ms"),
    {
      ...ms("max", "maxMs"),
      total: { formula: (c) => `SUBTOTAL(104,${c(maxName)})`, value: () => max },
    },
  ];
}

const seen = (kit: Kit, name: string, value: (row: NginxErrorGroup) => number) =>
  ({
    name,
    width: 17,
    kind: "number",
    format: kit.f.dateTime,
    value: (r) => excelTime(value(r)),
    style: { align: "left" },
  }) satisfies Field<NginxErrorGroup>;

let exporting = false;

export async function exportNginxReport(): Promise<void> {
  const state = nginxStore.getState();
  if (state.isParsing || exporting) return;
  if (!state.result || state.result.summary.count === 0) {
    state.showToast("Nothing to export yet");
    return;
  }
  exporting = true;
  const from = sourceInfo(state);
  const { filters } = state;
  try {
    await saveWorkbook(
      "nginx",
      {
        title: `Nginx report · ${from.title}`,
        subject: from.title,
        fileName: `nginx-report-${fileStamp()}.xlsx`,
      },
      async (kit) => {
        // The worker starts while the core lists every endpoint, not only the table's.
        const result = await queryNginx({ ...filters, topN: 0, sourceSort: "count" });
        if (!result) throw new Error("The log changed during the export");
        await kit.book.ready;
        await buildReport(kit, result, filters, from);
      },
    );
    state.showToast("Excel report downloaded");
  } catch (error) {
    console.error(error);
    state.showToast("Excel export failed");
  } finally {
    exporting = false;
  }
}

/** Requests every few minutes, per hour or per day. */
function timeSheet(
  kit: Kit,
  metrics: Metric[],
  total: number,
  spec: { name: string; title: string; table: string; meta: string[]; rows: NginxTimeBucket[] },
): Promise<TableInfo> {
  const { f } = kit;
  const daily = spec.name === "Days";
  return tableSheet(kit, {
    ...spec,
    freeze: 1,
    fields: [
      {
        name: daily ? "Date" : "Time",
        width: daily ? 14 : 19,
        kind: "number",
        format: daily ? f.date : f.dateTime,
        value: (b) => excelTime(b.t),
        style: { align: "left" },
        total: "label",
      },
      ...countFields<NginxTimeBucket>(kit, total),
      countField<NginxTimeBucket>("Below 400", 11, (b) => b.count - b.errorCount),
      ...metrics.flatMap((metric) => timeFields(kit, metric, spec.rows)),
    ],
  });
}

async function buildReport(
  kit: Kit,
  result: NginxResult,
  filters: NginxFilters,
  from: ReturnType<typeof sourceInfo>,
): Promise<void> {
  const { f } = kit;
  const { summary, diagnostics } = result;
  const total = summary.count;

  // The dashboard's metric first; logs often have one of the two or none.
  const both = summary.requestTime.count > 0 && summary.upstreamTime.count > 0;
  const metrics: Metric[] = [
    { name: "Request time", prefix: both ? "Request" : "", of: (row: Timed) => row.requestTime },
    { name: "Upstream time", prefix: both ? "Upstream" : "", of: (row: Timed) => row.upstreamTime },
  ].filter((metric) => metric.of(summary).count > 0);
  if (filters.metric === "upstream") metrics.reverse();
  const main = metrics[0];

  // ── Data sheets ──
  const { endpoints } = result;
  const requests = `${formatNum(total)} requests`;
  const endpointInfo = await tableSheet(kit, {
    name: "Endpoints",
    title: "Endpoints",
    meta: [
      plural(endpoints.length, "endpoint"),
      requests,
      `sorted by ${SORT_LABEL[filters.sortKey]}`,
    ],
    table: "Endpoints",
    freeze: 2,
    rows: endpoints,
    fields: [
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
      ...countFields<NginxEndpoint>(kit, total),
      ...metrics.flatMap((metric) => timeFields(kit, metric, endpoints)),
    ],
  });

  const { errors } = result;
  const errorGroups = result.errorGroupCounts[0] + result.errorGroupCounts[1];
  const errorInfo =
    errors.length > 0
      ? await tableSheet(kit, {
          name: "Errors",
          title: "Errors",
          meta: [
            errors.length < errorGroups
              ? `${formatNum(errors.length)} of ${formatNum(errorGroups)} error groups`
              : plural(errorGroups, "error group"),
            `${formatNum(summary.errorCount)} responses ≥ 400`,
          ],
          table: "Errors",
          rows: errors,
          fields: [
            {
              name: "Status",
              width: 9,
              kind: "choice",
              value: (r) => String(r.status),
              tone: (status) => statusTone(Number(status)),
              mono: true,
              total: "label",
            },
            { name: "Meaning", width: 24, kind: "text", value: (r) => statusText(r.status) },
            {
              name: "Method",
              width: 10,
              kind: "choice",
              value: (r) => r.method,
              tone: methodTone,
              mono: true,
            },
            { name: "Endpoint", width: 60, kind: "text", mono: true, value: (r) => r.path },
            { ...countField<NginxErrorGroup>("Responses", 12, (r) => r.count), look: "bar" },
            {
              name: "Share of endpoint",
              width: 11,
              kind: "number",
              format: f.percent,
              value: (r) => ratio(r.count, r.endpointCount),
            },
            {
              name: "Clients",
              width: 10,
              kind: "number",
              format: f.count,
              value: (r) => r.clients,
            },
            seen(kit, "First seen", (r) => r.first),
            seen(kit, "Last seen", (r) => r.last),
          ],
        })
      : null;

  const statuses = result.statusCounts;
  const statusInfo = await tableSheet(kit, {
    name: "Status codes",
    title: "Status codes",
    meta: [plural(statuses.length, "status code"), requests],
    table: "StatusCodes",
    rows: statuses,
    fields: [
      {
        name: "Status",
        width: 9,
        kind: "choice",
        value: (r) => String(r.status),
        tone: (status) => statusTone(Number(status)),
        mono: true,
        total: "label",
      },
      { name: "Meaning", width: 30, kind: "text", value: (r) => statusText(r.status) },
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
        value: (r) => ratio(r.count, total),
        total: "sum",
      },
    ],
  });

  // The core lists the 100 busiest of each source.
  const coverage = (rows: readonly NginxCounts[], distinct: number, one: string, many: string) => {
    const covered = rows.reduce((sum, row) => sum + row.count, 0);
    return rows.length < distinct
      ? [
          `busiest ${formatNum(rows.length)} of ${formatNum(distinct)} ${many}`,
          `${formatPercent(ratio(covered, total))} of requests`,
        ]
      : [plural(distinct, one, many)];
  };

  // Only what the Clients tab has already looked up; an export never asks for more.
  const { infos } = ipInfoStore.getState();
  const place = (row: NginxBreakdown) => {
    const info = infos[row.value];
    if (info?.kind === "private") return "Private network";
    return info?.kind === "public" && info.country ? countryName(info.country) : "";
  };
  const network = (row: NginxBreakdown) => {
    const info = infos[row.value];
    return info?.kind === "public" ? info : null;
  };
  const located = result.clients.some((row) => infos[row.value]);
  await tableSheet(kit, {
    name: "Clients",
    title: "Clients",
    meta: coverage(result.clients, result.clientCount, "address", "addresses"),
    table: "Clients",
    freeze: 1,
    rows: result.clients,
    fields: [
      {
        name: "Address",
        width: 30,
        kind: "text",
        mono: true,
        value: (r) => valueLabel("client", r.value),
        total: "label",
      },
      ...(located
        ? ([
            { name: "Country", width: 20, kind: "text", value: place },
            { name: "Network", width: 32, kind: "text", value: (r) => network(r)?.org ?? "" },
            {
              name: "ASN",
              width: 10,
              kind: "number",
              format: "0",
              value: (r) => network(r)?.asn ?? null,
            },
          ] satisfies Field<NginxBreakdown>[])
        : []),
      ...countFields<NginxBreakdown>(kit, total),
    ],
  });

  await tableSheet(kit, {
    name: "Sites",
    title: "Referring sites",
    meta: coverage(result.sites, result.siteCount, "site", "sites"),
    table: "Sites",
    freeze: 1,
    rows: result.sites,
    fields: [
      {
        name: "Site",
        width: 40,
        kind: "text",
        value: (r) => valueLabel("site", r.value),
        total: "label",
      },
      { name: "Pages", width: 9, kind: "number", format: f.count, value: (r) => r.pages },
      ...countFields<NginxSite>(kit, total),
    ],
  });

  await tableSheet(kit, {
    name: "Referrers",
    title: "Referrers",
    meta: coverage(result.referrers, result.referrerCount, "referrer", "referrers"),
    table: "Referrers",
    freeze: 1,
    rows: result.referrers,
    fields: [
      {
        name: "Referrer",
        width: 80,
        kind: "text",
        mono: true,
        value: (r) => (r.value === "-" ? "No referrer" : r.value),
        total: "label",
      },
      ...countFields<NginxBreakdown>(kit, total),
    ],
  });

  type AgentRow = NginxBreakdown & { agent: ParsedAgent };
  const agents = result.userAgents.map((row): AgentRow => ({
    ...row,
    agent: parseUserAgent(row.value),
  }));
  const kindTone = (label: string): TagTone =>
    KIND_TONES[
      (Object.keys(KIND_TONES) as AgentKind[]).find((kind) => agentKindLabel[kind] === label)!
    ];
  await tableSheet(kit, {
    name: "User agents",
    title: "User agents",
    meta: coverage(agents, result.userAgentCount, "user agent", "user agents"),
    table: "UserAgents",
    freeze: 1,
    rows: agents,
    fields: [
      { name: "Name", width: 24, kind: "text", value: (r) => r.agent.name, total: "label" },
      {
        name: "Type",
        width: 13,
        kind: "choice",
        value: (r) => agentKindLabel[r.agent.kind],
        tone: kindTone,
      },
      { name: "System", width: 16, kind: "text", value: (r) => r.agent.os ?? "" },
      ...countFields<AgentRow>(kit, total),
      { name: "User agent", width: 120, kind: "text", mono: true, value: (r) => r.value },
    ],
  });

  // ── Time ──
  const nothing = untimed();
  const quiet = (t: number): NginxTimeBucket => ({
    ...noCounts(),
    t,
    requestTime: nothing,
    upstreamTime: nothing,
  });
  const fineMs = result.fineMinutes * MINUTE_MS;
  const fine = fineMs > 0 && fineMs < HOUR_MS ? fillTime(result.fineStats, fineMs, quiet) : [];
  const hours = fillTime(result.hourlyStats, HOUR_MS, quiet);
  const dayRows = fillTime(result.dailyStats, DAY_MS, quiet);
  const span = hours.length > 0 ? [periodText(hours[0]!.t, hours[hours.length - 1]!.t)] : [];
  const dayInfo =
    dayRows.length >= 2
      ? await timeSheet(kit, metrics, total, {
          name: "Days",
          title: "Requests per day",
          table: "Days",
          meta: [plural(dayRows.length, "day"), ...span],
          rows: dayRows,
        })
      : null;
  const hourInfo =
    hours.length > 0
      ? await timeSheet(kit, metrics, total, {
          name: "Hours",
          title: "Requests per hour",
          table: "Hours",
          meta: [plural(hours.length, "hour"), ...span],
          rows: hours,
        })
      : null;
  const fineName = result.fineMinutes === 1 ? "Minutes" : `${result.fineMinutes} minutes`;
  const finePer = result.fineMinutes === 1 ? "per minute" : `per ${result.fineMinutes} min`;
  const fineInfo =
    fine.length > 1
      ? await timeSheet(kit, metrics, total, {
          name: fineName,
          title: `Requests ${finePer}`,
          table: "Minutes",
          meta: span,
          rows: fine,
        })
      : null;
  const heat =
    dayRows.length >= 2
      ? await heatmapSheet(kit, {
          name: "Day × hour",
          title: "Requests by day and hour",
          meta: [plural(dayRows.length, "day"), requests],
          days: hoursByDay(dayRows, result.hourlyStats),
        })
      : null;

  const distribution =
    metrics.length > 0
      ? await latencySheet(kit, {
          name: "Latency",
          title: "Response times",
          meta: [
            ...metrics.map(
              (metric) => `${metric.name}: ${formatNum(metric.of(summary).count)} requests`,
            ),
            "17 ranges",
          ],
          table: "Latency",
          unit: "Requests",
          series: metrics.map((metric) => ({
            name: metric.name,
            bins: metric.name === "Request time" ? summary.requestBins : summary.upstreamBins,
          })),
        })
      : null;

  const samples = diagnostics.unmatchedSample;
  if (samples.length > 0)
    await tableSheet(kit, {
      name: "Unread lines",
      title: "Unread lines",
      meta: [
        `${formatNum(samples.length)} of ${formatNum(diagnostics.unmatchedCount)} unread lines`,
      ],
      table: "UnreadLines",
      fields: [
        { name: "#", width: 6, kind: "number", format: f.count, value: (s) => s.index },
        { name: "Line", width: 160, kind: "text", mono: true, value: (s) => s.line },
      ],
      rows: samples.map((line, i) => ({ index: i + 1, line })),
    });

  // ── Charts ──
  const [line, points, step, aside] = fineInfo
    ? [fineInfo, fine, fineMs, finePer]
    : hourInfo && (!dayInfo || hourlyChart(hours))
      ? [hourInfo, hours, HOUR_MS, "per hour"]
      : [dayInfo, dayRows, DAY_MS, "per day"];
  const charts: Chart[] = [];
  if (line) {
    const axis = timeAxis(
      kit,
      points.map(({ t }) => t),
      step,
    );
    const categories = line.ref(line === dayInfo ? "Date" : "Time");
    charts.push(
      countChart("Requests", axis, categories, [
        {
          name: "Below 400",
          color: kit.accent,
          ...chartData(line, points, "Below 400", (b) => b.count - b.errorCount),
        },
        { name: "4xx", color: WARN, ...chartData(line, points, "4xx", clientErrors) },
        { name: "5xx", color: ERROR, ...chartData(line, points, "5xx", (b) => b.serverErrorCount) },
      ]),
    );
    if (main)
      charts.push(
        latencyChart(
          kit,
          main.name,
          axis,
          categories,
          (["p50", "p95", "p99"] as const).map((name) => ({
            name,
            ...chartData(line, points, columnTitle(main, name), (b) => main.of(b)[`${name}Ms`]),
          })),
        ),
      );
    let peak = 0;
    for (const { bodyBytes } of points) peak = Math.max(peak, bodyBytes);
    charts.push({
      kind: "column",
      title: "Data sent",
      categories: { ref: categories, values: axis.values, format: axis.format },
      series: [
        {
          name: "Data sent",
          color: MUTED,
          ...chartData(line, points, "Data sent", (b) => b.bodyBytes),
        },
      ],
      format: bytesAxis(peak),
      labelEvery: axis.labelEvery,
      gap: points.length > 60 ? 20 : 50,
    });
  }
  let topStatus = 0;
  for (const { count } of statuses) topStatus = Math.max(topStatus, count);
  charts.push({
    kind: "column",
    title: "Status codes",
    categories: {
      ref: statusInfo.ref("Status"),
      values: statuses.map(({ status }) => String(status)),
    },
    series: [
      {
        name: "Requests",
        ref: statusInfo.ref("Requests"),
        values: statuses.map(({ count }) => count),
        color: statusColor(statuses[0]?.status ?? 200),
        pointColors: statuses.map(({ status }) => statusColor(status)),
      },
    ],
    format: countAxis(topStatus),
    gap: 40,
  });
  if (distribution) charts.push(distribution);
  if (heat) {
    let peak = 0;
    for (const count of heat.profile) peak = Math.max(peak, count);
    charts.push({
      kind: "column",
      title: "Requests by hour of day",
      categories: { ref: heat.header, values: hourLabels() },
      series: [{ name: "Requests", ref: heat.totals, values: heat.profile, color: kit.accent }],
      format: countAxis(peak),
      gap: 30,
    });
  }

  // ── Ranked lists, each row opening its table row ──
  const endpointItems = (value: (row: NginxEndpoint) => number, shown = value): RankedItem[] => {
    const top = topBy(endpoints, LIST_ITEMS, value);
    return top.map((r) => {
      const i = endpoints.indexOf(r);
      return {
        label: methodRuns(r.method, r.path),
        value: shown(r),
        ...(i < MAX_TABLE_ROWS ? { link: sheetRef(endpointInfo.sheet, 2, FIRST_ROW + i) } : {}),
      };
    });
  };
  const sourceItems = <R extends NginxBreakdown>(
    rows: readonly R[],
    sheet: string,
    label: (row: R) => string,
    mono = false,
  ): RankedItem[] =>
    topBy(rows, LIST_ITEMS, (r) => r.count).map((r) => ({
      label: mono ? [{ text: label(r), font: MONO, size: 9, color: INK }] : label(r),
      value: r.count,
      link: sheetRef(sheet, 1, FIRST_ROW + rows.indexOf(r)),
    }));
  const lists: RankedList[] = [
    { title: "Busiest endpoints", format: f.count, items: endpointItems((r) => r.count) },
    main
      ? {
          title: both ? `Most ${main.name.toLowerCase()} in total` : "Most time spent",
          format: f.duration,
          items: endpointItems(
            (r) => main.of(r).totalMs,
            (r) => days(main.of(r).totalMs),
          ),
        }
      : { title: "Most data sent", format: f.bytes, items: endpointItems((r) => r.bodyBytes) },
    {
      title: "Most errors",
      format: f.count,
      items: errorInfo
        ? topBy(errors, LIST_ITEMS, (r) => r.count).map((r) => ({
            label: [
              {
                text: String(r.status),
                bold: true,
                font: MONO,
                size: 9,
                color: TAG[statusTone(r.status)][1],
              },
              { text: `  ${r.method} ${r.path}`, font: MONO, size: 9, color: INK },
            ],
            value: r.count,
            link: sheetRef(errorInfo.sheet, 4, FIRST_ROW + errors.indexOf(r)),
          }))
        : [],
    },
    {
      title: "Busiest clients",
      format: f.count,
      items: sourceItems(result.clients, "Clients", (r) => valueLabel("client", r.value), true),
    },
    {
      title: "Referring sites",
      format: f.count,
      items: sourceItems(result.sites, "Sites", (r) => valueLabel("site", r.value)),
    },
    {
      title: "User agents",
      format: f.count,
      items: sourceItems(agents, "User agents", (r) => agentLabel(r.agent)),
    },
  ];

  // ── Overview ──
  const warned = clientErrors(summary);
  const kpis: Kpi[] = [
    {
      label: "4xx rate",
      value: ratio(warned, total),
      format: f.percent,
      tone: ratio(warned, total) > 0.1 ? "warn" : undefined,
      detail: `${formatNum(warned)} responses`,
      trend: line?.ref("4xx"),
    },
    {
      label: "5xx responses",
      value: summary.serverErrorCount,
      format: f.count,
      tone: summary.serverErrorCount > 0 ? "bad" : undefined,
      detail:
        summary.serverErrorCount > 0
          ? `${formatPercent(ratio(summary.serverErrorCount, total))} · ${formatNum(result.errorGroupCounts[1])} distinct`
          : "0%",
      trend: line?.ref("5xx"),
    },
    ...metrics.map((metric): Kpi => {
      const time = metric.of(summary);
      return {
        label: `p95 ${metric.name.toLowerCase()}`,
        value: time.p95Ms ?? 0,
        format: f.ms,
        tone: metric === main ? "accent" : undefined,
        detail: `p50 ${msText(time.p50Ms)} · p99 ${msText(time.p99Ms)}`,
        trend: line?.ref(columnTitle(metric, "p95")),
      };
    }),
    {
      label: "Data sent",
      value: summary.bodyBytes,
      format: f.bytes,
      detail: `${sizeText(summary.bodyBytes / Math.max(1, total))} per request`,
      trend: line?.ref("Data sent"),
    },
    {
      label: "Clients",
      value: summary.uniqueClients,
      format: f.count,
      detail: result.clients[0]
        ? `busiest ${formatPercent(ratio(result.clients[0].count, total))} of requests`
        : "",
    },
  ];

  const unread = diagnostics.unmatchedCount;
  const unreadRate = ratio(unread + diagnostics.invalidTimingCount, diagnostics.totalLines);
  const problem = (count: number) => (count > 0 && unreadRate > 0.01 ? "warn" : undefined);
  const lineFacts: Fact[] = [
    { label: "Log lines", value: diagnostics.totalLines, format: f.count },
    { label: "Requests read", value: diagnostics.matchedLines, format: f.count },
    { label: "Unread lines", value: unread, format: f.count, tone: problem(unread) },
    {
      label: "Unreadable timings",
      value: diagnostics.invalidTimingCount,
      format: f.count,
      tone: problem(diagnostics.invalidTimingCount),
    },
    { label: "Error groups", value: errorGroups, format: f.count },
    { label: "Referring sites", value: result.siteCount, format: f.count },
  ];
  const latencyFacts = metrics.map((metric): Fact[] => {
    const time = metric.of(summary);
    return [
      { label: `${metric.name} logged`, value: ratio(time.count, total), format: f.percent },
      ...(
        [
          ["Avg", time.avgMs],
          ["Min", time.minMs],
          ["p90", time.p90Ms],
          ["Max", time.maxMs],
        ] as const
      ).map(([label, ms]): Fact => ({ label, value: ms ?? 0, format: f.ms })),
    ];
  });

  await overviewSheet(kit, {
    kicker: "Nginx report",
    title: from.title,
    meta: [...span, ...from.meta, generated()],
    filters: filterNotes(filters),
    lead: {
      label: "Requests",
      value: total,
      format: f.count,
      detail: plural(result.endpointCount, "endpoint"),
      aside,
      trend: line?.ref("Requests"),
    },
    kpis,
    charts,
    lists,
    facts: {
      title: "Details",
      columns:
        metrics.length > 0
          ? [lineFacts, ...latencyFacts]
          : [lineFacts.slice(0, 2), lineFacts.slice(2, 4), lineFacts.slice(4)],
    },
    contents: [
      { sheet: "Endpoints", detail: plural(endpoints.length, "row") },
      ...(errorInfo ? [{ sheet: "Errors", detail: plural(errors.length, "error group") }] : []),
      { sheet: "Status codes", detail: plural(statuses.length, "code") },
      { sheet: "Clients", detail: plural(result.clients.length, "address", "addresses") },
      { sheet: "Sites", detail: plural(result.sites.length, "site") },
      { sheet: "Referrers", detail: plural(result.referrers.length, "referrer") },
      { sheet: "User agents", detail: plural(agents.length, "user agent") },
      ...(dayInfo ? [{ sheet: "Days", detail: plural(dayRows.length, "day") }] : []),
      ...(hourInfo ? [{ sheet: "Hours", detail: plural(hours.length, "hour") }] : []),
      ...(fineInfo ? [{ sheet: fineName, detail: plural(fine.length, "row") }] : []),
      ...(heat ? [{ sheet: "Day × hour", detail: `${formatNum(dayRows.length)} × 24` }] : []),
      ...(metrics.length > 0 ? [{ sheet: "Latency", detail: "17 ranges" }] : []),
      ...(samples.length > 0
        ? [{ sheet: "Unread lines", detail: plural(samples.length, "sample") }]
        : []),
    ],
  });
}

const untimed = (): NginxLatency => ({
  count: 0,
  totalMs: 0,
  avgMs: null,
  minMs: null,
  maxMs: null,
  p50Ms: null,
  p90Ms: null,
  p95Ms: null,
  p99Ms: null,
});

/** Requests by hour for each day. */
function hoursByDay(dayRows: readonly NginxTimeBucket[], hourly: readonly NginxTimeBucket[]) {
  const byDay = new Map(dayRows.map(({ t }) => [t, Array<number>(24).fill(0)]));
  for (const { t, count } of hourly) {
    const hours = byDay.get(t - (t % DAY_MS));
    if (hours) hours[(t % DAY_MS) / HOUR_MS] = count;
  }
  return Array.from(byDay, ([t, hours]) => ({ t, hours }));
}
