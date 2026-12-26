/** The first sheet of a report: a header, cards of figures, charts, ranked lists and contents. */
import { methodTone } from "../logs/tones";
import { formatFullDate, formatNow } from "../preferences/dates";
import type { Chart } from "./chart";
import {
  CANVAS,
  FAINT,
  INK,
  type Kit,
  LINE,
  MONO,
  MUTED,
  SECONDARY,
  TAG,
  TEXT,
  TONE,
  type Tone,
} from "./kit";
import {
  type Book,
  cellRef,
  type Edge,
  type Link,
  type PlacedChart,
  rangeRef,
  type Row,
  type Rule,
  type Run,
  sheetRef,
  type Style,
} from "./xlsx";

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
