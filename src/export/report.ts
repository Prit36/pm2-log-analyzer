/**
 * The report design shared by every export: palette, number and date formats, a dashboard
 * sheet (header, KPI card, charts, ranked lists, contents) and the data sheet recipes.
 */
import type { LogKind } from "../logs/kind";
import type { LogFile } from "../logs/logFile";
import { methodTone, statusTone, type TagTone } from "../logs/tones";
import { appStore } from "../store/appStore";
import { preferencesStore } from "../preferences/preferences";
import { formatFullDate, formatNow } from "../preferences/dates";
import { decimal, formatBytes, formatNum, plural } from "../preferences/numbers";
import { binStartMs, LATENCY_BIN_COUNT, LATENCY_BIN_EDGES_MS } from "../logs/latencyBins";
import { DAY_MS, defaultGranularity, fillGaps, HOUR_MS } from "../preferences/timeBuckets";
import type { Chart, ChartSeries } from "./chart";
import {
  buildXlsx,
  cellRef,
  downloadXlsx,
  excelTime,
  MAX_ROWS,
  rangeRef,
  sheetRef,
  type Book,
  type BookDesign,
  type Column,
  type Edge,
  type Link,
  type PlacedChart,
  type Row,
  type Rule,
  type Run,
  type Style,
  type Total,
} from "./xlsx";

// ── Palette ─────────────────────────────────────────────────────────────────

const FONT = "Calibri";
export const MONO = "Consolas";
const FONT_SIZE = 10;

/** The modes' colors, as the dashboards draw them. */
const ACCENT: Record<LogKind, string> = { pm2: "257DE0", mongo: "059669", nginx: "6A4CE2" };
const KIND_NAME: Record<LogKind, string> = { pm2: "PM2", mongo: "MongoDB", nginx: "Nginx" };

export const INK = "0F172A";
const TEXT = "1E293B";
const SECONDARY = "475569";
export const MUTED = "64748B";
const FAINT = "94A3B8";
const LINE = "E2E8F0";
const RULE = "CBD5E1";
const CANVAS = "F5F7FA";
const HEAD_FILL = "F1F5F9";
/** Chart colors for errors and for the slowest percentile. */
export const ERROR = "DC3C3D";
export const WARN = "F2A600";

/** Text colors for good, warning and bad figures. */
const TONE = { good: "059669", warn: "D97706", bad: "E11D48" } as const;
type Tone = keyof typeof TONE | "accent";

/** The app's tag colors: soft fill, strong text. */
export const TAG = {
  slate: ["F1F5F9", "475569"],
  sky: ["F0F9FF", "0369A1"],
  emerald: ["ECFDF5", "047857"],
  amber: ["FFFBEB", "B45309"],
  rose: ["FFF1F2", "BE123C"],
  violet: ["F5F3FF", "6D28D9"],
  indigo: ["EEF2FF", "4338CA"],
  teal: ["F0FDFA", "0F766E"],
} as const satisfies Record<TagTone, [fill: string, text: string]>;

/** Bars of 2xx, 3xx, 4xx and 5xx responses. */
function statusColor(status: number): string {
  return (
    (["94A3B8", "94A3B8", "10B981", "0EA5E9", "F59E0B", "F43F5E"] as const)[
      Math.floor(status / 100)
    ] ?? FAINT
  );
}

/** `color` moved `amount` (0–1) of the way to white. */
function tint(color: string, amount: number): string {
  let out = "";
  for (let i = 0; i < 6; i += 2) {
    const channel = Number.parseInt(color.slice(i, i + 2), 16);
    out += Math.round(channel + (255 - channel) * amount)
      .toString(16)
      .padStart(2, "0");
  }
  return out.toUpperCase();
}

// ── Formats ─────────────────────────────────────────────────────────────────

const DATE_CODES = {
  monthDay: ["mmm d, yyyy", "mmm d"],
  dayMonth: ["d mmm yyyy", "d mmm"],
  dmy: ['dd"/"mm"/"yyyy', 'dd"/"mm'],
  mdy: ['mm"/"dd"/"yyyy', 'mm"/"dd'],
  dots: ['dd"."mm"."yyyy', 'dd"."mm"."'],
  iso: ['yyyy"-"mm"-"dd', 'mm"-"dd'],
} as const;

/** The format code that writes dates as this browser's locale does. */
function localeCode(options: Intl.DateTimeFormatOptions): string {
  const parts = new Intl.DateTimeFormat(undefined, { ...options, timeZone: "UTC" }).formatToParts(
    Date.UTC(2026, 0, 5),
  );
  return parts
    .map(({ type, value }) => {
      if (type === "day") return value.length > 1 ? "dd" : "d";
      if (type === "month") {
        if (!/^\d+$/.test(value)) return options.month === "long" ? "mmmm" : "mmm";
        return value.length > 1 ? "mm" : "m";
      }
      if (type === "year") return value.length > 2 ? "yyyy" : "yy";
      if (type === "weekday") return "ddd";
      return value ? `"${value.replaceAll('"', "")}"` : "";
    })
    .join("");
}

/** Number formats in the units and date style the app's preferences pick. */
function formats() {
  const { latency, dateFormat, clock } = preferencesStore.getState();
  const [date, day] =
    dateFormat === "system"
      ? [localeCode({}), localeCode({ month: "short", day: "numeric" })]
      : DATE_CODES[dateFormat];
  const time = clock === "12" ? "h:mm AM/PM" : "hh:mm";
  return {
    count: "#,##0",
    decimal: "#,##0.0",
    percent: '[=0]0%;[<0.0005]"<0.1%";0.0%',
    /** Milliseconds, as seconds from one second on unless the preferences ask for ms. */
    ms: latency === "ms" ? '[<10]0.0"ms";#,##0"ms"' : '[<10]0.0"ms";[<1000]#,##0"ms";#,##0.00,"s"',
    msAxis: latency === "ms" ? '#,##0"ms"' : '[<1000]#,##0"ms";#,##0.0,"s"',
    /** A duration stored in days, as "4.2s", "21m 54s" or "1h 48m". */
    duration: '[<0.000694444444444444][s].0"s";[<0.0416666666666667][m]"m "ss"s";[h]"h "mm"m"',
    bytes: '[<1000000]#,##0.0," KB";[<1000000000]#,##0.0,," MB";#,##0.00,,," GB"',
    ratio: '#,##0.0"×"',
    /** Counts in a heatmap's narrow cells. */
    compact: '[>=1000000]0.0,,"M";[>=1000]0.0,"K";0',
    date,
    day,
    dateTime: `${date} ${time}`,
    time,
    weekday: "ddd",
    /** An hour of the day, stored as a fraction of one. */
    hour: clock === "12" ? "h AM/PM" : "hh:mm",
    /** Narrow enough to stand under every hour of a day. */
    shortHour: clock === "12" ? "h AM/PM" : "hh",
  };
}

/** One unit for a whole count axis, picked from its largest value (never "50K" beside "1M"). */
export function countAxis(max: number): string {
  if (max >= 2_000_000) return '#,##0.0,,"M";;0';
  if (max >= 20_000) return '#,##0,"K";;0';
  return "#,##0";
}

export function bytesAxis(max: number): string {
  if (max >= 2e9) return '#,##0.0,,," GB";;0';
  if (max >= 2e6) return '#,##0,," MB";;0';
  return '#,##0," KB";;0';
}

// Digits nobody can see are cut: they hardly compress, and made up a quarter of a large workbook.

/** Milliseconds as a duration in days, for the duration format, to the nearest millisecond. */
export const days = (ms: number) => Math.round(ms / 0.864) / 1e8;

export const ratio = (part: number, total: number) =>
  total > 0 ? Math.round((part / total) * 1e9) / 1e9 : 0;

/** Milliseconds to the nearest microsecond. */
const micros = (ms: number | null | undefined) => (ms ? Math.round(ms * 1000) / 1000 : ms);

// ── Workbook ────────────────────────────────────────────────────────────────

function design(kind: LogKind, title: string, subject: string): BookDesign {
  const accent = ACCENT[kind];
  const others = (Object.keys(ACCENT) as LogKind[])
    .filter((other) => other !== kind)
    .map((other) => ACCENT[other]);
  return {
    title,
    subject,
    creator: "Log Analyzer",
    font: { name: FONT, size: FONT_SIZE, color: TEXT },
    theme: {
      dark: [INK, "334155"],
      light: ["FFFFFF", HEAD_FILL],
      accents: [accent, ERROR, WARN, MUTED, ...others],
      link: accent,
    },
    table: {
      name: "Log Analyzer",
      whole: { border: { bottom: { color: RULE }, horizontal: { color: "EEF0F3" } } },
      header: {
        bold: true,
        color: SECONDARY,
        fill: HEAD_FILL,
        border: { bottom: { color: RULE } },
      },
      total: { bold: true, border: { top: { color: FAINT } } },
    },
    chart: { font: FONT, ink: INK, muted: MUTED, axis: RULE, grid: "EEF0F3", border: LINE },
    footer: `&L&8&K${MUTED}${KIND_NAME[kind]} report · &A&R&8&K${MUTED}Page &P of &N`,
  };
}

let isExporting = false;

type ReportInfo = {
  title: string;
  subject: string;
  /** The start of the file's name, which ends with the time. */
  fileName: string;
  /** Said once the file is saved. */
  done?: string;
};

/** Builds a workbook, saves it and says so. */
export async function saveWorkbook(
  kind: LogKind,
  { title, subject, fileName, done = "Excel report downloaded" }: ReportInfo,
  build: (kit: Kit) => Promise<void>,
): Promise<void> {
  if (isExporting) return;
  isExporting = true;
  const { showToast } = appStore.getState();
  try {
    const blob = await buildXlsx(design(kind, title, subject), (book) =>
      build(createKit(book, kind)),
    );
    downloadXlsx(blob, `${fileName}-${fileStamp()}.xlsx`);
    showToast(done);
  } catch (error) {
    console.error(error);
    showToast("Excel export failed");
  } finally {
    isExporting = false;
  }
}

/** Saves the report on the loaded logs of a kind. */
export function saveReport(
  kind: LogKind,
  fileName: string,
  files: LogFile[],
  build: (kit: Kit, from: SourceInfo) => Promise<void>,
): Promise<void> {
  const from = sourceInfo(files);
  const title = `${KIND_NAME[kind]} report · ${from.title}`;
  return saveWorkbook(kind, { title, subject: from.title, fileName }, (kit) => build(kit, from));
}

export const nothingToExport = () => appStore.getState().showToast("Nothing to export yet");

export type SourceInfo = { title: string; meta: string[] };

/** What was loaded: a file name, a count of files, or pasted lines, and its size. */
export function sourceInfo(files: LogFile[]): SourceInfo {
  const size = files.reduce((sum, file) => sum + file.size, 0);
  const title =
    files.length === 0
      ? "Pasted lines"
      : files.length === 1
        ? files[0]!.name
        : plural(files.length, "log file");
  return { title, meta: size > 0 ? [formatBytes(size)] : [] };
}

/** The time as "2026-12-21-1405". */
function fileStamp(): string {
  const now = new Date();
  const local = new Date(now.getTime() - now.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16).replace("T", "-").replace(":", "");
}

/** A name safe in a file name. */
export function slug(text: string, max = 60): string {
  return (
    text
      .replace(/[^A-Za-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, max) || "root"
  );
}

export type Kit = ReturnType<typeof createKit>;

function createKit(book: Book, kind: LogKind) {
  const accent = ACCENT[kind];
  const f = formats();
  const base: Style = { valign: "center" };
  const style = (s: Style) => book.style({ ...base, ...s });
  const tones = {
    good: book.dxf({ color: TONE.good }),
    warn: book.dxf({ color: TONE.warn }),
    bad: book.dxf({ color: TONE.bad, bold: true }),
    badPlain: book.dxf({ color: TONE.bad }),
  };
  return {
    book,
    kind,
    accent,
    /** Data bars behind numbers: light enough to read the figure on. */
    bar: tint(accent, 0.62),
    f,
    style,
    tones,
    tag: (tone: TagTone, mono = false) =>
      style({
        fill: TAG[tone][0],
        color: TAG[tone][1],
        bold: true,
        size: 9,
        align: "center",
        font: mono ? MONO : FONT,
      }),
    toneColor: (tone: Tone | undefined) => (tone === "accent" ? accent : tone ? TONE[tone] : INK),
  };
}

// ── Layout grid ─────────────────────────────────────────────────────────────

type GridCell = { value: string | number | null; style: Style; formula?: string; runs?: Run[] };

function mergeStyle(old: Style | undefined, patch: Style): Style {
  return { ...old, ...patch, border: { ...old?.border, ...patch.border } };
}

/** Cells placed by row and column, styled as objects until written. */
class Grid {
  private readonly cells = new Map<number, GridCell>();
  private readonly heights = new Map<number, number>();
  readonly merges: string[] = [];
  readonly links: Link[] = [];
  readonly charts: PlacedChart[] = [];
  readonly rules: Rule[] = [];
  last = 0;

  constructor(private readonly base: Style) {}

  private key(row: number, column: number) {
    this.last = Math.max(this.last, row);
    return row * 16_384 + column;
  }

  height(row: number, pt: number) {
    this.last = Math.max(this.last, row);
    this.heights.set(row, pt);
  }

  put(
    row: number,
    column: number,
    value: string | number | null,
    style: Style = {},
    extra: { formula?: string; runs?: Run[] } = {},
  ) {
    const key = this.key(row, column);
    const old = this.cells.get(key);
    this.cells.set(key, { value, style: mergeStyle(old?.style, style), ...extra });
  }

  /** Lays `style` over every cell of the rectangle. */
  paint(row: number, column: number, toRow: number, toColumn: number, style: Style) {
    for (let r = row; r <= toRow; r++)
      for (let c = column; c <= toColumn; c++) {
        const key = this.key(r, c);
        const old = this.cells.get(key);
        this.cells.set(key, {
          ...old,
          value: old?.value ?? null,
          style: mergeStyle(old?.style, style),
        });
      }
  }

  /** Draws the rectangle's edges. */
  outline(row: number, column: number, toRow: number, toColumn: number, edge: Edge) {
    this.paint(row, column, row, toColumn, { border: { top: edge } });
    this.paint(toRow, column, toRow, toColumn, { border: { bottom: edge } });
    this.paint(row, column, toRow, column, { border: { left: edge } });
    this.paint(row, toColumn, toRow, toColumn, { border: { right: edge } });
  }

  merge(row: number, column: number, toRow: number, toColumn: number) {
    if (row !== toRow || column !== toColumn)
      this.merges.push(rangeRef(column, row, toColumn, toRow));
  }

  rows(book: Book): Row[] {
    const rows: Row[] = [];
    for (let r = 1; r <= this.last; r++) {
      const cells: Row["cells"] = [];
      for (const [key, cell] of this.cells) {
        if (Math.floor(key / 16_384) !== r) continue;
        const column = key % 16_384;
        cells[column - 1] = {
          value: cell.value,
          // Readers ignore an indent on cells without an alignment.
          style: book.style({
            ...this.base,
            ...(cell.style.indent ? { align: "left" as const } : {}),
            ...cell.style,
          }),
          ...(cell.formula ? { formula: cell.formula } : {}),
          ...(cell.runs ? { runs: cell.runs } : {}),
        };
      }
      for (let c = 0; c < cells.length; c++) cells[c] ??= null;
      const height = this.heights.get(r);
      rows.push(height ? { height, cells } : { cells });
    }
    return rows;
  }
}

// ── Overview sheet ──────────────────────────────────────────────────────────

/** The dashboard's grid: a narrow gutter, 30 equal columns, which split into two charts, three lists or two to four figures, and another gutter. */
const COLUMNS = 30;
const COLUMN_WIDTH = 5;
/** Calibri 10's digits are 6 px wide. */
const COLUMN_PX = COLUMN_WIDTH * 6;
const FIRST = 2;
const LAST = FIRST + COLUMNS - 1;
const CARD_EDGE: Edge = { color: LINE };
const CHART_ROWS = 15;

export type Kpi = {
  label: string;
  value: number | string;
  /** Number format of a numeric value. */
  format?: string;
  detail?: string;
  tone?: Tone | undefined;
  /** A range of another sheet whose values draw a line under the figure. */
  trend?: string | undefined;
};

type Lead = Kpi & { aside?: string };

export type RankedItem = {
  /** Text, or pieces with their own fonts, such as a method beside a path. */
  label: string | Run[];
  value: number;
  /** A place in the workbook the row opens, such as the item's table row. */
  link?: string;
};

export type RankedList = { title: string; format: string; items: RankedItem[] };

/** A label and its value, in a card of three columns. */
export type Fact = {
  label: string;
  value: number | string;
  format?: string;
  tone?: Tone | undefined;
};

type Overview = {
  kicker: string;
  /** Text, or pieces with their own colors, such as a method and a path. */
  title: string | Run[];
  meta: string[];
  /** Active filters, each as "Name value". */
  filters: string[];
  lead: Lead;
  kpis: Kpi[];
  charts: Chart[];
  /** Three to a row. */
  lists: RankedList[];
  /** Up to three columns of facts. */
  facts?: { title: string; columns: Fact[][] };
  contents: { sheet: string; detail: string }[];
};

/** Text with a bold method in its tag color before a path. */
export function methodRuns(method: string, path: string): Run[] {
  return [
    { text: method, bold: true, color: TAG[methodTone(method)][1], size: 9, font: MONO },
    { text: `  ${path}`, font: MONO, size: 9, color: TEXT },
  ];
}

const plainText = (label: string | Run[]) =>
  typeof label === "string" ? label : label.map(({ text }) => text).join("");

function kpiCard(grid: Grid, kit: Kit, top: number, lead: Lead, kpis: Kpi[]): number {
  const bands = kpis.length > 3 ? 2 : 1;
  const height = bands * 4;
  const leadLast = FIRST + 5;
  const right = LAST;
  for (let band = 0; band < bands; band++) {
    const row = top + band * 4;
    grid.height(row, 18);
    grid.height(row + 1, 26);
    grid.height(row + 2, 15);
    grid.height(row + 3, 24);
  }
  grid.paint(top, FIRST, top + height - 1, right, { fill: "FFFFFF" });
  grid.outline(top, FIRST, top + height - 1, right, CARD_EDGE);

  // Lead tile: label, figure, detail and its trend.
  const label: Style = { size: 9, bold: true, color: MUTED, valign: "bottom", indent: 1 };
  const detail: Style = { size: 9, color: MUTED, valign: "top", indent: 1 };
  const figure = (kpi: Kpi, size: number): Style => ({
    size,
    bold: true,
    color: kit.toneColor(kpi.tone),
    valign: "center",
    align: "left",
    indent: 1,
    ...(kpi.format ? { numFmt: kpi.format } : {}),
  });
  grid.outline(top, FIRST, top + height - 1, leadLast, CARD_EDGE);
  // Merged cells clip their text, so nothing runs into the next tile.
  grid.put(top, FIRST, lead.label, label);
  grid.merge(top, FIRST, top, FIRST + 2);
  if (lead.aside) {
    grid.put(top, FIRST + 3, lead.aside, { ...label, bold: false, align: "right", indent: 1 });
    grid.merge(top, FIRST + 3, top, leadLast);
  }
  const valueRows = bands === 2 ? 2 : 1;
  grid.put(top + 1, FIRST, lead.value, figure(lead, 24));
  grid.merge(top + 1, FIRST, top + valueRows, leadLast);
  if (lead.detail) grid.put(top + 1 + valueRows, FIRST, lead.detail, detail);
  grid.merge(top + 1 + valueRows, FIRST, top + 1 + valueRows, leadLast);
  const trendTop = top + 2 + valueRows;
  const trend = (kpi: Kpi, row: number, column: number, toRow: number, toColumn: number) => {
    if (!kpi.trend) return;
    const color = kit.toneColor(kpi.tone ?? "accent");
    grid.charts.push({
      chart: { trend: kpi.trend, title: `${kpi.label} trend`, color },
      from: { column, row, dx: 8, dy: 3 },
      to: { column: toColumn, row: toRow, dx: COLUMN_PX - 8, dy: 24 },
    });
  };
  trend(lead, trendTop, FIRST, top + height - 1, leadLast);

  // The other figures, in one or two bands of equal tiles.
  const perBand = Math.ceil(kpis.length / bands);
  kpis.forEach((kpi, i) => {
    const band = Math.floor(i / perBand);
    const inBand = Math.min(perBand, kpis.length - band * perBand);
    const width = (right - leadLast) / inBand;
    const column = leadLast + 1 + Math.round((i % perBand) * width);
    const end = leadLast + Math.round(((i % perBand) + 1) * width);
    const row = top + band * 4;
    grid.outline(row, column, row + 3, end, CARD_EDGE);
    grid.put(row, column, kpi.label, label);
    grid.put(row + 1, column, kpi.value, figure(kpi, 17));
    if (kpi.detail) grid.put(row + 2, column, kpi.detail, detail);
    for (let r = row; r < row + 3; r++) grid.merge(r, column, r, end);
    trend(kpi, row + 3, column, row + 3, end);
  });
  return height;
}

/** Two charts per row, or one across the page; edges sit on column borders where they can. */
function placeCharts(grid: Grid, top: number, charts: Chart[]): number {
  const middle = FIRST + COLUMNS / 2;
  const gap = 5;
  let row = top;
  for (let i = 0; i < charts.length; i += 2) {
    const pair = charts.slice(i, i + 2);
    const bottom = row + CHART_ROWS;
    if (pair.length === 1)
      grid.charts.push({
        chart: pair[0]!,
        from: { column: FIRST, row },
        to: { column: LAST + 1, row: bottom },
      });
    else {
      grid.charts.push({
        chart: pair[0]!,
        from: { column: FIRST, row },
        to: { column: middle - 1, row: bottom, dx: COLUMN_PX - gap },
      });
      grid.charts.push({
        chart: pair[1]!,
        from: { column: middle, row, dx: gap },
        to: { column: LAST + 1, row: bottom },
      });
    }
    for (let r = row; r < bottom; r++) grid.height(r, 16);
    grid.height(bottom, 12);
    row = bottom + 1;
  }
  return row - top;
}

/** `format` with an arrow after the figure, where it opens a row. */
function linkFormat(format: string, linked: boolean): string {
  return format
    .split(";")
    .map((section) => `${section}${linked ? '"  ›  "' : '"  "'}`)
    .join(";");
}

function rankedLists(grid: Grid, kit: Kit, top: number, lists: RankedList[]): number {
  const span = COLUMNS / 3;
  const rows = Math.max(...lists.map((list) => Math.max(1, list.items.length)));
  grid.height(top, 24);
  for (let r = 1; r <= rows; r++) grid.height(top + r, 17);
  grid.height(top + rows + 1, 8);
  lists.forEach((list, i) => {
    const column = FIRST + i * span;
    const end = column + span - 1;
    const valueColumn = end - 2;
    const bottom = top + rows + 1;
    grid.paint(top, column, bottom, end, { fill: "FFFFFF" });
    grid.outline(top, column, bottom, end, CARD_EDGE);
    grid.put(top, column, list.title, { bold: true, size: 10.5, color: INK, indent: 1 });
    if (list.items.length === 0) grid.put(top + 1, column, "None", { color: FAINT, indent: 1 });
    list.items.forEach((item, k) => {
      const row = top + 1 + k;
      const text = plainText(item.label);
      // The figure carries the link: LibreOffice draws linked text blue and underlined.
      if (typeof item.label === "string")
        grid.put(row, column, item.label, { color: TEXT, indent: 1 });
      else grid.put(row, column, text, { indent: 1 }, { runs: item.label });
      grid.put(row, valueColumn, item.value, {
        numFmt: linkFormat(list.format, item.link !== undefined),
        align: "right",
        color: INK,
      });
      grid.merge(row, valueColumn, row, end);
      if (item.link)
        grid.links.push({ ref: cellRef(valueColumn, row), to: item.link, tip: `Open ${text}` });
    });
    if (list.items.length > 0)
      grid.rules.push({
        type: "bar",
        ref: rangeRef(valueColumn, top + 1, valueColumn, top + list.items.length),
        color: kit.bar,
      });
  });
  return rows + 2;
}

/** An empty card over the whole width, with a title and room for `rows` lines. */
function listCard(grid: Grid, top: number, rows: number, title: string): void {
  const bottom = top + rows + 1;
  grid.height(top, 24);
  for (let row = top + 1; row < bottom; row++) grid.height(row, 18);
  grid.height(bottom, 8);
  grid.paint(top, FIRST, bottom, LAST, { fill: "FFFFFF" });
  grid.outline(top, FIRST, bottom, LAST, CARD_EDGE);
  grid.put(top, FIRST, title, { bold: true, size: 10.5, color: INK, indent: 1 });
}

function factsCard(
  grid: Grid,
  kit: Kit,
  top: number,
  facts: NonNullable<Overview["facts"]>,
): number {
  const span = COLUMNS / 3;
  const columns = facts.columns.filter((column) => column.length > 0);
  const rows = Math.max(...columns.map((column) => column.length));
  listCard(grid, top, rows, facts.title);
  columns.forEach((list, c) =>
    list.forEach((fact, i) => {
      const row = top + 1 + i;
      const column = FIRST + c * span;
      grid.put(row, column, fact.label, { color: MUTED, size: 9.5, indent: 1 });
      grid.merge(row, column, row, column + 4);
      grid.put(row, column + 5, fact.value, {
        bold: true,
        color: kit.toneColor(fact.tone),
        align: "right",
        indent: 1,
        ...(fact.format ? { numFmt: fact.format } : {}),
      });
      grid.merge(row, column + 5, row, column + span - 1);
    }),
  );
  return rows + 2;
}

function contents(grid: Grid, kit: Kit, top: number, sheets: Overview["contents"]): number {
  const span = COLUMNS / 3;
  const rows = Math.ceil(sheets.length / 3);
  listCard(grid, top, rows, "Sheets");
  sheets.forEach(({ sheet, detail }, i) => {
    const row = top + 1 + (i % rows);
    const column = FIRST + Math.floor(i / rows) * span;
    grid.put(row, column, sheet, { color: kit.accent, bold: true, indent: 1 });
    grid.put(row, column + 5, detail, { color: MUTED, size: 9 });
    grid.links.push({ ref: cellRef(column, row), to: sheetRef(sheet, 1, 1), tip: `Open ${sheet}` });
  });
  return rows + 2;
}

export async function overviewSheet(kit: Kit, overview: Overview): Promise<void> {
  const grid = new Grid({ fill: CANVAS, valign: "center" });
  let row = 1;
  grid.height(row++, 14);
  grid.put(row, FIRST, overview.kicker, { bold: true, size: 9, color: kit.accent });
  grid.height(row++, 16);
  const title = overview.title;
  grid.put(
    row,
    FIRST,
    plainText(title),
    { bold: true, size: 20, color: INK },
    typeof title === "string" ? {} : { runs: title },
  );
  grid.height(row++, 32);
  grid.put(row, FIRST, overview.meta.join("   ·   "), { size: 9.5, color: MUTED });
  grid.height(row++, 17);
  if (overview.filters.length > 0) {
    const runs: Run[] = [
      { text: "Filtered  ", bold: true, color: TONE.warn, size: 9.5 },
      { text: overview.filters.join("   ·   "), color: SECONDARY, size: 9.5 },
    ];
    grid.put(row, FIRST, plainText(runs), {}, { runs });
    grid.height(row++, 17);
  }
  grid.height(row++, 12);
  row += kpiCard(grid, kit, row, overview.lead, overview.kpis);
  grid.height(row++, 14);
  row += placeCharts(grid, row, overview.charts);
  for (let i = 0; i < overview.lists.length; i += 3) {
    row += rankedLists(grid, kit, row, overview.lists.slice(i, i + 3));
    grid.height(row++, 14);
  }
  if (overview.facts && overview.facts.columns.some((column) => column.length > 0)) {
    row += factsCard(grid, kit, row, overview.facts);
    grid.height(row++, 14);
  }
  row += contents(grid, kit, row, overview.contents);
  grid.height(row, 20);

  const widths = [2.5, ...Array<number>(COLUMNS).fill(COLUMN_WIDTH), 2.5];
  await kit.book.sheet({
    name: "Overview",
    first: true,
    tab: kit.accent,
    widths,
    canvas: kit.style({ fill: CANVAS }),
    rowHeight: 16,
    head: grid.rows(kit.book),
    merges: grid.merges,
    links: grid.links,
    rules: grid.rules,
    onePage: true,
    charts: grid.charts,
  });
}

// ── Data sheets ─────────────────────────────────────────────────────────────

/** Rows above a data sheet's table: title, meta, a gap; the header is the next. */
const HEADER_ROW = 4;
export const FIRST_ROW = HEADER_ROW + 1;
/** Excel's row limit, less the rows around a table. */
export const MAX_TABLE_ROWS = MAX_ROWS - HEADER_ROW - 1;

type FieldTotal =
  | "label"
  | "sum"
  | {
      /** `column("Errors")` names a column of the table, as `Endpoints[Errors]`. */
      formula: (column: (name: string) => string) => string;
      value: (sum: (name: string) => number) => number;
    };

type FieldBase = {
  name: string;
  width: number;
  total?: FieldTotal;
  /**
   * In-cell bars, or text colored as errors (any), as a warning (any), as a rate (≥ 1 %,
   * ≥ 5 %) or as a response time (≥ 1 s, ≥ 3 s).
   */
  look?: "bar" | "errors" | "flag" | "rate" | "latency";
};

export type NumberField<R> = FieldBase & {
  kind: "number";
  format?: string | number;
  value: (row: R) => number | null | undefined;
  style?: Style;
};

/** A table column: its header, width and cells, with totals and highlights. */
export type Field<R> =
  | NumberField<R>
  | (FieldBase & { kind: "text"; mono?: boolean; value: (row: R) => string; style?: Style })
  | (FieldBase & {
      kind: "choice";
      value: (row: R) => string;
      tone: (row: R) => TagTone;
      mono?: boolean;
    });

/** The columns that name an endpoint. */
export function endpointColumns<R extends { method: string; path: string }>(
  total?: "label",
): Field<R>[] {
  return [
    {
      name: "Method",
      width: 10,
      kind: "choice",
      value: (r) => r.method,
      tone: (r) => methodTone(r.method),
      mono: true,
      ...(total ? { total } : {}),
    },
    { name: "Endpoint", width: 60, kind: "text", mono: true, value: (r) => r.path },
  ];
}

export function statusColumn<R extends { status: number }>(): Field<R> {
  return {
    name: "Status",
    width: 9,
    kind: "choice",
    value: (r) => String(r.status),
    tone: (r) => statusTone(r.status),
    mono: true,
    total: "label",
  };
}

export type TableInfo = {
  sheet: string;
  first: number;
  last: number;
  rows: number;
  /** 1-based column of a field. */
  column: (name: string) => number;
  /** `'Sheet'!$C$5:$C$90` for a field's cells. */
  ref: (name: string) => string;
};

function fieldStyle<R>(field: Field<R>): Style {
  if (field.kind === "number")
    return {
      align: "right",
      ...(field.format === undefined ? {} : { numFmt: field.format }),
      ...field.style,
    };
  if (field.kind === "text")
    return field.mono ? { font: MONO, size: 9, ...field.style } : { ...field.style };
  return {};
}

export async function tableSheet<R>(
  kit: Kit,
  spec: {
    name: string;
    title: string;
    meta: string[];
    table: string;
    fields: Field<R>[];
    rows: R[];
    /** Columns kept in view when scrolling sideways. */
    freeze?: number;
    tab?: string;
  },
): Promise<TableInfo> {
  const { fields, table } = spec;
  const rows = spec.rows.length > MAX_TABLE_ROWS ? spec.rows.slice(0, MAX_TABLE_ROWS) : spec.rows;
  const meta =
    rows.length < spec.rows.length
      ? [
          ...spec.meta,
          `first ${formatNum(rows.length)} of ${formatNum(spec.rows.length)} rows (Excel's limit)`,
        ]
      : spec.meta;
  const first = FIRST_ROW;
  const last = first + Math.max(1, rows.length) - 1;
  const index = new Map(fields.map((field, i) => [field.name, i + 1]));
  const column = (name: string) => index.get(name)!;
  const totals = fields.some((field) => field.total);
  // Text right after a number needs a gap, or the two read as one.
  const styles = fields.map((field, i): Style => {
    const style = fieldStyle(field);
    const before = fields[i - 1];
    const left = field.kind !== "choice" && (style.align ?? "left") === "left";
    const crowded = left && before && fieldStyle(before).align === "right";
    return crowded ? { ...style, align: "left", indent: 1 } : style;
  });
  const header = (field: Field<R>, i: number) =>
    kit.style({
      bold: true,
      size: 9,
      color: SECONDARY,
      fill: HEAD_FILL,
      wrap: true,
      border: { bottom: { color: RULE } },
      align: field.kind === "choice" ? "center" : (styles[i]!.align ?? "left"),
      ...(styles[i]!.indent ? { indent: 1 } : {}),
    });
  const columns = fields.map((field, i): Column<R> => {
    if (field.kind === "choice") {
      const { value, tone, mono } = field;
      return { kind: "choice", value, style: (row) => kit.tag(tone(row), mono) };
    }
    const style = kit.style(styles[i]!);
    if (field.kind === "text") return { kind: "text", style, value: field.value };
    const { value } = field;
    return {
      kind: "number",
      style,
      value: field.format === kit.f.ms ? (row) => micros(value(row)) : value,
    };
  });
  const tableColumn = (name: string) => `${table}[${name}]`;

  const rules: Rule[] = [];
  if (rows.length > 0)
    fields.forEach((field, i) => {
      const ref = rangeRef(i + 1, first, i + 1, last);
      if (field.look === "bar") rules.push({ type: "bar", ref, color: kit.bar });
      if (field.look === "errors")
        rules.push({
          type: "cell",
          ref,
          operator: "greaterThan",
          value: 0,
          dxf: kit.tones.badPlain,
        });
      if (field.look === "flag")
        rules.push({ type: "cell", ref, operator: "greaterThan", value: 0, dxf: kit.tones.warn });
      if (field.look === "rate")
        rules.push(
          { type: "cell", ref, operator: "greaterThanOrEqual", value: 0.05, dxf: kit.tones.bad },
          { type: "cell", ref, operator: "greaterThanOrEqual", value: 0.01, dxf: kit.tones.warn },
        );
      if (field.look === "latency")
        rules.push(
          { type: "cell", ref, operator: "greaterThanOrEqual", value: 3000, dxf: kit.tones.bad },
          { type: "cell", ref, operator: "greaterThanOrEqual", value: 1000, dxf: kit.tones.warn },
        );
    });

  await kit.book.sheet({
    name: spec.name,
    ...(spec.tab ? { tab: spec.tab } : {}),
    widths: fields.map(({ width }) => width),
    rowHeight: 16,
    freeze: { rows: HEADER_ROW, columns: spec.freeze ?? 0 },
    printTitles: HEADER_ROW,
    head: [
      {
        height: 26,
        cells: [{ value: spec.title, style: kit.style({ bold: true, size: 15, color: INK }) }],
      },
      {
        height: 16,
        cells: [{ value: meta.join("   ·   "), style: kit.style({ size: 9.5, color: MUTED }) }],
      },
      { height: 8, cells: [] },
      {
        height: 30,
        cells: fields.map((field, i) => ({ value: field.name, style: header(field, i) })),
      },
      // A table keeps one blank row when there is no data.
      ...(rows.length === 0 ? [{ cells: [] }] : []),
    ],
    body: { rows, columns },
    ...(totals
      ? {
          foot: (sums: number[]) => {
            const sum = (name: string) => sums[column(name) - 1] ?? 0;
            return {
              height: 20,
              cells: fields.map((field, i) => {
                const style = kit.style({
                  ...styles[i]!,
                  bold: true,
                  border: { top: { color: FAINT } },
                });
                const total = field.total;
                if (!total) return { value: null, style };
                if (total === "label") return { value: "Total", style };
                if (total === "sum")
                  return {
                    value: sums[i] ?? 0,
                    style,
                    formula: `SUBTOTAL(109,${tableColumn(field.name)})`,
                  };
                return { value: total.value(sum), style, formula: total.formula(tableColumn) };
              }),
            };
          },
        }
      : {}),
    tables: [
      {
        name: table,
        row: HEADER_ROW,
        rowCount: rows.length,
        totals,
        columns: fields.map((field): { name: string; total?: Total } => {
          const total = field.total;
          if (!total) return { name: field.name };
          if (total === "label") return { name: field.name, total: { label: "Total" } };
          if (total === "sum") return { name: field.name, total: { sum: true } };
          return { name: field.name, total: { formula: total.formula(tableColumn) } };
        }),
      },
    ],
    rules,
  });
  return {
    sheet: spec.name,
    first,
    last,
    rows: rows.length,
    column,
    ref: (name) => sheetRef(spec.name, column(name), first, column(name), last),
  };
}

/** "Total" over a rate column: one sum over another, as the rows' filter leaves them. */
export function rateTotal(part: string, whole: string): FieldTotal {
  return {
    formula: (column) => `IFERROR(SUBTOTAL(109,${column(part)})/SUBTOTAL(109,${column(whole)}),0)`,
    value: (sum) => ratio(sum(part), sum(whole)),
  };
}

// ── Time ────────────────────────────────────────────────────────────────────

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

// ── Shared sheets ───────────────────────────────────────────────────────────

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

/** "Sep 5, 2026 – Sep 16, 2026", or one date; log times read as UTC. */
export function periodText(from: number, to: number): string {
  const start = formatFullDate(from);
  const end = formatFullDate(to);
  return start === end ? start : `${start} – ${end}`;
}

/** "Generated Dec 21, 2026, 14:05:09" in the computer's own time. */
export function generated(): string {
  return `Generated ${formatNow()}`;
}
