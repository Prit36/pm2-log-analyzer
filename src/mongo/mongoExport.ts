import { buildXlsx, downloadXlsx, type XlsxBook, type XlsxColumn } from "../utils/xlsx";
import type { MongoAggregationResult } from "./types";

/** Slow queries exported, longest first, to keep the workbook responsive. */
const MAX_SLOW_QUERIES = 2500;

type SheetColumn<Row> = XlsxColumn<Row> & { header: string; width: number };

function headerStyle(book: XlsxBook): number {
  // Emerald 900
  return book.style({ fill: "064E3B", color: "FFFFFF", bold: true });
}

async function addSheet<Row>(
  book: XlsxBook,
  name: string,
  rows: Row[],
  columns: SheetColumn<Row>[],
) {
  const header = headerStyle(book);
  await book.sheet({
    name,
    widths: columns.map(({ width }) => width),
    freeze: { rows: 1, columns: 0 },
    head: [{ cells: columns.map((column) => ({ value: column.header, style: header })) }],
    body: { rows, columns },
  });
}

/** Few rows, and an ID cell is a number or "N/A", so these are written as single cells. */
async function addErrorSheet(book: XlsxBook, errors: MongoAggregationResult["errors"]) {
  const style = headerStyle(book);
  const headers = ["Timestamp", "Severity", "Component", "ID", "Occurrences", "Message"];
  await book.sheet({
    name: "Errors & Warnings",
    widths: [26, 12, 16, 14, 14, 60],
    freeze: { rows: 1, columns: 0 },
    head: [
      { cells: headers.map((value) => ({ value, style })) },
      ...errors.map((e) => ({
        cells: [e.timestamp, e.severity, e.component, e.id || "N/A", e.count, e.msg].map(
          (value) => ({ value }),
        ),
      })),
    ],
  });
}

function seconds(ms: number): number {
  return Math.round((ms / 1000) * 100) / 100;
}

export async function exportMongoSpreadsheet(
  result: MongoAggregationResult,
  fileName: string = "mongo-analysis.xlsx",
): Promise<void> {
  const blob = await buildXlsx({ creator: "MongoDB Log Analyzer" }, async (book) => {
    await addSheet(book, "Query Patterns", result.patterns, [
      { header: "Namespace", width: 32, kind: "text", value: (p) => p.ns },
      { header: "Operation", width: 14, kind: "text", value: (p) => p.op },
      { header: "Plan Summary", width: 22, kind: "text", value: (p) => p.planSummary },
      { header: "Query Fingerprint", width: 55, kind: "text", value: (p) => p.fingerprint },
      { header: "Count", width: 12, kind: "number", value: (p) => p.count },
      {
        header: "Total Time (s)",
        width: 16,
        kind: "number",
        value: (p) => seconds(p.totalDurationMs),
      },
      { header: "Avg (ms)", width: 14, kind: "number", value: (p) => p.avgDurationMs },
      { header: "P95 (ms)", width: 14, kind: "number", value: (p) => p.p95DurationMs },
      { header: "Max (ms)", width: 14, kind: "number", value: (p) => p.maxDurationMs },
      { header: "COLLSCANs", width: 14, kind: "number", value: (p) => p.collscanCount },
      { header: "Scan Ratio", width: 14, kind: "number", value: (p) => p.scanRatio },
      { header: "Avg Docs Examined", width: 18, kind: "number", value: (p) => p.avgDocsExamined },
      {
        header: "Suggested Index",
        width: 45,
        kind: "text",
        value: (p) => p.indexSuggestion || "N/A",
      },
    ]);

    await addSheet(book, "Slow Queries", result.slowQueries.slice(0, MAX_SLOW_QUERIES), [
      { header: "Timestamp", width: 26, kind: "text", value: (q) => q.timestamp },
      { header: "User", width: 18, kind: "text", value: (q) => q.user || "system" },
      { header: "Connection", width: 14, kind: "text", value: (q) => q.ctx || "" },
      { header: "Duration (ms)", width: 15, kind: "number", value: (q) => q.durationMs },
      { header: "Operation", width: 14, kind: "text", value: (q) => q.op },
      { header: "Namespace", width: 32, kind: "text", value: (q) => q.ns },
      { header: "Plan", width: 22, kind: "text", value: (q) => q.planSummary },
      { header: "Docs Examined", width: 16, kind: "number", value: (q) => q.docsExamined },
      { header: "Keys Examined", width: 16, kind: "number", value: (q) => q.keysExamined },
      { header: "Returned", width: 14, kind: "number", value: (q) => q.nreturned },
      {
        header: "Scan Ratio",
        width: 14,
        kind: "number",
        value: (q) => Math.round(q.scanRatio * 10) / 10,
      },
      { header: "Yields", width: 12, kind: "number", value: (q) => q.numYields },
      { header: "ResLen (B)", width: 14, kind: "number", value: (q) => q.reslen },
      { header: "Remote IP", width: 24, kind: "text", value: (q) => q.remote || "unknown" },
    ]);

    await addSheet(book, "Collections", result.collections, [
      { header: "Namespace", width: 32, kind: "text", value: (c) => c.ns },
      { header: "Query Count", width: 15, kind: "number", value: (c) => c.queryCount },
      {
        header: "Total Time (s)",
        width: 16,
        kind: "number",
        value: (c) => seconds(c.totalDurationMs),
      },
      { header: "Avg Duration (ms)", width: 18, kind: "number", value: (c) => c.avgDurationMs },
      { header: "P95 Duration (ms)", width: 18, kind: "number", value: (c) => c.p95DurationMs },
      { header: "Max Duration (ms)", width: 18, kind: "number", value: (c) => c.maxDurationMs },
      { header: "COLLSCANs", width: 15, kind: "number", value: (c) => c.collscanCount },
      {
        header: "Total Docs Examined",
        width: 22,
        kind: "number",
        value: (c) => c.totalDocsExamined,
      },
      { header: "Scan Ratio", width: 15, kind: "number", value: (c) => c.scanRatio },
    ]);

    if (result.errors.length > 0) await addErrorSheet(book, result.errors);

    if (result.users && result.users.length > 0)
      await addSheet(book, "User Activity", result.users, [
        { header: "Username", width: 22, kind: "text", value: (u) => u.userName },
        { header: "Auth DB", width: 14, kind: "text", value: (u) => u.authDb || "N/A" },
        { header: "Client App", width: 24, kind: "text", value: (u) => u.appName || "N/A" },
        {
          header: "Client IPs",
          width: 26,
          kind: "text",
          value: (u) => u.clientIps.join(", ") || "N/A",
        },
        { header: "Slow Queries", width: 14, kind: "number", value: (u) => u.slowQueryCount },
        { header: "COLLSCANs", width: 14, kind: "number", value: (u) => u.collscanCount },
        {
          header: "Total Time (s)",
          width: 16,
          kind: "number",
          value: (u) => seconds(u.totalDurationMs),
        },
        { header: "Avg (ms)", width: 14, kind: "number", value: (u) => u.avgDurationMs },
        { header: "P95 (ms)", width: 14, kind: "number", value: (u) => u.p95DurationMs },
        { header: "Max (ms)", width: 14, kind: "number", value: (u) => u.maxDurationMs },
        { header: "Docs Examined", width: 16, kind: "number", value: (u) => u.totalDocsExamined },
        { header: "Scan Ratio", width: 14, kind: "number", value: (u) => u.scanRatio },
        { header: "Auth Success", width: 14, kind: "number", value: (u) => u.authSuccessCount },
        { header: "Auth Fails", width: 14, kind: "number", value: (u) => u.authFailCount },
        { header: "First Active", width: 24, kind: "text", value: (u) => u.firstActive || "N/A" },
        { header: "Last Active", width: 24, kind: "text", value: (u) => u.lastActive || "N/A" },
      ]);
  });
  downloadXlsx(blob, fileName.endsWith(".xlsx") ? fileName : `${fileName}.xlsx`);
}
