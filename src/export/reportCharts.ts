/** The charts, and the sheets behind them, that several reports have. */
import { binStartMs, LATENCY_BIN_COUNT, LATENCY_BIN_EDGES_MS } from "../logs/latencyBins";
import { decimal } from "../preferences/numbers";
import { preferencesStore } from "../preferences/preferences";
import { DAY_MS, defaultGranularity, fillGaps, HOUR_MS } from "../preferences/timeBuckets";
import type { Chart, ChartSeries } from "./chart";
import {
  countAxis,
  FAINT,
  HEAD_FILL,
  INK,
  type Kit,
  LINE,
  MUTED,
  ratio,
  RULE,
  SECONDARY,
  statusColor,
  tint,
  WARN,
} from "./kit";
import { type Field, FIRST_ROW, HEADER_ROW, type TableInfo, tableSheet } from "./table";
import { excelTime, rangeRef, type Row, sheetRef } from "./xlsx";

/** Longer series are not filled in with quiet periods. */
const MAX_FILLED = 50_000;

/**
 * Points every `step` from the first to the last, so quiet periods are rows of their own.
 * Hours over more than a day and a half start at midnight, and shorter steps on the hour, so
 * chart labels fall on days and hours.
 */
export function fillTime<T extends { t: number }>(
  points: readonly T[],
  step: number,
  empty: (t: number) => T,
): T[] {
  const sorted = [...points].sort((a, b) => a.t - b.t);
  if (sorted.length === 0) return sorted;
  let start = sorted[0]!.t;
  if (step <= HOUR_MS && sorted.at(-1)!.t - start > 36 * HOUR_MS) start -= start % DAY_MS;
  else if (step < HOUR_MS) start -= start % HOUR_MS;
  return fillGaps(sorted, step, empty, { start, limit: MAX_FILLED });
}

/** Whether a series over this span is charted by hour rather than by day. */
export function hourlyChart(hours: readonly { t: number }[]): boolean {
  return hours.length > 0 && defaultGranularity(hours[0]!.t, hours.at(-1)!.t) === "hour";
}

/** Category axis labels for times every `step`: a few hours apart, or one or more days. */
export function timeAxis(kit: Kit, times: readonly number[], step: number) {
  const values = times.map(excelTime);
  if (step >= DAY_MS)
    return { values, format: kit.f.day, labelEvery: Math.max(1, Math.ceil(times.length / 10)) };
  const perHour = HOUR_MS / step;
  if (perHour > 1 && times.length <= 36 * perHour) {
    const every = Math.ceil(times.length / 12);
    // Whole hours apart, unless the log covers only a few.
    return {
      values,
      format: kit.f.time,
      labelEvery: every > perHour / 2 ? Math.ceil(every / perHour) * perHour : every,
    };
  }
  if (times.length <= 12) return { values, format: kit.f.time, labelEvery: 1 };
  if (times.length <= 36) return { values, format: kit.f.shortHour, labelEvery: 3 };
  return {
    values,
    // With the time, because LibreOffice picks its own labels and would repeat a bare date.
    format: `${kit.f.day} ${kit.f.time}`,
    labelEvery: 24 * perHour * Math.max(1, Math.ceil(times.length / perHour / 24 / 8)),
  };
}

/** A cell range and the values it holds, for a chart. */
type ChartData = { ref: string; values: (number | null)[] };

export function chartData<R>(
  info: TableInfo,
  rows: readonly R[],
  name: string,
  value: (row: R) => number | null,
): ChartData {
  return { ref: info.ref(name), values: rows.slice(0, info.rows).map(value) };
}

/** A column chart of counts over time, stacked when there are several series. */
export function countChart(
  title: string,
  axis: ReturnType<typeof timeAxis>,
  categories: string,
  series: (ChartData & { name: string; color: string })[],
): Chart {
  let max = 0;
  const totals = new Float64Array(axis.values.length);
  for (const s of series) s.values.forEach((v, i) => (totals[i]! += v ?? 0));
  for (const v of totals) max = Math.max(max, v);
  return {
    kind: "column",
    stacked: series.length > 1,
    title,
    categories: { ref: categories, values: axis.values, format: axis.format },
    series: series.map(({ name, ref, values, color }): ChartSeries => ({
      name,
      ref,
      values,
      color,
    })),
    format: countAxis(max),
    labelEvery: axis.labelEvery,
    gap: axis.values.length > 60 ? 20 : 50,
  };
}

/** Lines of response times on a logarithmic axis: avg muted, p95 in the accent, p99 dashed. */
export function latencyChart(
  kit: Kit,
  title: string,
  axis: ReturnType<typeof timeAxis>,
  categories: string,
  series: (ChartData & { name: string })[],
): Chart {
  const colors = [MUTED, kit.accent, WARN];
  return {
    kind: "line",
    title,
    categories: { ref: categories, values: axis.values, format: axis.format },
    series: series.map(({ name, ref, values }, i) => ({
      name,
      ref,
      values,
      color: colors[Math.min(i, colors.length - 1)]!,
      ...(i === 2 ? { dashed: true } : {}),
    })),
    format: kit.f.msAxis,
    log: true,
    labelEvery: axis.labelEvery,
  };
}

/** Requests of each day by hour of the day, shaded from none to the busiest hour. */
export async function heatmapSheet(
  kit: Kit,
  spec: { name: string; title: string; meta: string[]; days: { t: number; hours: number[] }[] },
): Promise<{ totalRow: number; header: string; totals: string; profile: number[] }> {
  const hourColumn = 3;
  const totalColumn = hourColumn + 24;
  const first = FIRST_ROW;
  const last = first + spec.days.length - 1;
  const totalRow = last + 1;
  const cell = kit.style({ numFmt: kit.f.compact, align: "center", size: 9, color: SECONDARY });
  const head = kit.style({
    bold: true,
    size: 9,
    color: SECONDARY,
    fill: HEAD_FILL,
    align: "center",
    border: { bottom: { color: RULE } },
  });
  const headLeft = kit.style({
    bold: true,
    size: 9,
    color: SECONDARY,
    fill: HEAD_FILL,
    border: { bottom: { color: RULE } },
  });
  const date = kit.style({ numFmt: kit.f.date, align: "left" });
  const weekday = kit.style({ numFmt: kit.f.weekday, color: MUTED, align: "left" });
  const total = kit.style({
    numFmt: kit.f.count,
    align: "right",
    bold: true,
    color: INK,
    border: { left: { color: LINE } },
  });
  const footLabel = kit.style({ bold: true, color: INK, border: { top: { color: FAINT } } });
  const foot = kit.style({
    numFmt: kit.f.compact,
    align: "center",
    size: 9,
    bold: true,
    color: INK,
    border: { top: { color: FAINT } },
  });
  const footTotal = kit.style({
    numFmt: kit.f.count,
    align: "right",
    bold: true,
    color: INK,
    border: { top: { color: FAINT }, left: { color: LINE } },
  });
  const { clock } = preferencesStore.getState();
  const hourLabel = (h: number) =>
    clock === "12" ? `${h % 12 || 12}${h < 12 ? "a" : "p"}` : String(h).padStart(2, "0");
  const profile = Array<number>(24).fill(0);
  let grand = 0;
  const rows: Row[] = spec.days.map((day, i) => {
    let sum = 0;
    const hours = day.hours.map((count, h) => {
      sum += count;
      profile[h]! += count;
      return { value: count > 0 ? count : null, style: cell };
    });
    grand += sum;
    const r = first + i;
    return {
      cells: [
        { value: excelTime(day.t), style: date },
        { value: excelTime(day.t), style: weekday },
        ...hours,
        {
          value: sum,
          style: total,
          formula: `SUM(${rangeRef(hourColumn, r, totalColumn - 1, r)})`,
        },
      ],
    };
  });
  const column = (h: number) => hourColumn + h;
  const sumOf = (c: number) => `SUM(${rangeRef(c, first, c, last)})`;
  rows.push({
    height: 20,
    cells: [
      { value: "Total", style: footLabel },
      { value: null, style: footLabel },
      ...profile.map((count, h) => ({ value: count, style: foot, formula: sumOf(column(h)) })),
      { value: grand, style: footTotal, formula: sumOf(totalColumn) },
    ],
  });
  const heat = tint(kit.accent, 0.45);
  await kit.book.sheet({
    name: spec.name,
    widths: [13, 6, ...Array<number>(24).fill(5.2), 11],
    rowHeight: 18,
    freeze: { rows: HEADER_ROW, columns: 2 },
    printTitles: HEADER_ROW,
    head: [
      {
        height: 26,
        cells: [{ value: spec.title, style: kit.style({ bold: true, size: 15, color: INK }) }],
      },
      {
        height: 16,
        cells: [
          { value: spec.meta.join("   ·   "), style: kit.style({ size: 9.5, color: MUTED }) },
        ],
      },
      { height: 8, cells: [] },
      {
        height: 22,
        cells: [
          { value: "Date", style: headLeft },
          { value: "Day", style: headLeft },
          ...Array.from({ length: 24 }, (_, h) => ({ value: hourLabel(h), style: head })),
          {
            value: "Total",
            style: kit.style({
              bold: true,
              size: 9,
              color: SECONDARY,
              fill: HEAD_FILL,
              align: "right",
              border: { bottom: { color: RULE }, left: { color: LINE } },
            }),
          },
        ],
      },
      ...rows,
    ],
    rules: [
      {
        type: "scale",
        ref: rangeRef(hourColumn, first, totalColumn - 1, last),
        colors: ["FFFFFF", tint(kit.accent, 0.8), heat],
      },
      { type: "bar", ref: rangeRef(totalColumn, first, totalColumn, last), color: kit.bar },
      {
        type: "bar",
        ref: rangeRef(hourColumn, totalRow, totalColumn - 1, totalRow),
        color: kit.bar,
      },
    ],
  });
  return {
    totalRow,
    header: sheetRef(spec.name, hourColumn, HEADER_ROW, totalColumn - 1, HEADER_ROW),
    totals: sheetRef(spec.name, hourColumn, totalRow, totalColumn - 1, totalRow),
    profile,
  };
}

/** "<1ms", "1–2.5ms", "500ms–1s": short enough for a chart's axis. */
function rangeLabel(index: number): string {
  const parts = (ms: number) =>
    ms < 1000 ? ([String(ms), "ms"] as const) : ([String(ms / 1000), "s"] as const);
  const write = ([value, unit]: readonly [string, string]) => decimal(value) + unit;
  const edges = LATENCY_BIN_EDGES_MS;
  if (index === 0) return `<${write(parts(edges[0]))}`;
  const from = parts(binStartMs(index));
  if (index >= edges.length) return `≥${write(from)}`;
  const to = parts(edges[index]!);
  return `${from[1] === to[1] ? decimal(from[0]) : write(from)}–${write(to)}`;
}

/** The labels a heatmap's header row holds, as a chart reads them. */
export function hourLabels(): string[] {
  const { clock } = preferencesStore.getState();
  return Array.from({ length: 24 }, (_, h) =>
    clock === "12" ? `${h % 12 || 12}${h < 12 ? "a" : "p"}` : String(h).padStart(2, "0"),
  );
}

/**
 * Counts per latency bin of each series, with shares and running shares, and the chart of
 * the first series over the bins that hold requests (with a little context around them).
 */
export async function latencySheet(
  kit: Kit,
  spec: {
    name: string;
    title: string;
    meta: string[];
    table: string;
    unit: string;
    series: { name: string; bins: ArrayLike<number> }[];
  },
): Promise<Chart | null> {
  type Bin = { index: number };
  const bins: Bin[] = Array.from({ length: LATENCY_BIN_COUNT }, (_, index) => ({ index }));
  const totals = spec.series.map(({ bins: counts }) => {
    let sum = 0;
    for (let i = 0; i < LATENCY_BIN_COUNT; i++) sum += counts[i] ?? 0;
    return sum;
  });
  const single = spec.series.length === 1;
  const fields: Field<Bin>[] = [
    { name: "Range", width: 16, kind: "text", value: (b) => rangeLabel(b.index), total: "label" },
    {
      name: "From",
      width: 10,
      kind: "number",
      format: kit.f.ms,
      value: (b) => binStartMs(b.index),
    },
    {
      name: "To",
      width: 10,
      kind: "number",
      format: kit.f.ms,
      value: (b) => LATENCY_BIN_EDGES_MS[b.index] ?? null,
    },
  ];
  spec.series.forEach(({ name, bins: counts }, s) => {
    const label = single ? spec.unit : name;
    let below = 0;
    const running = Array.from({ length: LATENCY_BIN_COUNT }, (_, i) => (below += counts[i] ?? 0));
    fields.push(
      {
        name: label,
        width: 13,
        kind: "number",
        format: kit.f.count,
        value: (b) => counts[b.index] ?? 0,
        total: "sum",
        look: "bar",
      },
      {
        name: single ? "Share" : `${name} share`,
        width: single ? 9 : 14,
        kind: "number",
        format: kit.f.percent,
        value: (b) => ratio(counts[b.index] ?? 0, totals[s]!),
      },
      {
        name: single ? "At or below" : `${name} at or below`,
        width: single ? 11 : 17,
        kind: "number",
        format: kit.f.percent,
        value: (b) => ratio(running[b.index]!, totals[s]!),
      },
    );
  });
  const info = await tableSheet(kit, {
    name: spec.name,
    title: spec.title,
    meta: spec.meta,
    table: spec.table,
    fields,
    rows: bins,
  });

  const counts = spec.series[0]?.bins;
  if (!counts || totals[0] === 0) return null;
  let lo = LATENCY_BIN_COUNT;
  let hi = -1;
  for (let i = 0; i < LATENCY_BIN_COUNT; i++)
    if ((counts[i] ?? 0) > 0) {
      lo = Math.min(lo, i);
      hi = i;
    }
  // A few bins of context, so one busy bin does not fill the chart.
  lo = Math.max(0, Math.min(lo, hi - 4));
  hi = Math.min(LATENCY_BIN_COUNT - 1, Math.max(hi, lo + 5));
  const row = (i: number) => info.first + i;
  const name = single ? spec.unit : spec.series[0]!.name;
  const values = Array.from({ length: hi - lo + 1 }, (_, k) => counts[lo + k] ?? 0);
  return {
    kind: "column",
    title: single ? "Response time distribution" : `${spec.series[0]!.name} distribution`,
    categories: {
      ref: sheetRef(spec.name, 1, row(lo), 1, row(hi)),
      values: values.map((_, k) => rangeLabel(lo + k)),
    },
    series: [
      {
        name,
        ref: sheetRef(spec.name, info.column(name), row(lo), info.column(name), row(hi)),
        values,
        color: kit.accent,
      },
    ],
    format: countAxis(Math.max(...values)),
    gap: 18,
  };
}

/** Requests per status, from a table with a `statusColumn` and "Requests". */
export function statusChart(table: TableInfo, rows: { status: number; count: number }[]): Chart {
  const values = rows.map(({ count }) => count);
  const colors = rows.map(({ status }) => statusColor(status));
  return {
    kind: "column",
    title: "Status codes",
    categories: { ref: table.ref("Status"), values: rows.map(({ status }) => String(status)) },
    series: [
      {
        name: "Requests",
        ref: table.ref("Requests"),
        values,
        color: colors[0] ?? statusColor(200),
        pointColors: colors,
      },
    ],
    format: countAxis(Math.max(0, ...values)),
    gap: 40,
  };
}
