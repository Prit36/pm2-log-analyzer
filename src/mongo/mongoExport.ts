import { buildXlsx, downloadXlsx, type XlsxBook, type XlsxColumn } from "../utils/xlsx";
import {
  clientLabel,
  indexLabel,
  ISSUE_LABELS,
  planText,
  readsPerResult,
  shapeIssues,
  userLabel,
  userTools,
} from "./describe";
import type { MongoAggregationResult, MongoMetrics } from "./types";

type SheetColumn<Row> = XlsxColumn<Row> & { header: string; width: number };

const text = <Row>(
  header: string,
  width: number,
  value: (row: Row) => string,
): SheetColumn<Row> => ({ header, width, kind: "text", value });

const number = <Row>(
  header: string,
  width: number,
  value: (row: Row) => number,
): SheetColumn<Row> => ({ header, width, kind: "number", value });

const seconds = (ms: number) => Math.round(ms / 10) / 100;
const ratio = (row: Pick<MongoMetrics, "docs" | "returned">) =>
  Math.round(readsPerResult(row) * 10) / 10;
/** The server's own time, as the log prints it. */
const moment = (at: number) =>
  at > 0 ? new Date(at).toISOString().slice(0, 19).replace("T", " ") : "";

/** The numbers every grouping carries. */
const metricColumns: SheetColumn<MongoMetrics>[] = [
  number("Slow queries", 14, (m) => m.count),
  number("Total time (s)", 15, (m) => seconds(m.totalMs)),
  number("p50 (ms)", 12, (m) => m.p50Ms),
  number("p95 (ms)", 12, (m) => m.p95Ms),
  number("p99 (ms)", 12, (m) => m.p99Ms),
  number("Max (ms)", 12, (m) => m.maxMs),
  number("Docs read", 16, (m) => m.docs),
  number("Keys read", 16, (m) => m.keysRead),
  number("Docs returned", 15, (m) => m.returned),
  number("Read per result", 16, ratio),
  number("Planning (s)", 14, (m) => seconds(m.planningMs)),
  number("Storage wait (s)", 16, (m) => seconds(m.readMs)),
  number("CPU (s)", 12, (m) => seconds(m.cpuMs)),
  number("Collection scans", 17, (m) => m.collscans),
  number("Mostly planning", 16, (m) => m.slowPlans),
];

async function addSheet<Row>(
  book: XlsxBook,
  name: string,
  rows: Row[],
  columns: SheetColumn<Row>[],
) {
  if (rows.length === 0) return;
  // Emerald 900
  const header = book.style({ fill: "064E3B", color: "FFFFFF", bold: true });
  await book.sheet({
    name,
    widths: columns.map(({ width }) => width),
    freeze: { rows: 1, columns: 0 },
    head: [{ cells: columns.map((column) => ({ value: column.header, style: header })) }],
    body: { rows, columns },
  });
}

export async function exportMongoSpreadsheet(
  result: MongoAggregationResult,
  fileName: string = "mongo-analysis.xlsx",
): Promise<void> {
  const blob = await buildXlsx({ creator: "MongoDB Log Analyzer" }, async (book) => {
    // Always written, because a workbook needs a sheet.
    await addSheet(
      book,
      "Summary",
      [
        ["Log lines", result.totalLines],
        ["Slow queries", result.summary.count],
        ["Total time (s)", seconds(result.summary.totalMs)],
        ["p50 (ms)", result.summary.p50Ms],
        ["p95 (ms)", result.summary.p95Ms],
        ["p99 (ms)", result.summary.p99Ms],
        ["Max (ms)", result.summary.maxMs],
        ["Docs read", result.summary.docs],
        ["Docs returned", result.summary.returned],
        ["Planning (s)", seconds(result.summary.planningMs)],
        ["Storage wait (s)", seconds(result.summary.readMs)],
        ["Connections opened", result.connections.opened],
        ["Most connections open", result.connections.peak],
        ["Failed logins", result.connections.failedLogins],
      ] satisfies [string, number][],
      [text("Metric", 24, ([label]) => label), number("Value", 18, ([, value]) => value)],
    );
    await addSheet(book, "Queries", result.shapes, [
      text("Collection", 34, (row) => row.ns),
      text("Operation", 14, (row) => row.op),
      text("Query", 70, (row) => row.text),
      text("Problems", 36, (row) =>
        shapeIssues(row)
          .map(({ issue }) => ISSUE_LABELS[issue])
          .join(", "),
      ),
      ...metricColumns,
      text("Plan", 60, (row) => planText(row.plan)),
      number("Plans", 10, (row) => row.planCount),
      text("Missing indexes", 70, (row) => row.indexCommands.join("\n")),
    ]);
    await addSheet(book, "Missing indexes", result.suggestions, [
      text("Collection", 34, (row) => row.ns),
      text("Index", 50, (row) => row.keys),
      number("Slow queries", 14, (row) => row.count),
      number("Total time (s)", 15, (row) => seconds(row.totalMs)),
      number("Read per result", 16, ratio),
      number("Query shapes", 14, (row) => row.shapes.length),
      text("Plan now", 60, (row) => planText(row.plan)),
      text("Command", 90, (row) => row.command),
    ]);
    await addSheet(book, "Indexes used", result.indexes, [
      text("Collection", 34, (row) => row.ns),
      text("Index", 60, (row) => indexLabel(row.keys)),
      number("Query shapes", 14, (row) => row.shapes),
      ...metricColumns,
    ]);
    await addSheet(book, "Collections", result.collections, [
      text("Collection", 34, (row) => row.ns),
      number("Query shapes", 14, (row) => row.shapes),
      ...metricColumns,
    ]);
    await addSheet(book, "Slowest runs", result.operations, [
      text("Time", 22, (row) => moment(row.at)),
      text("Collection", 34, (row) => row.ns),
      text("Operation", 14, (row) => row.op),
      number("Duration (ms)", 15, (row) => row.durationMs),
      number("Planning (ms)", 15, (row) => row.planningMs),
      number("Storage wait (ms)", 18, (row) => row.readMs),
      number("Docs read", 14, (row) => row.docs),
      number("Keys read", 14, (row) => row.keysRead),
      number("Docs returned", 15, (row) => row.returned),
      number("Response bytes", 16, (row) => row.responseBytes),
      text("Problems", 36, (row) => row.issues.map((issue) => ISSUE_LABELS[issue]).join(", ")),
      text("Plan", 60, (row) => planText(row.plan)),
      text("Client", 24, (row) => clientLabel(row.client)),
      text("User", 22, (row) => userLabel(row.user)),
    ]);
    await addSheet(book, "Clients", result.clients, [
      text("Address", 24, (row) => clientLabel(row.name)),
      number("Connections opened", 20, (row) => row.opened),
      number("Logins", 12, (row) => row.logins),
      number("Failed logins", 14, (row) => row.failedLogins),
      text("Users", 36, (row) => row.users.map(userLabel).join(", ")),
      ...metricColumns,
    ]);
    await addSheet(book, "Users", result.users, [
      text("User", 24, (row) => userLabel(row.name)),
      text("Login database", 18, (row) => row.db),
      text("First activity", 22, (row) => moment(row.active.from)),
      text("Last activity", 22, (row) => moment(row.active.to)),
      number("Addresses", 12, (row) => row.clientCount),
      text("Connected with", 36, (row) => userTools(row).join(", ")),
      number("Logins", 12, (row) => row.logins),
      number("Failed logins", 14, (row) => row.failedLogins),
      number("Denied commands", 18, (row) => row.denied),
      number("Changes", 12, (row) => row.changes),
      ...metricColumns,
    ]);
    await addSheet(book, "Server events", result.events, [
      text("Level", 10, (row) => row.severity),
      text("Component", 16, (row) => row.component),
      number("ID", 12, (row) => row.id),
      text("Event", 50, (row) => row.message),
      text("Code", 30, (row) => row.code),
      number("Times", 12, (row) => row.count),
      text("First seen", 22, (row) => moment(row.firstAt)),
      text("Last seen", 22, (row) => moment(row.lastAt)),
      text("Users", 50, (row) =>
        row.users.some((user) => user.name)
          ? row.users.map((user) => `${userLabel(user.name)} (${user.count})`).join(", ")
          : "",
      ),
      text("Most common detail", 90, (row) => row.details[0]?.text ?? ""),
    ]);
  });
  downloadXlsx(blob, fileName.endsWith(".xlsx") ? fileName : `${fileName}.xlsx`);
}
