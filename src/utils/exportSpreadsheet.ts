import type {
  AggregatedEndpoint,
  CronAggregated,
  DaySummary,
  HourlyBucket,
  LogSummary,
} from "../parser";
import {
  analysisStore,
  type AnalysisFilters,
  type ApiSortKey,
  type CronSortKey,
  type SortDirection,
} from "../store/analysisStore";
import { generateAllChartImages } from "./chartRenderer";
import { formatBytes, formatDate, formatMs, formatNum } from "./format";
import type { XlsxBook, XlsxCell, XlsxColumn, XlsxImage, XlsxRow, XlsxTable } from "./xlsx";

export function sortApiEndpoints(
  rows: AggregatedEndpoint[],
  sortKey: ApiSortKey,
  sortDir: SortDirection = "desc",
): AggregatedEndpoint[] {
  if (sortKey !== "path") return sortByNumber(rows, (row) => row[sortKey] ?? 0, sortDir);
  return [...rows].sort((a, b) => {
    const cmp = a.path.localeCompare(b.path);
    return sortDir === "asc" ? cmp : -cmp;
  });
}

/**
 * Stable radix sort, 16 bits at a time: 130K endpoints by average take 7 ms, not 39. Orders
 * as a comparator would, except that -0 comes before 0.
 */
function sortByNumber<Row>(
  rows: Row[],
  value: (row: Row) => number,
  sortDir: SortDirection,
): Row[] {
  const { length } = rows;
  const keys = new Float64Array(length);
  for (let i = 0; i < length; i++) keys[i] = value(rows[i]!);
  // A double's bits sort like the number once the sign is flipped, or all bits if negative.
  const digits = new Uint16Array(keys.buffer);
  const reverse = sortDir === "asc" ? 0 : 0xffff;
  let order = new Uint32Array(length);
  let next = new Uint32Array(length);
  for (let i = 0; i < length; i++) {
    order[i] = i;
    const top = digits[i * 4 + 3]!;
    const flip = top & 0x8000 ? 0xffff : 0;
    for (let digit = 0; digit < 3; digit++) digits[i * 4 + digit]! ^= flip ^ reverse;
    digits[i * 4 + 3] = top ^ (flip || 0x8000) ^ reverse;
  }
  for (let digit = 0; digit < 4; digit++) {
    const starts = new Uint32Array(0x10001);
    for (let i = digit; i < digits.length; i += 4) starts[digits[i]! + 1]!++;
    // Often all the same, as in the low digits of whole numbers.
    if (length === 0 || starts[digits[digit]! + 1] === length) continue;
    for (let i = 1; i < starts.length; i++) starts[i]! += starts[i - 1]!;
    for (let i = 0; i < length; i++) {
      const row = order[i]!;
      next[starts[digits[row * 4 + digit]!]!++] = row;
    }
    [order, next] = [next, order];
  }
  return Array.from(order, (row) => rows[row]!);
}

/** Case-insensitive match on the key (`method + " " + path`, so a path match is a key match):
 * one regex test per row instead of lowercasing every endpoint on each keystroke. */
export function filterApiEndpoints(
  rows: AggregatedEndpoint[],
  methods: string[],
  query: string,
): AggregatedEndpoint[] {
  const methodSet = methods.length > 0 ? new Set(methods) : null;
  const q = query.trim();
  if (!methodSet && !q) return rows;
  const pattern = q ? new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i") : null;
  const result: AggregatedEndpoint[] = [];
  for (const r of rows) {
    if (methodSet && !methodSet.has(r.method)) continue;
    if (pattern && !pattern.test(r.key)) continue;
    result.push(r);
  }
  return result;
}

export function sortCronJobs(
  rows: CronAggregated[],
  sortKey: CronSortKey,
  sortDir: SortDirection = "desc",
): CronAggregated[] {
  return [...rows].sort((a, b) => {
    if (sortKey === "name")
      return sortDir === "asc" ? a.name.localeCompare(b.name) : b.name.localeCompare(a.name);
    const valA = a[sortKey] ?? (sortDir === "asc" ? Infinity : -Infinity);
    const valB = b[sortKey] ?? (sortDir === "asc" ? Infinity : -Infinity);
    const cmp = valA - valB;
    return sortDir === "asc" ? cmp : -cmp;
  });
}

const MS_FMT = '#,##0.0" ms"';
const TABLE_HEADER_ROW = 4;
/** Excel's row limit, less the rows above the data and the totals row. */
const MAX_TABLE_ROWS = 1_048_576 - TABLE_HEADER_ROW - 1;

const API_SORT_LABEL = {
  p95Ms: "p95",
  p99Ms: "p99",
  avgMs: "avg",
  maxMs: "max",
  count: "count",
  errorCount: "errors",
  path: "endpoint",
} satisfies Record<ApiSortKey, string>;

const CRON_SORT_LABEL = {
  p95Ms: "p95",
  p99Ms: "p99",
  avgMs: "avg",
  maxMs: "max",
  runs: "runs",
  fails: "fails",
  starts: "starts",
  lastDurationMs: "last duration",
  name: "job",
} satisfies Record<CronSortKey, string>;

const METHOD_FILL = {
  GET: { fill: "DBEAFE", color: "1E40AF" },
  POST: { fill: "D1FAE5", color: "065F46" },
} as const;
const METHOD_OTHER = { fill: "FEF3C7", color: "92400E" };

function methodFill(method: string) {
  if (method === "GET") return METHOD_FILL.GET;
  if (method === "POST") return METHOD_FILL.POST;
  return METHOD_OTHER;
}

/** The title, meta and spacer rows above every table. */
function titleRows(book: XlsxBook, title: string, meta: string): XlsxRow[] {
  const titleStyle = book.style({
    size: 16,
    bold: true,
    color: "0F172A",
    align: "left",
    middle: true,
  });
  const metaStyle = book.style({ color: "475569", align: "left", middle: true });
  return [
    { height: 28, cells: [{ value: title, style: titleStyle }] },
    { height: 18, cells: [{ value: meta, style: metaStyle }] },
    { height: 8, cells: [] },
  ];
}

type ReportColumn<Row> = XlsxColumn<Row> & {
  name: string;
  width: number;
  total?: "sum" | "label";
};

function headerCells<Row>(columns: ReportColumn<Row>[]): XlsxCell[] {
  return columns.map(({ name }) => ({ value: name }));
}

function totalCells<Row>(
  tableName: string,
  columns: ReportColumn<Row>[],
  sums: number[],
): (XlsxCell | null)[] {
  return columns.map((column, i) => {
    if (column.total === "label") return { value: "Total" };
    if (column.total !== "sum" || column.kind !== "number") return null;
    return {
      value: sums[i] ?? 0,
      formula: `SUBTOTAL(109,${tableName}[${column.name}])`,
    };
  });
}

function reportTable<Row>(
  name: string,
  columns: ReportColumn<Row>[],
  rowCount: number,
  column = 1,
): XlsxTable {
  return {
    name,
    row: TABLE_HEADER_ROW,
    column,
    rowCount,
    columns: columns.map(({ name: header, total }) =>
      total ? { name: header, total } : { name: header },
    ),
    totals: true,
  };
}

function errorRange(column: string, rowCount: number): string[] {
  if (rowCount === 0) return [];
  return [`${column}${TABLE_HEADER_ROW + 1}:${column}${TABLE_HEADER_ROW + rowCount}`];
}

/** A titled sheet holding one sortable, filterable table with a totals row. */
async function addReportSheet<Row>(
  book: XlsxBook,
  report: {
    name: string;
    tableName: string;
    title: string;
    meta: string;
    lastColumn: string;
    errorColumn: string;
    columns: ReportColumn<Row>[];
    rows: Row[];
  },
) {
  const { tableName, columns, rows, lastColumn } = report;
  await book.sheet({
    name: report.name,
    widths: columns.map(({ width }) => width),
    freeze: { rows: TABLE_HEADER_ROW, columns: 0 },
    head: [
      ...titleRows(book, report.title, report.meta),
      { cells: headerCells(columns) },
      // A table keeps one blank row when there is no data.
      ...(rows.length === 0 ? [{ cells: [] }] : []),
    ],
    body: { rows, columns },
    foot: (sums) => ({ cells: totalCells(tableName, columns, sums) }),
    merges: [`A1:${lastColumn}1`, `A2:${lastColumn}2`],
    tables: [reportTable(tableName, columns, rows.length)],
    alerts: errorRange(report.errorColumn, rows.length),
  });
}

// ── Filter meta ─────────────────────────────────────────────────────────────

function pushIf(parts: string[], condition: boolean, value: string): void {
  if (condition) parts.push(value);
}

function buildApiFilterMeta(
  filters?: Partial<AnalysisFilters>,
  sortKey?: ApiSortKey,
  sortDir: SortDirection = "desc",
  endpointCount?: number,
  sourceLabel?: string | null,
): string {
  const parts: string[] = [`Generated: ${new Date().toLocaleString()}`];
  pushIf(parts, !!sourceLabel, `Source: ${sourceLabel}`);
  pushIf(parts, endpointCount !== undefined, `Endpoints: ${endpointCount}`);
  pushIf(parts, !!sortKey, `Sorted by: ${API_SORT_LABEL[sortKey!]} (${sortDir})`);
  pushIf(
    parts,
    !!filters?.dateFilter && filters.dateFilter !== "all",
    `Day: ${formatDate(filters!.dateFilter!)}`,
  );
  pushIf(parts, !!filters?.methods?.length, `Methods: ${filters!.methods!.join(", ")}`);
  pushIf(parts, !!filters?.query?.trim(), `Search: "${filters!.query!.trim()}"`);
  pushIf(
    parts,
    !!filters?.statusFamily && filters.statusFamily !== "all",
    `Status: ${filters!.statusFamily}`,
  );
  pushIf(parts, !!filters?.minMs && filters.minMs > 0, `Min Latency: ≥${filters!.minMs}ms`);
  const isNonDefaultNormalize = !!filters?.normalizeMode && filters.normalizeMode !== "collapseIds";
  pushIf(
    parts,
    isNonDefaultNormalize,
    `Normalize: ${filters!.normalizeMode === "stripQuery" ? "Strip query" : "Exact path"}`,
  );
  return parts.join("  |  ");
}

function buildCronFilterMeta(
  filters?: Partial<AnalysisFilters>,
  sortKey?: CronSortKey,
  sortDir: SortDirection = "desc",
  jobCount?: number,
  sourceLabel?: string | null,
): string {
  const parts: string[] = [`Generated: ${new Date().toLocaleString()}`];
  pushIf(parts, !!sourceLabel, `Source: ${sourceLabel}`);
  pushIf(parts, jobCount !== undefined, `Jobs: ${jobCount}`);
  pushIf(parts, !!sortKey, `Sorted by: ${CRON_SORT_LABEL[sortKey!]} (${sortDir})`);
  pushIf(parts, !!filters?.cronQuery?.trim(), `Search: "${filters!.cronQuery!.trim()}"`);
  pushIf(
    parts,
    !!filters?.cronMinMs && filters.cronMinMs > 0,
    `Min Duration: ≥${filters!.cronMinMs}ms`,
  );
  pushIf(parts, !!filters?.cronShowFailedOnly, "Filter: Failures only");
  pushIf(
    parts,
    !!filters?.dateFilter && filters.dateFilter !== "all",
    `Day: ${formatDate(filters!.dateFilter!)}`,
  );
  return parts.join("  |  ");
}

// ── Sheets ──────────────────────────────────────────────────────────────────

async function buildApiSheet(
  book: XlsxBook,
  rows: AggregatedEndpoint[],
  sortKey: ApiSortKey,
  sortDir: SortDirection = "desc",
  filters?: Partial<AnalysisFilters>,
  sourceLabel?: string | null,
) {
  const sortedRows = sortApiEndpoints(rows, sortKey, sortDir);
  const ms = book.style({ numFmt: MS_FMT });
  const meta = buildApiFilterMeta(filters, sortKey, sortDir, rows.length, sourceLabel);
  await addReportSheet(book, {
    name: "API Endpoints",
    tableName: "ApiEndpoints",
    title: "PM2 Log Analyzer — API Endpoints",
    meta:
      rows.length > MAX_TABLE_ROWS
        ? `${meta}  |  First ${formatNum(MAX_TABLE_ROWS)} endpoints (Excel's row limit)`
        : meta,
    lastColumn: "I",
    errorColumn: "I",
    rows: sortedRows.slice(0, MAX_TABLE_ROWS),
    columns: [
      {
        name: "Method",
        width: 10,
        total: "label",
        kind: "choice",
        value: (r) => r.method,
        style: (method) =>
          book.style({ ...methodFill(method), bold: true, align: "center", middle: true }),
      },
      { name: "Endpoint", width: 48, kind: "text", value: (r) => r.path },
      { name: "Count", width: 10, total: "sum", kind: "number", value: (r) => r.count },
      { name: "Avg", width: 12, kind: "number", style: ms, value: (r) => r.avgMs },
      { name: "p95", width: 12, kind: "number", style: ms, value: (r) => r.p95Ms },
      { name: "p99", width: 12, kind: "number", style: ms, value: (r) => r.p99Ms },
      { name: "Max", width: 12, kind: "number", style: ms, value: (r) => r.maxMs },
      { name: "Min", width: 12, kind: "number", style: ms, value: (r) => r.minMs },
      { name: "Errors", width: 10, total: "sum", kind: "number", value: (r) => r.errorCount },
    ],
  });
}

async function buildDailySummarySheet(
  book: XlsxBook,
  dailyStats: DaySummary[],
  sourceLabel?: string | null,
) {
  const metaParts = [`Generated: ${new Date().toLocaleString()}`];
  if (sourceLabel) metaParts.push(`Source: ${sourceLabel}`);
  metaParts.push(`Days: ${dailyStats.length}`);

  const ms = book.style({ numFmt: MS_FMT });
  await addReportSheet(book, {
    name: "Daily Summary",
    tableName: "DailySummary",
    title: "PM2 Log Analyzer — Daily Summary",
    meta: metaParts.join("  |  "),
    lastColumn: "H",
    errorColumn: "G",
    rows: dailyStats,
    columns: [
      {
        name: "Date",
        width: 16,
        total: "label",
        kind: "text",
        value: (d) => formatDate(d.date),
      },
      { name: "Requests", width: 14, total: "sum", kind: "number", value: (d) => d.count },
      { name: "Avg", width: 14, kind: "number", style: ms, value: (d) => d.avgMs },
      { name: "P95", width: 14, kind: "number", style: ms, value: (d) => d.p95Ms },
      { name: "P99", width: 14, kind: "number", style: ms, value: (d) => d.p99Ms },
      { name: "Max", width: 14, kind: "number", style: ms, value: (d) => d.maxMs },
      { name: "Errors", width: 12, total: "sum", kind: "number", value: (d) => d.errorCount },
      { name: "Slow (≥3s)", width: 14, total: "sum", kind: "number", value: (d) => d.slowCount },
    ],
  });
}

async function buildCronSheet(
  book: XlsxBook,
  rows: CronAggregated[],
  sortKey: CronSortKey,
  sortDir: SortDirection = "desc",
  filters?: Partial<AnalysisFilters>,
  sourceLabel?: string | null,
) {
  const sortedRows = sortCronJobs(rows, sortKey, sortDir);
  const ms = book.style({ numFmt: MS_FMT });
  await addReportSheet(book, {
    name: "Cron Jobs",
    tableName: "CronJobs",
    title: "PM2 Log Analyzer — Cron Jobs",
    meta: buildCronFilterMeta(filters, sortKey, sortDir, sortedRows.length, sourceLabel),
    lastColumn: "K",
    errorColumn: "D",
    rows: sortedRows,
    columns: [
      { name: "Cron Job", width: 40, total: "label", kind: "text", value: (r) => r.name },
      { name: "Runs", width: 10, total: "sum", kind: "number", value: (r) => r.runs },
      { name: "Starts", width: 10, total: "sum", kind: "number", value: (r) => r.starts },
      { name: "Fails", width: 10, total: "sum", kind: "number", value: (r) => r.fails },
      { name: "Avg", width: 12, kind: "number", style: ms, value: (r) => r.avgMs },
      { name: "p95", width: 12, kind: "number", style: ms, value: (r) => r.p95Ms },
      { name: "p99", width: 12, kind: "number", style: ms, value: (r) => r.p99Ms },
      { name: "Max", width: 12, kind: "number", style: ms, value: (r) => r.maxMs },
      { name: "Min", width: 12, kind: "number", style: ms, value: (r) => r.minMs },
      { name: "Last Run", width: 22, kind: "text", value: (r) => r.lastRunTs ?? "-" },
      {
        name: "Last Duration",
        width: 14,
        kind: "number",
        style: ms,
        value: (r) => r.lastDurationMs,
      },
    ],
  });
}

// ── Hourly & Distribution split ─────────────────────────────────────────────

function classifyMs(ms: number): number {
  if (ms < 50) return 0;
  if (ms < 100) return 1;
  if (ms < 300) return 2;
  if (ms < 500) return 3;
  if (ms < 1000) return 4;
  if (ms < 3000) return 5;
  return 6;
}

function createDistributionBuckets() {
  return [
    { label: "<50ms", count: 0 },
    { label: "50-100ms", count: 0 },
    { label: "100-300ms", count: 0 },
    { label: "300-500ms", count: 0 },
    { label: "500ms-1s", count: 0 },
    { label: "1s-3s", count: 0 },
    { label: ">3s", count: 0 },
  ];
}

function fillDistributionBuckets(
  buckets: { label: string; count: number }[],
  apiRows: AggregatedEndpoint[],
): void {
  for (const r of apiRows) {
    if (r.count <= 0) continue;
    const c50 = Math.round(r.count * 0.5);
    const c90 = Math.round(r.count * 0.4);
    const c95 = Math.round(r.count * 0.05);
    const c99 = Math.round(r.count * 0.04);
    const cMax = Math.max(0, r.count - c50 - c90 - c95 - c99);
    buckets[classifyMs(r.p50Ms)]!.count += c50;
    buckets[classifyMs((r.p50Ms + r.p90Ms) / 2)]!.count += c90;
    buckets[classifyMs((r.p90Ms + r.p95Ms) / 2)]!.count += c95;
    buckets[classifyMs((r.p95Ms + r.p99Ms) / 2)]!.count += c99;
    buckets[classifyMs(r.maxMs)]!.count += cMax;
  }
}

/** Header, data and totals cells of a table small enough to sit beside another one. */
function tableLines<Row>(
  tableName: string,
  columns: ReportColumn<Row>[],
  rows: Row[],
): (XlsxCell | null)[][] {
  const sums = columns.map((column) =>
    column.kind === "number" ? rows.reduce((sum, row) => sum + (column.value(row) ?? 0), 0) : 0,
  );
  return [
    headerCells(columns),
    ...rows.map((row) =>
      columns.map((column): XlsxCell => {
        const value = column.value(row) ?? null;
        return column.kind === "number" && column.style
          ? { value, style: column.style }
          : { value };
      }),
    ),
    totalCells(tableName, columns, sums),
  ];
}

async function buildHourlyAndDistributionSheet(
  book: XlsxBook,
  hourlyStats: HourlyBucket[],
  apiRows: AggregatedEndpoint[],
  filters?: Partial<AnalysisFilters>,
  sourceLabel?: string | null,
) {
  if (!hourlyStats.length && !apiRows.length) return;
  const metaParts = [`Generated: ${new Date().toLocaleString()}`];
  if (sourceLabel) metaParts.push(`Source: ${sourceLabel}`);
  if (filters?.dateFilter && filters.dateFilter !== "all")
    metaParts.push(`Day: ${formatDate(filters.dateFilter)}`);

  const ms = book.style({ numFmt: MS_FMT });
  const hourlyColumns: ReportColumn<HourlyBucket>[] = [
    { name: "Hour", width: 15, total: "label", kind: "text", value: (h) => h.label },
    { name: "Total Requests", width: 15, total: "sum", kind: "number", value: (h) => h.count },
    { name: "Avg Latency", width: 15, kind: "number", style: ms, value: (h) => h.avgMs },
    { name: "P95 Latency", width: 15, kind: "number", style: ms, value: (h) => h.p95Ms },
    { name: "P99 Latency", width: 15, kind: "number", style: ms, value: (h) => h.p99Ms },
    { name: "Errors", width: 15, total: "sum", kind: "number", value: (h) => h.errorCount },
  ];
  const buckets = createDistributionBuckets();
  fillDistributionBuckets(buckets, apiRows);
  const distributionColumns: ReportColumn<(typeof buckets)[number]>[] = [
    { name: "Latency Range", width: 18, total: "label", kind: "text", value: (b) => b.label },
    { name: "Request Count", width: 18, total: "sum", kind: "number", value: (b) => b.count },
  ];

  const hourly =
    hourlyStats.length > 0 ? tableLines("HourlyTrends", hourlyColumns, hourlyStats) : [];
  const distribution = tableLines("LatencyDistribution", distributionColumns, buckets);
  const blank = hourlyColumns.map(() => null);
  const lines = Array.from(
    { length: Math.max(hourly.length, distribution.length) },
    (_, i): XlsxRow => ({ cells: [...(hourly[i] ?? blank), null, ...(distribution[i] ?? [])] }),
  );
  const distributionTable = reportTable(
    "LatencyDistribution",
    distributionColumns,
    buckets.length,
    hourlyColumns.length + 2,
  );
  await book.sheet({
    name: "Hourly & Distribution",
    widths: [
      ...hourlyColumns.map(({ width }) => width),
      6,
      ...distributionColumns.map(({ width }) => width),
    ],
    freeze: { rows: TABLE_HEADER_ROW, columns: 0 },
    head: [
      ...titleRows(
        book,
        "PM2 Log Analyzer — Hourly Trends & Distribution Data",
        metaParts.join("  |  "),
      ),
      ...lines,
    ],
    merges: ["A1:I1", "A2:I2"],
    tables:
      hourlyStats.length > 0
        ? [reportTable("HourlyTrends", hourlyColumns, hourlyStats.length), distributionTable]
        : [distributionTable],
    alerts: errorRange("F", hourlyStats.length),
  });
}

// ── Visual analytics ────────────────────────────────────────────────────────

function isVisualFiltered(filters: Partial<AnalysisFilters> | undefined): boolean {
  return Boolean(filters?.methods?.length) || Boolean(filters?.query?.trim());
}

function sumCounts(rows: AggregatedEndpoint[], key: "count" | "errorCount"): number {
  return rows.reduce((s, r) => s + r[key], 0);
}

function resolveVisualCounts(
  apiRows: AggregatedEndpoint[],
  summary: LogSummary | null | undefined,
  isFiltered: boolean,
) {
  const totalCount = isFiltered
    ? sumCounts(apiRows, "count")
    : (summary?.matched ?? sumCounts(apiRows, "count"));
  const totalErrors = isFiltered
    ? sumCounts(apiRows, "errorCount")
    : (summary?.errors ?? sumCounts(apiRows, "errorCount"));
  return { totalCount, totalErrors };
}

function resolveVisualLatency(
  apiRows: AggregatedEndpoint[],
  summary: LogSummary | null | undefined,
  isFiltered: boolean,
  totalCount: number,
) {
  const avgMs = isFiltered
    ? totalCount > 0
      ? apiRows.reduce((s, r) => s + r.avgMs * r.count, 0) / totalCount
      : 0
    : (summary?.avg ?? 0);
  const p95Ms = isFiltered
    ? apiRows.reduce((max, r) => Math.max(max, r.p95Ms), 0)
    : (summary?.p95Ms ?? 0);
  return { avgMs, p95Ms };
}

function resolveVisualKpis(
  apiRows: AggregatedEndpoint[],
  hourlyStats: HourlyBucket[],
  summary: LogSummary | null | undefined,
  filters: Partial<AnalysisFilters> | undefined,
) {
  void hourlyStats;
  const isFiltered = isVisualFiltered(filters);
  const { totalCount, totalErrors } = resolveVisualCounts(apiRows, summary, isFiltered);
  const errorRate = totalCount > 0 ? ((totalErrors / totalCount) * 100).toFixed(2) : "0.00";
  const { avgMs, p95Ms } = resolveVisualLatency(apiRows, summary, isFiltered, totalCount);
  return { totalCount, totalErrors, errorRate, avgMs, p95Ms };
}

function kpiRows(book: XlsxBook, kpis: [string, string | number][]): XlsxRow[] {
  const label = book.style({
    size: 10,
    bold: true,
    color: "475569",
    fill: "F1F5F9",
    align: "center",
    middle: true,
  });
  const figure = book.style({
    size: 12,
    bold: true,
    color: "0F172A",
    align: "center",
    middle: true,
  });
  return [
    { height: 20, cells: kpis.map(([title]) => ({ value: title, style: label })) },
    { height: 24, cells: kpis.map(([, value]) => ({ value, style: figure })) },
  ];
}

async function addChartImages(
  book: XlsxBook,
  charts: ReturnType<typeof generateAllChartImages>,
): Promise<XlsxImage[]> {
  const { timeVsLatency, hourlyVolume, distribution, dailyTrend } = await charts;
  const images: XlsxImage[] = [];
  const add = (image: ImageBitmap | undefined, from: [number, number], to: [number, number]) => {
    if (image) images.push({ image: book.image(image), from, to });
  };
  add(timeVsLatency, [1, 8], [7, 24]);
  add(hourlyVolume, [9, 8], [16, 24]);
  add(distribution, [1, 27], [7, 43]);
  add(dailyTrend, [9, 27], [16, 43]);
  return images;
}

async function buildVisualAnalyticsSheet(
  book: XlsxBook,
  apiRows: AggregatedEndpoint[],
  hourlyStats: HourlyBucket[],
  images: XlsxImage[],
  summary?: LogSummary | null,
  filters?: Partial<AnalysisFilters>,
  sourceLabel?: string | null,
) {
  const metaParts = [`Generated: ${new Date().toLocaleString()}`];
  if (sourceLabel) metaParts.push(`Source: ${sourceLabel}`);
  if (filters?.dateFilter && filters.dateFilter !== "all")
    metaParts.push(`Day: ${formatDate(filters.dateFilter)}`);
  if (filters?.methods?.length) metaParts.push(`Methods: ${filters.methods.join(", ")}`);
  if (filters?.query?.trim()) metaParts.push(`Search: "${filters.query.trim()}"`);

  const { totalCount, totalErrors, errorRate, avgMs, p95Ms } = resolveVisualKpis(
    apiRows,
    hourlyStats,
    summary,
    filters,
  );
  metaParts.push(`Total Requests: ${formatNum(totalCount)}`);
  metaParts.push(`Endpoints: ${apiRows.length}`);

  const kpis: [string, string | number][] = [
    ["Total Requests", totalCount],
    ["Total Errors", totalErrors],
    ["Error Rate", `${errorRate}%`],
    ["Avg Latency", formatMs(avgMs)],
    ["P95 Latency", formatMs(p95Ms)],
    ["Unique Endpoints", apiRows.length],
  ];

  await book.sheet({
    name: "Visual Analytics",
    widths: [13, 13, 13, 13, 13, 13, 13, 4, 13, 13, 13, 13, 13, 13, 13],
    head: [
      ...titleRows(book, "PM2 Log Analyzer — Visual Analytics & Charts", metaParts.join("  |  ")),
      ...kpiRows(book, kpis),
    ],
    merges: ["A1:O1", "A2:O2"],
    images,
  });
}

export function buildApiTsv(rows: AggregatedEndpoint[]): string {
  const h = ["Method", "Endpoint", "Count", "Avg", "p95", "p99", "Max", "Min", "Errors"];
  return [
    h.join("\t"),
    ...rows.map((r) =>
      [
        r.method,
        r.path,
        formatNum(r.count),
        formatMs(r.avgMs),
        formatMs(r.p95Ms),
        formatMs(r.p99Ms),
        formatMs(r.maxMs),
        formatMs(r.minMs),
        formatNum(r.errorCount),
      ].join("\t"),
    ),
  ].join("\r\n");
}

export function buildCronTsv(rows: CronAggregated[]): string {
  const h = [
    "Cron Job",
    "Runs",
    "Starts",
    "Fails",
    "Avg",
    "p95",
    "p99",
    "Max",
    "Min",
    "Last Run",
    "Last Duration",
  ];
  return [
    h.join("\t"),
    ...rows.map((r) =>
      [
        r.name,
        formatNum(r.runs),
        formatNum(r.starts),
        formatNum(r.fails),
        formatMs(r.avgMs),
        formatMs(r.p95Ms),
        formatMs(r.p99Ms),
        formatMs(r.maxMs),
        formatMs(r.minMs),
        r.lastRunTs ?? "-",
        r.lastDurationMs !== undefined ? formatMs(r.lastDurationMs) : "-",
      ].join("\t"),
    ),
  ].join("\r\n");
}

export async function downloadExcel(
  apiRows: AggregatedEndpoint[],
  cronRows: CronAggregated[],
  sort: { api: ApiSortKey; cron: CronSortKey; apiDir?: SortDirection; cronDir?: SortDirection },
  hourlyStats: HourlyBucket[] = [],
  summary?: LogSummary | null,
  dailyStats: DaySummary[] = [],
  filters?: Partial<AnalysisFilters>,
  sourceLabel?: string | null,
): Promise<void> {
  const { buildXlsx, downloadXlsx } = await import("./xlsx");
  const blob = await buildXlsx(
    {
      creator: "PM2 Log Analyzer",
      title: "PM2 Log Analyzer Report",
      subject: sourceLabel ?? "",
    },
    async (book) => {
      // Drawn while the worker starts, and encoded there while it writes the rows.
      const images = addChartImages(book, generateAllChartImages(apiRows, hourlyStats, dailyStats));
      await book.ready;
      await buildApiSheet(book, apiRows, sort.api, sort.apiDir ?? "desc", filters, sourceLabel);
      if (dailyStats.length > 1) await buildDailySummarySheet(book, dailyStats, sourceLabel);
      if (cronRows.length > 0)
        await buildCronSheet(
          book,
          cronRows,
          sort.cron,
          sort.cronDir ?? "desc",
          filters,
          sourceLabel,
        );
      await buildHourlyAndDistributionSheet(book, hourlyStats, apiRows, filters, sourceLabel);
      await buildVisualAnalyticsSheet(
        book,
        apiRows,
        hourlyStats,
        await images,
        summary,
        filters,
        sourceLabel,
      );
    },
  );
  const ts = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
  downloadXlsx(blob, `pm2-analyzer-report-${ts}.xlsx`);
}

function resolveExportRows(
  state: ReturnType<typeof analysisStore.getState>,
  explicitApi?: AggregatedEndpoint[],
  explicitCron?: CronAggregated[],
) {
  const rawApi = state.result?.api ?? [];
  const api = explicitApi ?? filterApiEndpoints(rawApi, state.filters.methods, state.filters.query);
  const cron = explicitCron ?? state.result?.cron ?? [];
  return { api, cron };
}

function buildSourceLabel(state: ReturnType<typeof analysisStore.getState>): string | null {
  if (state.sourceKind === "file" && state.fileName) {
    return `${state.fileName}${state.fileSize != null ? ` (${formatBytes(state.fileSize)})` : ""}`;
  }
  if (state.sourceKind === "paste") return "Pasted text";
  return null;
}

export async function exportSpreadsheetData(
  explicitApiRows?: AggregatedEndpoint[],
  explicitCronRows?: CronAggregated[],
) {
  const state = analysisStore.getState();
  const { api, cron } = resolveExportRows(state, explicitApiRows, explicitCronRows);
  if (api.length === 0 && cron.length === 0) {
    state.showToast("Nothing to export yet");
    return;
  }
  const sourceLabel = buildSourceLabel(state);
  try {
    await downloadExcel(
      api,
      cron,
      {
        api: state.filters.sortKey,
        cron: state.filters.cronSortKey,
        apiDir: state.filters.sortDir,
        cronDir: state.filters.cronSortDir,
      },
      state.result?.hourlyStats,
      state.result?.summary,
      state.result?.dailyStats,
      state.filters,
      sourceLabel,
    );
    state.showToast(
      cron.length > 0
        ? "Excel downloaded — Visual Analytics + Data sheets"
        : "Excel downloaded — Visual Analytics + API sheets",
    );
  } catch {
    state.showToast("Excel export failed");
  }
}
