/** One endpoint's report, from its drawer: overview, status codes, URLs, days, hours and latency. */
import type {
  AggregatedEndpoint,
  EndpointDetail,
  EndpointStatus,
  EndpointTimeline,
} from "../parser";
import { fetchEndpointDetail, fetchEndpointTimeline } from "../hooks/useParserWorker";
import { analysisStore } from "../store/analysisStore";
import { formatHour, formatWeekdayDay } from "../utils/dateTime";
import { formatMs, formatMsTick, formatNum, plural } from "../utils/format";
import { binOf, LATENCY_BIN_COUNT } from "../utils/latencyBins";
import type { Chart } from "./chart";
import {
  countAxis,
  days,
  errorTone,
  excelTime,
  fileStamp,
  FIRST_ROW,
  formatPercent,
  generated,
  HOUR_MS,
  INK,
  latencySheet,
  MAX_TABLE_ROWS,
  methodTone,
  overviewSheet,
  ratio,
  saveWorkbook,
  slug,
  sourceInfo,
  statusColor,
  statusTone,
  MONO,
  MUTED,
  TAG,
  tableSheet,
  topBy,
  type Fact,
  type Field,
  type Kit,
  type RankedItem,
} from "./report";
import { daysInView, pm2FilterNotes, timeSheets, type Point } from "./pm2";
import { sheetRef } from "./xlsx";

export { warmXlsx } from "./report";

/** The drawer's totals over the endpoints the table lists, and the endpoint's ranks there. */
export type EndpointContext = {
  endpoints: number;
  requests: number;
  time: number;
  ownTime: number;
  rank: { count: number; time: number; p95: number; errors: number | null };
};

const LIST_ITEMS = 8;

/** Response-time bands on bin edges, as the drawer shows them. */
const BANDS = [
  { label: `Under ${formatMsTick(250)}`, from: 0, to: binOf(250) },
  { label: `${formatMsTick(250)} – ${formatMsTick(1000)}`, from: binOf(250), to: binOf(1000) },
  { label: `${formatMsTick(1000)} – ${formatMsTick(5000)}`, from: binOf(1000), to: binOf(5000) },
  { label: `${formatMsTick(5000)} and over`, from: binOf(5000), to: LATENCY_BIN_COUNT },
];

/** Excel's time of `YYYYMMDD * 32 + hour`; null for 0 (no dated request). */
function seenTime(seen: number): number | null {
  if (seen === 0) return null;
  const day = Math.floor(seen / 32);
  const hour = seen % 32;
  const t = Date.UTC(Math.floor(day / 10_000), (Math.floor(day / 100) % 100) - 1, day % 100);
  return excelTime(t + (hour < 24 ? hour * HOUR_MS : 0));
}

function binsBetween(bins: ArrayLike<number>, from: number, to: number): number {
  let n = 0;
  for (let i = from; i < to; i++) n += bins[i] ?? 0;
  return n;
}

/**
 * Everything stored about one endpoint under the current filters, as an Excel workbook.
 * `timeline` is the drawer's request for the endpoint's hours, reused when it answers.
 */
export async function exportEndpoint(
  row: AggregatedEndpoint,
  context: EndpointContext,
  timeline: Promise<EndpointTimeline | null>,
): Promise<void> {
  const state = analysisStore.getState();
  const detail = fetchEndpointDetail(row.method, row.path);
  // Asked again when the drawer's request failed or a newer one replaced it.
  const hours = timeline
    .then((answer) => answer ?? fetchEndpointTimeline(row.method, row.path))
    .then((answer) => answer ?? Promise.reject(new Error("Endpoint timeline unavailable")));
  // Awaited inside the build; this keeps an early failure from going unhandled meanwhile.
  detail.catch(() => {});
  hours.catch(() => {});
  try {
    await saveWorkbook(
      "pm2",
      {
        title: `${row.method} ${row.path}`,
        subject: sourceInfo(state).title,
        fileName: `pm2-endpoint-${row.method}-${slug(row.path)}-${fileStamp()}.xlsx`,
      },
      async (kit) => {
        await kit.book.ready;
        const { dailyStats, hourlyStats } = await hours;
        await buildReport(kit, row, context, await detail, dailyStats, hourlyStats);
      },
    );
    state.showToast(`Excel report downloaded · ${row.method} ${row.path}`);
  } catch (error) {
    console.error(error);
    state.showToast("Excel export failed");
  }
}

function statusFields(kit: Kit, row: AggregatedEndpoint): Field<EndpointStatus>[] {
  const { f } = kit;
  const ms = (name: string, value: (s: EndpointStatus) => number) =>
    ({ name, width: 10, kind: "number", format: f.ms, value }) satisfies Field<EndpointStatus>;
  return [
    {
      name: "Status",
      width: 9,
      kind: "choice",
      value: (s) => String(s.status),
      tone: (status) => statusTone(Number(status)),
      mono: true,
      total: "label",
    },
    {
      name: "Requests",
      width: 13,
      kind: "number",
      format: f.count,
      value: (s) => s.count,
      total: "sum",
      look: "bar",
    },
    {
      name: "Share",
      width: 9,
      kind: "number",
      format: f.percent,
      value: (s) => ratio(s.count, row.count),
      total: "sum",
    },
    ms("Avg", (s) => s.avgMs),
    ms("p50", (s) => s.p50Ms),
    { ...ms("p95", (s) => s.p95Ms), style: { bold: true, color: kit.accent }, look: "latency" },
    ms("p99", (s) => s.p99Ms),
    ms("Max", (s) => s.maxMs),
    ms("Min", (s) => s.minMs),
  ];
}

/** A column wide enough for the longest URL, within reason. */
function urlWidth(urls: readonly string[]): number {
  let longest = 0;
  for (const { length } of urls) longest = Math.max(longest, length);
  return Math.min(120, Math.max(40, Math.ceil(longest * 1.15) + 2));
}

/** Length of the path every URL starts with, up to its last "/", so lists show what differs. */
function sharedPrefix(urls: readonly string[]): number {
  const first = urls[0] ?? "";
  let length = first.length;
  for (const url of urls) {
    let i = 0;
    while (i < length && url[i] === first[i]) i++;
    length = i;
  }
  return Math.max(0, first.lastIndexOf("/", length - 1));
}

function urlFields(
  kit: Kit,
  row: AggregatedEndpoint,
  paths: EndpointDetail["paths"],
): Field<number>[] {
  const { f } = kit;
  const ms = (name: string, value: ArrayLike<number>) =>
    ({
      name,
      width: 10,
      kind: "number",
      format: f.ms,
      value: (i) => value[i],
    }) satisfies Field<number>;
  const seen = (name: string, value: ArrayLike<number>) =>
    ({
      name,
      width: 17,
      kind: "number",
      format: f.dateTime,
      value: (i) => seenTime(value[i]!),
      style: { align: "left" },
    }) satisfies Field<number>;
  return [
    {
      name: "URL",
      width: urlWidth(paths.path),
      kind: "text",
      mono: true,
      value: (i) => paths.path[i]!,
      total: "label",
    },
    {
      name: "Requests",
      width: 12,
      kind: "number",
      format: f.count,
      value: (i) => paths.count[i],
      total: "sum",
      look: "bar",
    },
    {
      name: "Share",
      width: 9,
      kind: "number",
      format: f.percent,
      value: (i) => ratio(paths.count[i]!, row.count),
      total: "sum",
    },
    {
      name: "4xx",
      width: 8,
      kind: "number",
      format: f.count,
      value: (i) => paths.clientErrors[i],
      total: "sum",
      look: "errors",
    },
    {
      name: "5xx",
      width: 8,
      kind: "number",
      format: f.count,
      value: (i) => paths.serverErrors[i],
      total: "sum",
      look: "errors",
    },
    ms("Avg", paths.avgMs),
    ms("Max", paths.maxMs),
    ms("Min", paths.minMs),
    seen("First seen", paths.firstSeen),
    seen("Last seen", paths.lastSeen),
  ];
}

async function buildReport(
  kit: Kit,
  row: AggregatedEndpoint,
  context: EndpointContext,
  { statuses, paths }: EndpointDetail,
  dailyStats: EndpointTimeline["dailyStats"],
  hourlyStats: EndpointTimeline["hourlyStats"],
): Promise<void> {
  const { f } = kit;
  const state = analysisStore.getState();
  const from = sourceInfo(state);

  // ── Data sheets ──
  const statusInfo = await tableSheet(kit, {
    name: "Status codes",
    title: "Status codes",
    meta: [plural(statuses.length, "status code"), `${formatNum(row.count)} requests`],
    table: "StatusCodes",
    fields: statusFields(kit, row),
    rows: statuses,
  });

  const urls = paths.path.length;
  const urlSheet = urls > 1 || (urls === 1 && paths.path[0] !== row.path);
  if (urlSheet)
    await tableSheet(kit, {
      name: "URLs",
      title: "URLs",
      meta: [plural(urls, "URL"), "busiest first"],
      table: "Urls",
      fields: urlFields(kit, row, paths),
      rows: Array.from({ length: urls }, (_, i) => i),
    });

  const times = await timeSheets(
    kit,
    daysInView(dailyStats, state.filters.dateFilter),
    hourlyStats,
    [],
  );

  const distribution = await latencySheet(kit, {
    name: "Latency",
    title: "Response times",
    meta: [`${formatNum(row.count)} requests`, "17 ranges"],
    table: "Latency",
    unit: "Requests",
    series: [{ name: "Requests", bins: row.latencyBins }],
  });

  // ── Charts ──
  const statusChart: Chart = {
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
    format: countAxis(statuses[0]?.count ?? 0),
    gap: 40,
  };
  const charts: Chart[] = [...times.charts];
  if (statuses.length > 0) charts.push(statusChart);
  if (distribution) charts.push(distribution);

  // ── Ranked URLs, each row opening its line of the URLs sheet ──
  const indices = urlSheet
    ? Array.from({ length: Math.min(urls, MAX_TABLE_ROWS) }, (_, i) => i)
    : [];
  const shared = sharedPrefix(paths.path);
  const url = (i: number, value: number): RankedItem => ({
    label: [
      ...(shared > 0 ? [{ text: "…", font: MONO, size: 9, color: MUTED }] : []),
      { text: paths.path[i]!.slice(shared), font: MONO, size: 9, color: INK },
    ],
    value,
    link: sheetRef("URLs", 1, FIRST_ROW + i),
  });
  const errorsOf = (i: number) => paths.clientErrors[i]! + paths.serverErrors[i]!;

  // ── Overview ──
  const { rank } = context;
  const of = (place: number | null, by: string) =>
    place === null ? "" : ` · #${formatNum(place)} of ${formatNum(context.endpoints)} by ${by}`;
  let clientErrors = 0;
  let serverErrors = 0;
  for (const { status, count } of statuses) {
    if (status >= 500) serverErrors += count;
    else if (status >= 400) clientErrors += count;
  }
  const rate = ratio(row.errorCount, row.count);
  const overOneSecond = binsBetween(row.latencyBins, binOf(1000), LATENCY_BIN_COUNT);

  const active = (list: Point[]) => list.filter(({ count }) => count > 0);
  const hours = active(times.hours);
  const busiest = (list: Point[]) =>
    list.reduce<Point | undefined>(
      (best, p) => (best && best.count >= p.count ? best : p),
      undefined,
    );
  const busiestDay = busiest(active(times.days));
  const busiestHour = busiest(hours);
  const activity: Fact[] = [];
  if (hours.length > 0)
    activity.push(
      { label: "First seen", value: excelTime(hours[0]!.t), format: f.dateTime },
      { label: "Last seen", value: excelTime(hours[hours.length - 1]!.t), format: f.dateTime },
      { label: "Days with requests", value: active(times.days).length, format: f.count },
    );
  if (busiestDay)
    activity.push({
      label: "Busiest day",
      value: `${formatWeekdayDay(busiestDay.t)} · ${formatNum(busiestDay.count)}`,
    });
  if (busiestHour)
    activity.push({
      label: "Busiest hour",
      value: `${formatWeekdayDay(busiestHour.t)}, ${formatHour(busiestHour.t)} · ${formatNum(busiestHour.count)}`,
    });

  await overviewSheet(kit, {
    kicker: "PM2 endpoint",
    title: [
      { text: row.method, bold: true, size: 20, color: TAG[methodTone(row.method)][1] },
      { text: `  ${row.path}`, bold: true, size: 20, color: INK },
    ],
    meta: [...(times.period ? [times.period] : []), from.title, ...from.meta, generated()],
    filters: pm2FilterNotes(state.filters),
    lead: {
      label: "Requests",
      value: row.count,
      format: f.count,
      detail: `#${formatNum(rank.count)} of ${formatNum(context.endpoints)} · ${formatPercent(ratio(row.count, context.requests))} of all`,
      aside: times.step,
      trend: times.trend("Requests"),
    },
    kpis: [
      {
        label: "Error rate",
        value: rate,
        format: f.percent,
        tone: errorTone(rate),
        detail: `4xx ${formatNum(clientErrors)} · 5xx ${formatNum(serverErrors)}${of(rank.errors, "errors")}`,
        trend: times.trend("Error rate"),
      },
      {
        label: "p95 latency",
        value: row.p95Ms,
        format: f.ms,
        tone: "accent",
        detail: `avg ${formatMs(row.avgMs)}${of(rank.p95, "p95")}`,
        trend: times.trend("p95"),
      },
      {
        label: "Time spent",
        value: days(context.ownTime),
        format: f.duration,
        detail: `${formatPercent(ratio(context.ownTime, context.time))} of all time${of(rank.time, "time")}`,
      },
      {
        label: `Over ${formatMsTick(1000)}`,
        value: overOneSecond,
        format: f.count,
        tone: overOneSecond > 0 ? "warn" : undefined,
        detail: `${formatPercent(ratio(overOneSecond, row.count))} of requests`,
      },
      {
        label: "Distinct URLs",
        value: urls,
        format: f.count,
        detail: plural(statuses.length, "status code"),
      },
    ],
    charts,
    lists: urlSheet
      ? [
          {
            title: "Busiest URLs",
            format: f.count,
            items: topBy(indices, LIST_ITEMS, (i) => paths.count[i]!).map((i) =>
              url(i, paths.count[i]!),
            ),
          },
          {
            title: "Slowest URLs by average",
            format: f.ms,
            items: topBy(indices, LIST_ITEMS, (i) => paths.avgMs[i]!).map((i) =>
              url(i, paths.avgMs[i]!),
            ),
          },
          {
            title: "Most errors",
            format: f.count,
            items: topBy(indices, LIST_ITEMS, errorsOf).map((i) => url(i, errorsOf(i))),
          },
        ]
      : [],
    facts: {
      title: "Details",
      columns: [
        activity,
        [
          { label: "Min", value: row.minMs, format: f.ms },
          { label: "p50", value: row.p50Ms, format: f.ms },
          { label: "p90", value: row.p90Ms, format: f.ms },
          { label: "p99", value: row.p99Ms, format: f.ms },
          { label: "Max", value: row.maxMs, format: f.ms },
        ],
        BANDS.map((band) => ({
          label: band.label,
          value: binsBetween(row.latencyBins, band.from, band.to),
          format: f.count,
        })),
      ],
    },
    contents: [
      { sheet: "Status codes", detail: plural(statuses.length, "code") },
      ...(urlSheet ? [{ sheet: "URLs", detail: plural(urls, "row") }] : []),
      ...times.contents,
      { sheet: "Latency", detail: "17 ranges" },
    ],
  });
}
