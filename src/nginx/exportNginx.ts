import { nginxStore } from "../store/nginxStore";
import { queryNginx } from "../hooks/useNginxParserWorker";
import { formatNow } from "../utils/dateTime";
import { formatNum } from "../utils/format";
import { buildXlsx, downloadXlsx, type XlsxBook, type XlsxColumn } from "../utils/xlsx";
import type {
  NginxBreakdown,
  NginxCounts,
  NginxEndpoint,
  NginxErrorGroup,
  NginxLatency,
  NginxSite,
  NginxTimeBucket,
} from "./types";
import { countryName, ipInfoStore } from "./ipLookup";
import { agentKindLabel, parseUserAgent, type ParsedAgent } from "./userAgent";

const { showToast } = nginxStore.getState();
const HEADER_ROW = 4;
const COUNT_FMT = "#,##0";
const MS_FMT = '#,##0.00" ms"';
const BYTE_FMT = '#,##0" B"';
const PERCENT_FMT = "0.0%";
/** Excel's row limit, less the rows above the data. */
const MAX_TABLE_ROWS = 1_048_576 - HEADER_ROW;
const TIME_FIELDS = [
  ["Measured", "count"],
  ["Total ms", "totalMs"],
  ["Avg ms", "avgMs"],
  ["Min ms", "minMs"],
  ["Max ms", "maxMs"],
  ["p50 ms", "p50Ms"],
  ["p90 ms", "p90Ms"],
  ["p95 ms", "p95Ms"],
  ["p99 ms", "p99Ms"],
] as const satisfies (readonly [string, keyof NginxLatency])[];
let exporting = false;

type ReportColumn<Row> = { header: string } & (
  | { text: (row: Row) => string }
  | { number: (row: Row) => number | null }
);

function ratio(part: number, total: number): number {
  return total > 0 ? part / total : 0;
}

/** "2026-12-13 14:05:00", in the log's own time zone, which is read as UTC. */
function logTime(t: number): string {
  return new Date(t).toISOString().slice(0, 19).replace("T", " ");
}

function timeColumns<Row>(label: string, time: (row: Row) => NginxLatency): ReportColumn<Row>[] {
  return TIME_FIELDS.map(([name, field]) => ({
    header: `${label} ${name}`,
    number: (row) => time(row)[field],
  }));
}

function columnWidth(header: string): number {
  if (["Path", "Referrer", "User agent", "Log line"].includes(header)) return 64;
  if (["Metric", "Country", "Network", "Client IP", "Site"].includes(header)) return 30;
  if (header === "Value") return 100;
  if (header === "Log-local time" || header.endsWith(" seen")) return 24;
  if (header === "Method" || header === "Type") return 12;
  return 20;
}

function numberFormat(header: string): string {
  if (header.endsWith(" ms")) return MS_FMT;
  if (header.endsWith(" %")) return PERCENT_FMT;
  if (header === "Body bytes") return BYTE_FMT;
  if (header === "ASN" || header === "HTTP status") return "0";
  return COUNT_FMT;
}

/** Lines `text` wraps to in a column of `width`, estimated from its length. */
function wrappedLines(text: string, width: number): number {
  if (!text.includes("\n")) return Math.max(1, Math.ceil(text.length / (width - 4)));
  return text.split("\n").reduce((sum, line) => sum + wrappedLines(line, width), 0);
}

function rowHeight(lines: number): number {
  return Math.min(409, Math.max(32, lines * 15 + 8));
}

/** Title, note and spacer rows, then one table whose header row is `HEADER_ROW`. */
function sheetFrame(book: XlsxBook, name: string, note: string, headers: string[], rows: number) {
  const title = book.style({ size: 16, bold: true, color: "0F172A" });
  const noteStyle = book.style({ color: "475569", middle: true, wrap: true });
  const header = book.style({ middle: true, wrap: true });
  const lastColumn = String.fromCharCode(64 + headers.length);
  return {
    name,
    widths: headers.map(columnWidth),
    freeze: { rows: HEADER_ROW, columns: name === "Endpoints" ? 2 : 1 },
    hideGridLines: true,
    head: [
      { height: 30, cells: [{ value: `Nginx Log Analyzer — ${name}`, style: title }] },
      { height: 44, cells: [{ value: note, style: noteStyle }] },
      { height: 8, cells: [] },
      { height: 32, cells: headers.map((value) => ({ value, style: header })) },
    ],
    merges: [`A1:${lastColumn}1`, `A2:${lastColumn}2`],
    tables: [
      {
        name: `Nginx${name.replaceAll(" ", "")}`,
        row: HEADER_ROW,
        rowCount: rows,
        columns: headers.map((header) => ({ name: header })),
      },
    ],
    print: { titleRows: HEADER_ROW, footer: "&L Nginx Log Analyzer &R Page &P of &N" },
  };
}

async function addSheet<Row>(
  book: XlsxBook,
  name: string,
  note: string,
  columns: ReportColumn<Row>[],
  rows: Row[],
) {
  const headers = columns.map(({ header }) => header);
  const frame = sheetFrame(book, name, note, headers, rows.length);
  const textColumns = columns.flatMap((column) =>
    "text" in column ? [{ text: column.text, width: columnWidth(column.header) }] : [],
  );
  await book.sheet({
    ...frame,
    body: {
      rows,
      columns: columns.map((column): XlsxColumn<Row> => {
        if ("text" in column) {
          const style = book.style({ middle: true, wrap: true });
          return { kind: "text", style, value: column.text };
        }
        const numFmt = numberFormat(column.header);
        const style = book.style({ numFmt, middle: true, wrap: true });
        return { kind: "number", style, value: column.number };
      }),
      height: (row) => {
        let lines = 1;
        for (const { text, width } of textColumns)
          lines = Math.max(lines, wrappedLines(text(row), width));
        return rowHeight(lines);
      },
    },
    alerts: rows.length
      ? headers.flatMap((header, i) => {
          if (header !== "Errors" && header !== "Error %") return [];
          const letter = String.fromCharCode(65 + i);
          return [`${letter}${HEADER_ROW + 1}:${letter}${HEADER_ROW + rows.length}`];
        })
      : [],
  });
}

type MetricRow = { label: string; value: string | number; format?: string };

/** Name and value pairs, where each value has its own format. */
async function addMetricSheet(book: XlsxBook, name: string, note: string, rows: MetricRow[]) {
  const headers = ["Metric", "Value"];
  const frame = sheetFrame(book, name, note, headers, rows.length);
  const text = book.style({ middle: true, wrap: true });
  await book.sheet({
    ...frame,
    head: [
      ...frame.head,
      ...rows.map(({ label, value, format = COUNT_FMT }) => ({
        height: rowHeight(
          Math.max(
            wrappedLines(label, columnWidth("Metric")),
            wrappedLines(String(value), columnWidth("Value")),
          ),
        ),
        cells: [
          { value: label, style: text },
          { value, style: book.style({ numFmt: format, middle: true, wrap: true }) },
        ],
      })),
    ],
  });
}

/** Request, error and byte columns shared by every table of counts. */
function metricColumns<Row extends NginxCounts>(total: number): ReportColumn<Row>[] {
  return [
    { header: "Requests", number: (row) => row.count },
    { header: "Request share %", number: (row) => ratio(row.count, total) },
    { header: "Errors", number: (row) => row.errorCount },
    { header: "5xx errors", number: (row) => row.serverErrorCount },
    { header: "Error %", number: (row) => ratio(row.errorCount, row.count) },
    { header: "Body bytes", number: (row) => row.bodyBytes },
  ];
}

export async function exportNginxSpreadsheet(): Promise<void> {
  const snapshot = nginxStore.getState();
  if (!snapshot.result || snapshot.isParsing || exporting) return;
  exporting = true;
  showToast("Preparing Nginx spreadsheet…");
  try {
    const { filters, fileNames, sourceKind } = snapshot;
    const generated = new Date();
    let exported = 0;
    const blob = await buildXlsx({ creator: "Nginx Log Analyzer" }, async (book) => {
      // The worker starts in the meantime.
      const result = await queryNginx({ ...filters, topN: 0, sourceSort: "count" });
      if (!result) throw new Error("Analysis changed during export. Please export again.");
      const s = result.summary;
      const request = s.requestTime.count > 0;
      const upstream = s.upstreamTime.count > 0;
      const timingLabel = filters.metric === "request" ? "Request" : "Upstream";
      const meta = `Generated ${formatNow()} · ${formatNum(s.count)} matching requests · Active filters listed in Summary`;
      const diagnostics = result.diagnostics;
      const endpoints = result.endpoints.slice(0, MAX_TABLE_ROWS);
      exported = endpoints.length;
      const summaryRows: MetricRow[] = [
        { label: "Matching requests", value: s.count },
        { label: "4xx / 5xx errors", value: s.errorCount },
        { label: "5xx errors", value: s.serverErrorCount },
        { label: "Error rate", value: ratio(s.errorCount, s.count), format: PERCENT_FMT },
        { label: "Body bytes sent", value: s.bodyBytes, format: BYTE_FMT },
        { label: "Unique clients", value: s.uniqueClients },
        { label: "Matching endpoint groups", value: result.endpointCount },
        { label: "Exported endpoint groups", value: endpoints.length },
      ];
      for (const [label, time] of [
        ["Request", s.requestTime],
        ["Upstream", s.upstreamTime],
      ] as const) {
        summaryRows.push({
          label: `${label} timing coverage`,
          value: ratio(time.count, s.count),
          format: PERCENT_FMT,
        });
        if (time.count > 0)
          for (const [name, field] of TIME_FIELDS)
            summaryRows.push({
              label: `${label} ${name}`,
              value: time[field] ?? "",
              format: numberFormat(name),
            });
      }
      summaryRows.push(
        {
          label: "Endpoint scope",
          value: "All matching endpoint groups; the screen's Top N display limit is ignored.",
        },
        { label: "Source", value: sourceKind === "paste" ? "Pasted text" : fileNames.join("; ") },
        {
          label: "Date filter (log-local)",
          value: filters.dateFilter === "all" ? "All dates" : filters.dateFilter,
        },
        {
          label: "Methods",
          value: filters.methods.length ? filters.methods.join(", ") : "All methods",
        },
        { label: "Path / client search", value: filters.query || "None" },
        { label: "Status family", value: filters.statusFamily },
        { label: "Exact HTTP status", value: filters.statusCode || "All statuses" },
        {
          label: "Only requests of",
          value: filters.focus.map(({ label }) => label).join("; ") || "Everything",
        },
        { label: "Minimum latency (ms)", value: filters.minMs, format: MS_FMT },
        { label: "Latency metric", value: timingLabel },
        {
          label: "Path grouping",
          value:
            filters.normalizeMode === "collapseIds"
              ? "Collapse IDs and strip query"
              : filters.normalizeMode === "stripQuery"
                ? "Strip query"
                : "Exact path",
        },
        { label: "Endpoint sort", value: `${filters.sortKey} (${filters.sortDir})` },
        {
          label: "Time grouping",
          value: "Log-local time; no timezone conversion. Date filters apply to all report tables.",
        },
        {
          label: "Timing values",
          value:
            "Milliseconds. Blank = unavailable; zero is measured. Upstream sums recorded attempts. Percentiles are approximate.",
        },
        {
          label: "Breakdown scope",
          value:
            "Clients, sites, referrers and user agents: top 100 by requests, exact counts. Shares use all matching requests; these tables may not sum to 100%.",
        },
        {
          label: "Client locations",
          value:
            "Only cached lookups from the Clients tab; blank means not resolved. Export performs no network lookups.",
        },
        {
          label: "Diagnostics scope",
          value:
            "All input lines, before request filters. Unmatched samples are a limited sample, not all rejected lines.",
        },
      );
      const coverage = (rows: NginxBreakdown[], distinct: number) =>
        `${formatNum(rows.length)} of ${formatNum(distinct)} values · ${formatNum(rows.reduce((sum, row) => sum + row.count, 0))} of ${formatNum(s.count)} matching requests · Top 100 by requests`;
      // Locations already resolved on the Clients tab; export never starts new lookups.
      const { infos } = ipInfoStore.getState();
      const publicNetwork = (row: NginxBreakdown) => {
        const info = infos[row.value];
        return info?.kind === "public" ? info : null;
      };

      await addMetricSheet(book, "Summary", meta, summaryRows);
      await addSheet(
        book,
        "Endpoints",
        `${meta} · ${endpoints.length < result.endpointCount ? `First ${formatNum(endpoints.length)} (Excel's row limit) of` : "All"} ${formatNum(result.endpointCount)} groups; sorted by ${filters.sortKey} ${filters.sortDir}`,
        [
          { header: "Method", text: (row) => row.method },
          { header: "Path", text: (row) => row.path },
          ...metricColumns<NginxEndpoint>(s.count),
          ...(request ? timeColumns<NginxEndpoint>("Request", (row) => row.requestTime) : []),
          ...(upstream ? timeColumns<NginxEndpoint>("Upstream", (row) => row.upstreamTime) : []),
        ],
        endpoints,
      );
      if (result.errors.length) {
        const [client, server] = result.errorGroupCounts;
        await addSheet<NginxErrorGroup>(
          book,
          "Errors",
          `${meta} · ${formatNum(result.errors.length)} of ${formatNum(client + server)} error statuses per endpoint; the most frequent 4xx and 5xx`,
          [
            { header: "HTTP status", number: (row) => row.status },
            { header: "Method", text: (row) => row.method },
            { header: "Path", text: (row) => row.path },
            { header: "Responses", number: (row) => row.count },
            {
              header: "Share of endpoint %",
              number: (row) => ratio(row.count, row.endpointCount),
            },
            { header: "Clients", number: (row) => row.clients },
            { header: "First seen", text: (row) => logTime(row.first) },
            { header: "Last seen", text: (row) => logTime(row.last) },
          ],
          result.errors,
        );
      }
      const bucketColumns = (time: (t: number) => string): ReportColumn<NginxTimeBucket>[] => [
        { header: "Log-local time", text: (row) => time(row.t) },
        ...metricColumns<NginxTimeBucket>(s.count),
        ...(request ? timeColumns<NginxTimeBucket>("Request", (row) => row.requestTime) : []),
        ...(upstream ? timeColumns<NginxTimeBucket>("Upstream", (row) => row.upstreamTime) : []),
      ];
      await addSheet(
        book,
        "Hourly",
        `${meta} · Log-local hours`,
        bucketColumns((t) => logTime(t).slice(0, 16)),
        result.hourlyStats,
      );
      await addSheet(
        book,
        "Daily",
        `${meta} · Log-local dates`,
        bucketColumns((t) => logTime(t).slice(0, 10)),
        result.dailyStats,
      );
      await addSheet(
        book,
        "Clients",
        coverage(result.clients, result.clientCount),
        [
          { header: "Client IP", text: (row) => row.value },
          {
            header: "Country",
            text: (row) => {
              if (infos[row.value]?.kind === "private") return "Private network";
              const country = publicNetwork(row)?.country;
              return country ? countryName(country) : "";
            },
          },
          { header: "Network", text: (row) => publicNetwork(row)?.org ?? "" },
          { header: "ASN", number: (row) => publicNetwork(row)?.asn ?? null },
          ...metricColumns<NginxBreakdown>(s.count),
        ],
        result.clients,
      );
      await addSheet(
        book,
        "Sites",
        coverage(result.sites, result.siteCount),
        [
          { header: "Site", text: (row) => row.value },
          { header: "Pages", number: (row) => row.pages },
          ...metricColumns<NginxSite>(s.count),
        ],
        result.sites,
      );
      await addSheet(
        book,
        "Referrers",
        coverage(result.referrers, result.referrerCount),
        [
          { header: "Referrer", text: (row) => row.value },
          ...metricColumns<NginxBreakdown>(s.count),
        ],
        result.referrers,
      );
      await addSheet(
        book,
        "User agents",
        coverage(result.userAgents, result.userAgentCount),
        [
          { header: "User agent", text: (row) => row.value },
          { header: "Type", text: (row) => agentKindLabel[row.agent.kind] },
          { header: "Client", text: (row) => row.agent.name },
          { header: "OS", text: (row) => row.agent.os ?? "" },
          ...metricColumns<NginxBreakdown & { agent: ParsedAgent }>(s.count),
        ],
        result.userAgents.map((row) => ({ ...row, agent: parseUserAgent(row.value) })),
      );
      await addSheet(
        book,
        "Status codes",
        meta,
        [
          { header: "HTTP status", number: (row) => row.status },
          { header: "Status family", text: (row) => `${Math.floor(row.status / 100)}xx` },
          { header: "Requests", number: (row) => row.count },
          { header: "Request share %", number: (row) => ratio(row.count, s.count) },
        ],
        result.statusCounts,
      );
      await addMetricSheet(
        book,
        "Diagnostics",
        "All input lines, before request filters. Invalid timing fields do not imply that the request was rejected.",
        [
          { label: "Total input lines", value: diagnostics.totalLines },
          { label: "Matched lines", value: diagnostics.matchedLines },
          { label: "Unmatched lines", value: diagnostics.unmatchedCount },
          { label: "Invalid timing fields", value: diagnostics.invalidTimingCount },
          { label: "Unmatched samples included", value: diagnostics.unmatchedSample.length },
        ],
      );
      if (diagnostics.unmatchedSample.length)
        await addSheet(
          book,
          "Unmatched samples",
          "Limited sample of input lines the parser could not recognize; unaffected by request filters.",
          [
            { header: "Sample", number: (row) => row.index },
            { header: "Log line", text: (row) => row.line },
          ],
          diagnostics.unmatchedSample.map((line, index) => ({ index: index + 1, line })),
        );
    });
    downloadXlsx(blob, `nginx-analysis-${generated.toISOString().slice(0, 10)}.xlsx`);
    showToast(`Exported ${formatNum(exported)} Nginx endpoints`);
  } catch (error) {
    showToast(`Export failed: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    exporting = false;
  }
}
