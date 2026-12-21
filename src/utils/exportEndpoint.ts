import type {
  AggregatedEndpoint,
  DaySummary,
  EndpointDetail,
  EndpointStatus,
  EndpointTimeline,
  HourlyBucket,
} from "../parser";
import { share } from "../components/charts/kit";
import { fetchEndpointDetail, fetchEndpointTimeline } from "../hooks/useParserWorker";
import { analysisStore } from "../store/analysisStore";
import { generateAllChartImages } from "./chartRenderer";
import { formatHour } from "./dateTime";
import {
  addChartImages,
  addReportSheet,
  buildApiFilterMeta,
  buildSourceLabel,
  errorRange,
  kpiRows,
  MAX_TABLE_ROWS,
  methodFill,
  MS_FMT,
  reportTable,
  tableLines,
  titleRows,
  type ReportColumn,
} from "./exportSpreadsheet";
import { formatDate, formatDuration, formatMs, formatMsTick, formatNum } from "./format";
import { binLabel, binOf, LATENCY_BIN_COUNT } from "./latencyBins";
import { buildXlsx, downloadXlsx, type XlsxBook, type XlsxCell, type XlsxRow } from "./xlsx";

export { warmXlsx } from "./xlsx";

/** The drawer's totals over the endpoints the table lists, and the endpoint's ranks there. */
export type EndpointContext = {
  endpoints: number;
  requests: number;
  time: number;
  ownTime: number;
  rank: { count: number; time: number; p95: number; errors: number | null };
};

const PERCENT_FMT = "0.0%";
const DATE_TIME_FMT = "yyyy-mm-dd hh:mm";

/** Response-time bands on bin edges, as the drawer shows them. */
const BANDS = [
  { label: `Under ${formatMsTick(250)}`, from: 0, to: binOf(250) },
  { label: `${formatMsTick(250)} – ${formatMsTick(1000)}`, from: binOf(250), to: binOf(1000) },
  { label: `${formatMsTick(1000)} – ${formatMsTick(5000)}`, from: binOf(1000), to: binOf(5000) },
  { label: `${formatMsTick(5000)} and over`, from: binOf(5000), to: LATENCY_BIN_COUNT },
];

/** A dated request hour: one of a day's `hourlyStats`. */
type HourRow = { date: string; hour: HourlyBucket };

/**
 * Everything stored about one endpoint under the current filters, as an Excel workbook: the
 * drawer's numbers, status codes, days, hours, latency bins, every exact URL behind it, and
 * charts. `timeline` is the drawer's request for the endpoint's hours: the charts are drawn
 * from it while the parser totals statuses and URLs, and the sheets stream to the Excel worker.
 */
export async function exportEndpoint(
  row: AggregatedEndpoint,
  context: EndpointContext,
  timeline: Promise<EndpointTimeline | null>,
): Promise<void> {
  const state = analysisStore.getState();
  const { dateFilter, statusFamily, minMs, normalizeMode } = state.filters;
  const source = buildSourceLabel(state);
  try {
    // Methods and search only pick rows of the table; the rest change the endpoint's numbers.
    const filterMeta = buildApiFilterMeta(
      { dateFilter, statusFamily, minMs, normalizeMode, methods: [], query: "" },
      undefined,
      "desc",
      undefined,
      source,
    );
    const meta = `Endpoint: ${row.method} ${row.path}  |  ${filterMeta}`;
    const detail = fetchEndpointDetail(row.method, row.path);
    // Asked again when the drawer's request failed or a newer one replaced it.
    const hours = timeline
      .then((answer) => answer ?? fetchEndpointTimeline(row.method, row.path))
      .then((answer) => answer ?? Promise.reject(new Error("Endpoint timeline unavailable")));
    // Awaited inside the build; this keeps an early failure from going unhandled meanwhile.
    detail.catch(() => {});
    hours.catch(() => {});
    const blob = await buildXlsx(
      {
        creator: "PM2 Log Analyzer",
        title: `${row.method} ${row.path}`,
        subject: source ?? "",
      },
      async (book) => {
        // Drawn while the parser answers, and encoded by the worker meanwhile.
        const images = hours.then(({ hourlyStats, dailyStats }) =>
          addChartImages(book, generateAllChartImages([row], hourlyStats, dailyStats)),
        );
        images.catch(() => {});
        await book.ready;
        const { dailyStats, hourlyStats } = await hours;
        const data = await detail;
        const dated = datedHours(dailyStats);
        await buildOverviewSheet(book, row, context, data, dailyStats, dated, meta);
        await buildStatusSheet(book, row, data.statuses, meta);
        if (dailyStats.length > 0) {
          await buildDailySheet(book, dailyStats, meta);
          await buildHourlySheet(book, dated, meta);
        }
        await buildProfileSheet(book, row, hourlyStats, meta);
        const { path } = data.paths;
        if (path.length > 1 || (path.length === 1 && path[0] !== row.path))
          await buildUrlSheet(book, row, data, meta);
        await buildChartSheet(book, row, data, await images, meta);
      },
    );
    downloadXlsx(blob, fileName(row));
    state.showToast(`Excel downloaded — ${row.method} ${row.path}`);
  } catch {
    state.showToast("Excel export failed");
  }
}

function fileName(row: AggregatedEndpoint): string {
  const slug = row.path
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  const ts = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
  return `pm2-endpoint-${row.method}-${slug || "root"}-${ts}.xlsx`;
}

/** Every hour with requests, oldest first. */
function datedHours(days: DaySummary[]): HourRow[] {
  const rows: HourRow[] = [];
  for (const day of days)
    for (const hour of day.hourlyStats) if (hour.count > 0) rows.push({ date: day.date, hour });
  return rows;
}

function hourText({ date, hour }: HourRow): string {
  return `${formatDate(date)} ${formatHour(hour.hour * 3_600_000)}`;
}

/** Excel's serial time of `YYYYMMDD * 32 + hour`; null for 0 (no dated request). */
function excelTime(seen: number): number | null {
  if (seen === 0) return null;
  const day = Math.floor(seen / 32);
  const hour = seen % 32;
  const utc = Date.UTC(Math.floor(day / 10_000), (Math.floor(day / 100) % 100) - 1, day % 100);
  return utc / 86_400_000 + 25_569 + (hour < 24 ? hour / 24 : 0);
}

function statusClass(status: number): string {
  return `${Math.floor(status / 100)}xx`;
}

const STATUS_FILL: Record<string, { fill: string; color: string }> = {
  "2xx": { fill: "D1FAE5", color: "065F46" },
  "3xx": { fill: "E0E7FF", color: "3730A3" },
  "4xx": { fill: "FEF3C7", color: "92400E" },
  "5xx": { fill: "FEE2E2", color: "991B1B" },
};

async function buildOverviewSheet(
  book: XlsxBook,
  row: AggregatedEndpoint,
  context: EndpointContext,
  { statuses, paths }: EndpointDetail,
  days: DaySummary[],
  hours: HourRow[],
  meta: string,
) {
  const label = book.style({ bold: true, color: "334155" });
  const heading = book.style({ size: 12, bold: true, color: "0F172A" });
  const note = book.style({ color: "64748B" });
  const text = book.style({ align: "left" });
  const count = book.style({ numFmt: "#,##0", align: "left" });
  const ms = book.style({ numFmt: MS_FMT, align: "left" });
  const method = book.style({ ...methodFill(row.method), bold: true, align: "center" });
  const line = (name: string, value: XlsxCell["value"], style: number, detail = ""): XlsxRow => ({
    cells: [
      { value: name, style: label },
      { value, style },
      detail ? { value: detail, style: note } : null,
    ],
  });
  const section = (title: string): XlsxRow[] => [
    { height: 8, cells: [] },
    { height: 20, cells: [{ value: title, style: heading }] },
  ];
  const { rank } = context;
  const rankOf = (place: number, by: string) =>
    `#${formatNum(place)} of ${formatNum(context.endpoints)} endpoints by ${by}`;
  const ofRequests = (n: number) => `${share(n, row.count)} of requests`;
  let clientErrors = 0;
  let serverErrors = 0;
  for (const { status, count: n } of statuses) {
    if (status >= 500) serverErrors += n;
    else if (status >= 400) clientErrors += n;
  }

  const rows: XlsxRow[] = [
    line("Method", row.method, method),
    line("Endpoint", row.path, text),
    ...section("Traffic"),
    line(
      "Requests",
      row.count,
      count,
      `${share(row.count, context.requests)} of ${formatNum(context.requests)} requests · ${rankOf(rank.count, "requests")}`,
    ),
    line(
      "Errors",
      row.errorCount,
      count,
      rank.errors === null
        ? ofRequests(row.errorCount)
        : `${ofRequests(row.errorCount)} · ${rankOf(rank.errors, "errors")}`,
    ),
    line("Client errors (4xx)", clientErrors, count, ofRequests(clientErrors)),
    line("Server errors (5xx)", serverErrors, count, ofRequests(serverErrors)),
    line(
      "Time spent",
      formatDuration(context.ownTime),
      text,
      `${share(context.ownTime, context.time)} of all time · ${rankOf(rank.time, "time spent")}`,
    ),
    line("Status codes", statuses.length, count),
    line("Distinct URLs", paths.path.length, count),
    ...section("Response time"),
    line("Average", row.avgMs, ms),
    line("Minimum", row.minMs, ms),
    line("p50", row.p50Ms, ms),
    line("p90", row.p90Ms, ms),
    line("p95", row.p95Ms, ms, rankOf(rank.p95, "p95")),
    line("p99", row.p99Ms, ms),
    line("Maximum", row.maxMs, ms),
  ];

  if (days.length > 0) {
    let busiestDay = days[0]!;
    for (const day of days) if (day.count > busiestDay.count) busiestDay = day;
    let busiestHour = hours[0];
    for (const hour of hours) if (hour.hour.count > busiestHour!.hour.count) busiestHour = hour;
    const first = hours[0];
    const last = hours.at(-1);
    rows.push(
      ...section("Activity"),
      line("First seen", first ? hourText(first) : formatDate(days[0]!.date), text),
      line("Last seen", last ? hourText(last) : formatDate(days.at(-1)!.date), text),
      line("Days with requests", days.length, count),
      line(
        "Busiest day",
        formatDate(busiestDay.date),
        text,
        `${formatNum(busiestDay.count)} requests`,
      ),
    );
    if (busiestHour)
      rows.push(
        line(
          "Busiest hour",
          hourText(busiestHour),
          text,
          `${formatNum(busiestHour.hour.count)} requests`,
        ),
      );
  }

  rows.push(...section("Requests by speed"));
  for (const band of BANDS) {
    let n = 0;
    for (let i = band.from; i < band.to; i++) n += row.latencyBins[i] ?? 0;
    rows.push(line(band.label, n, count, ofRequests(n)));
  }

  await book.sheet({
    name: "Endpoint",
    widths: [22, 24, 64],
    head: [...titleRows(book, "PM2 Log Analyzer — Endpoint", meta), ...rows],
    merges: ["A1:C1", "A2:C2"],
  });
}

async function buildStatusSheet(
  book: XlsxBook,
  row: AggregatedEndpoint,
  statuses: EndpointStatus[],
  meta: string,
) {
  const ms = book.style({ numFmt: MS_FMT });
  const percent = book.style({ numFmt: PERCENT_FMT });
  await addReportSheet(book, {
    name: "Status Codes",
    tableName: "StatusCodes",
    title: "PM2 Log Analyzer — Status Codes",
    meta,
    lastColumn: "J",
    rows: statuses,
    columns: [
      { name: "Status", width: 10, total: "label", kind: "number", value: (s) => s.status },
      {
        name: "Class",
        width: 10,
        kind: "choice",
        value: (s) => statusClass(s.status),
        style: (value) =>
          book.style({
            ...(STATUS_FILL[value] ?? STATUS_FILL["2xx"]!),
            bold: true,
            align: "center",
          }),
      },
      { name: "Requests", width: 12, total: "sum", kind: "number", value: (s) => s.count },
      {
        name: "Share",
        width: 10,
        kind: "number",
        style: percent,
        value: (s) => s.count / Math.max(1, row.count),
      },
      { name: "Avg", width: 12, kind: "number", style: ms, value: (s) => s.avgMs },
      { name: "p50", width: 12, kind: "number", style: ms, value: (s) => s.p50Ms },
      { name: "p95", width: 12, kind: "number", style: ms, value: (s) => s.p95Ms },
      { name: "p99", width: 12, kind: "number", style: ms, value: (s) => s.p99Ms },
      { name: "Max", width: 12, kind: "number", style: ms, value: (s) => s.maxMs },
      { name: "Min", width: 12, kind: "number", style: ms, value: (s) => s.minMs },
    ],
  });
}

async function buildDailySheet(book: XlsxBook, days: DaySummary[], meta: string) {
  const ms = book.style({ numFmt: MS_FMT });
  const percent = book.style({ numFmt: "0.00%" });
  await addReportSheet(book, {
    name: "Daily Summary",
    tableName: "DailySummary",
    title: "PM2 Log Analyzer — Daily Summary",
    meta,
    lastColumn: "I",
    errorColumn: "C",
    rows: days,
    columns: [
      {
        name: "Date",
        width: 16,
        total: "label",
        kind: "text",
        value: (d) => formatDate(d.date),
      },
      { name: "Requests", width: 12, total: "sum", kind: "number", value: (d) => d.count },
      { name: "Errors", width: 10, total: "sum", kind: "number", value: (d) => d.errorCount },
      {
        name: "Error Rate",
        width: 12,
        kind: "number",
        style: percent,
        value: (d) => d.errorCount / Math.max(1, d.count),
      },
      { name: "Slow (≥3s)", width: 12, total: "sum", kind: "number", value: (d) => d.slowCount },
      { name: "Avg", width: 12, kind: "number", style: ms, value: (d) => d.avgMs },
      { name: "P95", width: 12, kind: "number", style: ms, value: (d) => d.p95Ms },
      { name: "P99", width: 12, kind: "number", style: ms, value: (d) => d.p99Ms },
      { name: "Max", width: 12, kind: "number", style: ms, value: (d) => d.maxMs },
    ],
  });
}

async function buildHourlySheet(book: XlsxBook, hours: HourRow[], meta: string) {
  const ms = book.style({ numFmt: MS_FMT });
  await addReportSheet(book, {
    name: "Hourly",
    tableName: "Hourly",
    title: "PM2 Log Analyzer — Hourly",
    meta,
    lastColumn: "H",
    errorColumn: "D",
    rows: hours,
    columns: [
      {
        name: "Date",
        width: 16,
        total: "label",
        kind: "text",
        value: (h) => formatDate(h.date),
      },
      {
        name: "Hour",
        width: 10,
        kind: "text",
        value: (h) => formatHour(h.hour.hour * 3_600_000),
      },
      { name: "Requests", width: 12, total: "sum", kind: "number", value: (h) => h.hour.count },
      {
        name: "Errors",
        width: 10,
        total: "sum",
        kind: "number",
        value: (h) => h.hour.errorCount,
      },
      { name: "Avg", width: 12, kind: "number", style: ms, value: (h) => h.hour.avgMs },
      { name: "P95", width: 12, kind: "number", style: ms, value: (h) => h.hour.p95Ms },
      { name: "P99", width: 12, kind: "number", style: ms, value: (h) => h.hour.p99Ms },
      { name: "Max", width: 12, kind: "number", style: ms, value: (h) => h.hour.maxMs },
    ],
  });
}

/** The hour-of-day profile beside the request count of every latency bin. */
async function buildProfileSheet(
  book: XlsxBook,
  row: AggregatedEndpoint,
  profile: HourlyBucket[],
  meta: string,
) {
  const ms = book.style({ numFmt: MS_FMT });
  const percent = book.style({ numFmt: PERCENT_FMT });
  const hourColumns: ReportColumn<HourlyBucket>[] = [
    {
      name: "Hour",
      width: 12,
      total: "label",
      kind: "text",
      value: (h) => formatHour(h.hour * 3_600_000),
    },
    { name: "Requests", width: 12, total: "sum", kind: "number", value: (h) => h.count },
    { name: "Errors", width: 10, total: "sum", kind: "number", value: (h) => h.errorCount },
    { name: "Avg", width: 12, kind: "number", style: ms, value: (h) => h.avgMs },
    { name: "P95", width: 12, kind: "number", style: ms, value: (h) => h.p95Ms },
    { name: "P99", width: 12, kind: "number", style: ms, value: (h) => h.p99Ms },
    { name: "Max", width: 12, kind: "number", style: ms, value: (h) => h.maxMs },
  ];
  const bins = Array.from({ length: LATENCY_BIN_COUNT }, (_, bin) => bin);
  const binColumns: ReportColumn<number>[] = [
    { name: "Latency Range", width: 16, total: "label", kind: "text", value: binLabel },
    {
      name: "Request Count",
      width: 14,
      total: "sum",
      kind: "number",
      value: (bin) => row.latencyBins[bin] ?? 0,
    },
    {
      name: "Share",
      width: 10,
      kind: "number",
      style: percent,
      value: (bin) => (row.latencyBins[bin] ?? 0) / Math.max(1, row.count),
    },
  ];

  // Logs without dates have no hours; their sheet holds the latency bins alone.
  const timed = profile.some((h) => h.count > 0);
  const hourLines = timed ? tableLines("HourOfDay", hourColumns, profile) : [];
  const binLines = tableLines("LatencyBins", binColumns, bins);
  const blank = hourColumns.map(() => null);
  const lines = Array.from(
    { length: Math.max(hourLines.length, binLines.length) },
    (_, i): XlsxRow => ({
      cells: timed
        ? [...(hourLines[i] ?? blank), null, ...(binLines[i] ?? [])]
        : (binLines[i] ?? []),
    }),
  );
  const widths = [
    ...(timed ? [...hourColumns.map(({ width }) => width), 6] : []),
    ...binColumns.map(({ width }) => width),
  ];
  const binTable = reportTable(
    "LatencyBins",
    binColumns,
    bins.length,
    timed ? hourColumns.length + 2 : 1,
  );
  const lastColumn = String.fromCharCode(64 + widths.length);
  await book.sheet({
    name: "Hour of Day & Latency",
    widths,
    freeze: { rows: 4, columns: 0 },
    head: [
      ...titleRows(book, "PM2 Log Analyzer — Hour of Day & Latency Distribution", meta),
      ...lines,
    ],
    merges: [`A1:${lastColumn}1`, `A2:${lastColumn}2`],
    tables: timed ? [reportTable("HourOfDay", hourColumns, profile.length), binTable] : [binTable],
    alerts: timed ? errorRange("C", profile.length) : [],
  });
}

/** Every exact URL behind the endpoint, busiest first. */
async function buildUrlSheet(
  book: XlsxBook,
  row: AggregatedEndpoint,
  { paths }: EndpointDetail,
  meta: string,
) {
  const ms = book.style({ numFmt: MS_FMT });
  const percent = book.style({ numFmt: PERCENT_FMT });
  const time = book.style({ numFmt: DATE_TIME_FMT });
  const total = paths.path.length;
  const shown = Math.min(total, MAX_TABLE_ROWS);
  await addReportSheet(book, {
    name: "URLs",
    tableName: "Urls",
    title: "PM2 Log Analyzer — URLs",
    meta:
      total > shown
        ? `${meta}  |  First ${formatNum(shown)} of ${formatNum(total)} URLs (Excel's row limit)`
        : `${meta}  |  URLs: ${formatNum(total)}`,
    lastColumn: "J",
    errorColumn: "E",
    rows: Array.from({ length: shown }, (_, i) => i),
    columns: [
      { name: "URL", width: 64, total: "label", kind: "text", value: (i) => paths.path[i]! },
      { name: "Requests", width: 12, total: "sum", kind: "number", value: (i) => paths.count[i] },
      {
        name: "Share",
        width: 10,
        kind: "number",
        style: percent,
        value: (i) => paths.count[i]! / Math.max(1, row.count),
      },
      { name: "4xx", width: 8, total: "sum", kind: "number", value: (i) => paths.clientErrors[i] },
      { name: "5xx", width: 8, total: "sum", kind: "number", value: (i) => paths.serverErrors[i] },
      { name: "Avg", width: 12, kind: "number", style: ms, value: (i) => paths.avgMs[i] },
      { name: "Max", width: 12, kind: "number", style: ms, value: (i) => paths.maxMs[i] },
      { name: "Min", width: 12, kind: "number", style: ms, value: (i) => paths.minMs[i] },
      {
        name: "First Seen",
        width: 17,
        kind: "number",
        style: time,
        value: (i) => excelTime(paths.firstSeen[i]!),
      },
      {
        name: "Last Seen",
        width: 17,
        kind: "number",
        style: time,
        value: (i) => excelTime(paths.lastSeen[i]!),
      },
    ],
  });
}

/** Headline numbers and the endpoint's charts, laid out like the full report's. */
async function buildChartSheet(
  book: XlsxBook,
  row: AggregatedEndpoint,
  { paths }: EndpointDetail,
  images: Awaited<ReturnType<typeof addChartImages>>,
  meta: string,
) {
  const kpis: [string, string | number][] = [
    ["Requests", row.count],
    ["Errors", row.errorCount],
    ["Error Rate", `${((row.errorCount / Math.max(1, row.count)) * 100).toFixed(2)}%`],
    ["Avg Latency", formatMs(row.avgMs)],
    ["P95 Latency", formatMs(row.p95Ms)],
    ["P99 Latency", formatMs(row.p99Ms)],
    ["Distinct URLs", paths.path.length],
  ];
  await book.sheet({
    name: "Visual Analytics",
    widths: [13, 13, 13, 13, 13, 13, 13, 4, 13, 13, 13, 13, 13, 13, 13],
    head: [...titleRows(book, "PM2 Log Analyzer — Endpoint Charts", meta), ...kpiRows(book, kpis)],
    merges: ["A1:O1", "A2:O2"],
    images,
  });
}
