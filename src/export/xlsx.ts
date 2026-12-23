import XlsxWorker from "../workers/xlsxWorker.ts?worker";
import type { XlsxChoice, XlsxColumnSpec, XlsxOp, XlsxReply } from "../workers/xlsxWorker";
import { chartXml, trendXml, type Trend, type Chart, type ChartLook } from "./chart";

/** Characters a cell can hold; Excel refuses to open a file with longer ones. */
const MAX_CELL_CHARS = 32_767;
const ROWS_PER_BATCH = 4096;
/** Batches read before the page gets to handle input and paint (about 10 ms). */
const BATCHES_PER_TASK = 8;
/** Excel's last row. */
export const MAX_ROWS = 1_048_576;
const EMU_PER_PX = 9525;
/** Row height of sheets that set none, in points. */
const DEFAULT_ROW_PT = 16;
const NS_MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const NS_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const NS_PACKAGE = "http://schemas.openxmlformats.org/package/2006";
const NS_X14 = "http://schemas.microsoft.com/office/spreadsheetml/2009/9/main";
const NS_XM = "http://schemas.microsoft.com/office/excel/2006/main";
const NS_DRAWING = "http://schemas.openxmlformats.org/drawingml/2006";
const XML_HEADER = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

export type Edge = { color: string; style?: "thin" | "medium" | "hair" };

export type Style = {
  font?: string;
  size?: number;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  /** RRGGBB; defaults to the theme's text color. */
  color?: string;
  fill?: string;
  /** A format code, or the id of one of Excel's built-in formats (14 is the short date). */
  numFmt?: string | number;
  align?: "left" | "center" | "right";
  valign?: "top" | "center" | "bottom";
  wrap?: boolean;
  indent?: number;
  border?: { top?: Edge; bottom?: Edge; left?: Edge; right?: Edge };
};

/** Formatting that a rule or a table style lays over a cell's own. */
export type Dxf = {
  color?: string;
  bold?: boolean;
  fill?: string;
  border?: { top?: Edge; bottom?: Edge; horizontal?: Edge };
};

/** A piece of a cell's text with its own font. */
export type Run = { text: string; bold?: boolean; color?: string; size?: number; font?: string };

export type Cell = {
  value: string | number | null;
  style?: number;
  /** Formula whose last computed value is `value`. */
  formula?: string;
  /** Text in pieces with their own fonts; `value` is then ignored. */
  runs?: Run[];
};

export type Row = { height?: number; cells: (Cell | null)[] };

/** One column of a sheet's streamed rows; `style` is an id from `Book.style`. */
export type Column<R> =
  /** null, undefined and non-finite numbers leave the cell blank. */
  | { kind: "number"; style?: number; value: (row: R) => number | null | undefined }
  | { kind: "text"; style?: number; value: (row: R) => string }
  /** A few repeated values, each with its own style. */
  | { kind: "choice"; style: (value: string) => number; value: (row: R) => string };

export type Total =
  | { label: string }
  | { sum: true }
  /** A formula over the table's columns, such as `SUBTOTAL(109,T[Errors])/SUBTOTAL(109,T[Requests])`. */
  | { formula: string };

export type Table = {
  name: string;
  /** 1-based position of the header row and first column. */
  row: number;
  column?: number;
  rowCount: number;
  columns: { name: string; total?: Total }[];
  totals?: boolean;
};

export type Rule =
  /** Solid bars from the smallest value to the largest. */
  | { type: "bar"; ref: string; color: string }
  /** Colors from the smallest value to the largest, through the median with three. */
  | { type: "scale"; ref: string; colors: [string, string] | [string, string, string] }
  | {
      type: "cell";
      ref: string;
      operator: "greaterThan" | "greaterThanOrEqual" | "lessThan" | "equal" | "notEqual";
      value: number | string;
      dxf: number;
    };

/** A link to a place in the workbook, such as `'Endpoints'!B12`. */
export type Link = { ref: string; to: string; tip?: string };

/** A 1-based cell and an offset into it, in pixels. */
export type Anchor = { column: number; row: number; dx?: number; dy?: number };

export type PlacedChart = { chart: Chart | Trend; from: Anchor; to: Anchor };

export type Sheet<R> = {
  name: string;
  /** Shown as the first tab and opened with the workbook, though written after others. */
  first?: boolean;
  tab?: string;
  widths: number[];
  /** Shows the grid lines, which are hidden otherwise. */
  grid?: boolean;
  /** Style of every cell not written, such as a background fill. */
  canvas?: number;
  zoom?: number;
  /** In points. */
  rowHeight?: number;
  freeze?: { rows: number; columns: number };
  /** Rows written from row 1 down, before the streamed ones. */
  head: Row[];
  body?: { rows: R[]; columns: Column<R>[] };
  /** The row after the streamed ones, given the sum of each number column. */
  foot?: (sums: number[]) => Row;
  merges?: string[];
  tables?: Table[];
  rules?: Rule[];
  links?: Link[];
  charts?: PlacedChart[];
  /** Prints on one upright page instead of wide ones. */
  onePage?: boolean;
  /** Rows repeated at the top of every printed page. */
  printTitles?: number;
};

export type Book = {
  /** The worker cannot start while the page is busy, so await this before long work. */
  ready: Promise<unknown>;
  style: (style: Style) => number;
  dxf: (dxf: Dxf) => number;
  /** Await each sheet before adding the next. */
  sheet: <R>(sheet: Sheet<R>) => Promise<void>;
};

export type BookDesign = {
  title: string;
  subject: string;
  creator: string;
  /** The default font, which Excel measures column widths in. */
  font: { name: string; size: number; color: string };
  /** Theme colors: two darks, two lights and six accents, as a new chart would use them. */
  theme: { dark: [string, string]; light: [string, string]; accents: string[]; link: string };
  table: { name: string; whole: Dxf; header: Dxf; total: Dxf };
  chart: ChartLook;
  footer: string;
};

export function columnName(index: number): string {
  let name = "";
  for (let n = index; n > 0; n = Math.floor((n - 1) / 26))
    name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  return name;
}

/** `B12`, or `$B$12` for a reference that stays put. */
export function cellRef(column: number, row: number, fixed = false): string {
  return fixed ? `$${columnName(column)}$${row}` : `${columnName(column)}${row}`;
}

/** `B5:B90` */
export function rangeRef(column: number, row: number, toColumn: number, toRow: number): string {
  return `${cellRef(column, row)}:${cellRef(toColumn, toRow)}`;
}

/** `'Day × hour'!$C$5:$C$90`, a range of another sheet. */
export function sheetRef(
  sheet: string,
  column: number,
  row: number,
  toColumn = column,
  toRow = row,
): string {
  const quoted = `'${sheet.replaceAll("'", "''")}'`;
  const start = cellRef(column, row, true);
  return column === toColumn && row === toRow
    ? `${quoted}!${start}`
    : `${quoted}!${start}:${cellRef(toColumn, toRow, true)}`;
}

/** Days since 1899-12-30, as Excel stores times; log times read as UTC, so stay as logged. */
export function excelTime(epochMs: number): number {
  return epochMs / 86_400_000 + 25_569;
}

const XML_ENTITIES = new Map([
  ["&", "&amp;"],
  ["<", "&lt;"],
  [">", "&gt;"],
  ['"', "&quot;"],
]);

function escapeXml(text: string): string {
  return (
    text
      // oxlint-disable-next-line no-control-regex -- XML 1.0 forbids these characters.
      .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F￾￿]/g, "")
      .replace(/[&<>"]/g, (char) => XML_ENTITIES.get(char)!)
  );
}

const argb = (color: string) => `FF${color}`;

function textXml(text: string): string {
  const value = escapeXml(text.slice(0, MAX_CELL_CHARS));
  return /^\s|\s$/.test(value) ? `<t xml:space="preserve">${value}</t>` : `<t>${value}</t>`;
}

function runXml({ text, bold, color, size, font }: Run, base: BookDesign["font"]): string {
  const props =
    (bold ? "<b/>" : "") +
    `<sz val="${size ?? base.size}"/><color rgb="${argb(color ?? base.color)}"/><rFont val="${escapeXml(font ?? base.name)}"/>`;
  return `<r><rPr>${props}</rPr>${textXml(text)}</r>`;
}

function cellXml(cell: Cell | null, ref: string, font: BookDesign["font"]): string {
  if (!cell) return "";
  const open = `<c r="${ref}"${cell.style ? ` s="${cell.style}"` : ""}`;
  if (cell.runs)
    return `${open} t="inlineStr"><is>${cell.runs.map((run) => runXml(run, font)).join("")}</is></c>`;
  const { value } = cell;
  if (value === null) return `${open}/>`;
  if (cell.formula) {
    const formula = `<f>${escapeXml(cell.formula)}</f>`;
    return typeof value === "number"
      ? `${open}>${formula}<v>${value}</v></c>`
      : `${open} t="str">${formula}<v>${escapeXml(value)}</v></c>`;
  }
  if (typeof value === "number")
    return Number.isFinite(value) ? `${open}><v>${value}</v></c>` : `${open}/>`;
  return `${open} t="inlineStr"><is>${textXml(value)}</is></c>`;
}

function rowsXml(rows: Row[], firstRow: number, font: BookDesign["font"]): string {
  return rows
    .map((row, i) => {
      const number = firstRow + i;
      const height = row.height ? ` ht="${row.height}" customHeight="1"` : "";
      const cells = row.cells.map((cell, c) => cellXml(cell, cellRef(c + 1, number), font));
      return `<row r="${number}"${height}>${cells.join("")}</row>`;
    })
    .join("");
}

function viewXml(spec: Pick<Sheet<never>, "freeze" | "grid" | "zoom">, selected: boolean): string {
  let pane = "";
  if (spec.freeze && (spec.freeze.rows > 0 || spec.freeze.columns > 0)) {
    const { rows, columns } = spec.freeze;
    const active = rows > 0 && columns > 0 ? "bottomRight" : rows > 0 ? "bottomLeft" : "topRight";
    pane =
      `<pane${columns > 0 ? ` xSplit="${columns}"` : ""}${rows > 0 ? ` ySplit="${rows}"` : ""} topLeftCell="${cellRef(columns + 1, rows + 1)}" activePane="${active}" state="frozen"/>` +
      `<selection pane="${active}"/>`;
  }
  const zoom = spec.zoom ? ` zoomScale="${spec.zoom}" zoomScaleNormal="${spec.zoom}"` : "";
  return `<sheetViews><sheetView${spec.grid ? "" : ' showGridLines="0"'}${selected ? ' tabSelected="1"' : ""}${zoom} workbookViewId="0">${pane}</sheetView></sheetViews>`;
}

/** Excel needs at least one data row in a table, so an empty one keeps a blank row. */
function tableRef(table: Table, withTotals: boolean): string {
  const column = table.column ?? 1;
  const last = table.row + Math.max(1, table.rowCount) + (withTotals && table.totals ? 1 : 0);
  return rangeRef(column, table.row, column + table.columns.length - 1, last);
}

function tableXml(table: Table, id: number, style: string): string {
  const columns = table.columns.map(({ name, total }, i) => {
    let attributes = "";
    let formula = "";
    if (table.totals && total) {
      if ("label" in total) attributes = ` totalsRowLabel="${escapeXml(total.label)}"`;
      else if ("sum" in total) attributes = ' totalsRowFunction="sum"';
      else {
        attributes = ' totalsRowFunction="custom"';
        formula = `<totalsRowFormula>${escapeXml(total.formula)}</totalsRowFormula>`;
      }
    }
    return formula
      ? `<tableColumn id="${i + 1}" name="${escapeXml(name)}"${attributes}>${formula}</tableColumn>`
      : `<tableColumn id="${i + 1}" name="${escapeXml(name)}"${attributes}/>`;
  });
  const totals = table.totals ? ' totalsRowCount="1"' : ' totalsRowShown="0"';
  return `${XML_HEADER}<table xmlns="${NS_MAIN}" id="${id}" name="${table.name}" displayName="${table.name}" ref="${tableRef(table, true)}"${totals}><autoFilter ref="${tableRef(table, false)}"/><tableColumns count="${columns.length}">${columns.join("")}</tableColumns><tableStyleInfo name="${escapeXml(style)}" showFirstColumn="0" showLastColumn="0" showRowStripes="0" showColumnStripes="0"/></table>`;
}

function relationshipsXml(targets: { type: string; target: string }[]): string {
  const items = targets.map(
    ({ type, target }, i) => `<Relationship Id="rId${i + 1}" Type="${type}" Target="${target}"/>`,
  );
  return `${XML_HEADER}<Relationships xmlns="${NS_PACKAGE}/relationships">${items.join("")}</Relationships>`;
}

/** Charts over cell ranges; `edge` gives a column's or row's start in pixels. */
function drawingXml(
  charts: PlacedChart[],
  firstRelation: number,
  columnPx: (column: number) => number,
  rowPx: (row: number) => number,
): string {
  // Anchors are 0-based: a column or row and an offset into it, in EMU.
  const at = (tag: string, { column, row, dx = 0, dy = 0 }: Anchor) => {
    let c = column;
    let x = dx;
    while (x >= columnPx(c) && columnPx(c) > 0) x -= columnPx(c++);
    let r = row;
    let y = dy;
    while (y >= rowPx(r) && rowPx(r) > 0) y -= rowPx(r++);
    return `<xdr:${tag}><xdr:col>${c - 1}</xdr:col><xdr:colOff>${Math.round(x * EMU_PER_PX)}</xdr:colOff><xdr:row>${r - 1}</xdr:row><xdr:rowOff>${Math.round(y * EMU_PER_PX)}</xdr:rowOff></xdr:${tag}>`;
  };
  const anchors = charts.map(
    ({ chart, from, to }, i) =>
      `<xdr:twoCellAnchor>${at("from", from)}${at("to", to)}<xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="${i + 2}" name="${escapeXml(chart.title)}"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr><xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm><a:graphic><a:graphicData uri="${NS_DRAWING}/chart"><c:chart xmlns:c="${NS_DRAWING}/chart" r:id="rId${firstRelation + i}"/></a:graphicData></a:graphic></xdr:graphicFrame><xdr:clientData/></xdr:twoCellAnchor>`,
  );
  return `${XML_HEADER}<xdr:wsDr xmlns:xdr="${NS_DRAWING}/spreadsheetDrawing" xmlns:a="${NS_DRAWING}/main" xmlns:r="${NS_REL}">${anchors.join("")}</xdr:wsDr>`;
}

function themeXml({ font, theme }: BookDesign): string {
  const solid = '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>';
  const names = ["accent1", "accent2", "accent3", "accent4", "accent5", "accent6"];
  const colors = [
    ["dk1", theme.dark[0]],
    ["lt1", theme.light[0]],
    ["dk2", theme.dark[1]],
    ["lt2", theme.light[1]],
    ...names.map((name, i) => [name, theme.accents[i] ?? theme.dark[1]]),
    ["hlink", theme.link],
    ["folHlink", theme.link],
  ].map(([name, color]) => `<a:${name}><a:srgbClr val="${color}"/></a:${name}>`);
  const typeface = `<a:latin typeface="${escapeXml(font.name)}"/><a:ea typeface=""/><a:cs typeface=""/>`;
  const effect = "<a:effectStyle><a:effectLst/></a:effectStyle>";
  return `${XML_HEADER}<a:theme xmlns:a="${NS_DRAWING}/main" name="Log Analyzer"><a:themeElements><a:clrScheme name="Log Analyzer">${colors.join("")}</a:clrScheme><a:fontScheme name="Log Analyzer"><a:majorFont>${typeface}</a:majorFont><a:minorFont>${typeface}</a:minorFont></a:fontScheme><a:fmtScheme name="Office"><a:fillStyleLst>${solid.repeat(3)}</a:fillStyleLst><a:lnStyleLst>${`<a:ln w="9525">${solid}</a:ln>`.repeat(3)}</a:lnStyleLst><a:effectStyleLst>${effect.repeat(3)}</a:effectStyleLst><a:bgFillStyleLst>${solid.repeat(3)}</a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>`;
}

/** Interns XML fragments and returns their ids. */
function idTable(initial: string[]) {
  const ids = new Map(initial.map((xml, i) => [xml, i]));
  return {
    id(xml: string): number {
      let id = ids.get(xml);
      if (id === undefined) ids.set(xml, (id = ids.size));
      return id;
    },
    get size() {
      return ids.size;
    },
    xml: (tag: string) => `<${tag} count="${ids.size}">${[...ids.keys()].join("")}</${tag}>`,
  };
}

const BUILTIN_FORMATS = new Map([
  ["General", 0],
  ["0", 1],
  ["0.00", 2],
  ["#,##0", 3],
  ["#,##0.00", 4],
  ["0%", 9],
  ["0.00%", 10],
]);

function edgeXml(side: string, edge: Edge | undefined): string {
  return edge
    ? `<${side} style="${edge.style ?? "thin"}"><color rgb="${argb(edge.color)}"/></${side}>`
    : `<${side}/>`;
}

function dxfXml({ color, bold, fill, border }: Dxf): string {
  const font =
    color || bold
      ? `<font>${bold ? "<b/>" : ""}${color ? `<color rgb="${argb(color)}"/>` : ""}</font>`
      : "";
  const fillXml = fill
    ? `<fill><patternFill patternType="solid"><fgColor rgb="${argb(fill)}"/><bgColor rgb="${argb(fill)}"/></patternFill></fill>`
    : "";
  const borderXml = border
    ? `<border>${border.top ? edgeXml("top", border.top) : ""}${border.bottom ? edgeXml("bottom", border.bottom) : ""}${border.horizontal ? edgeXml("horizontal", border.horizontal) : ""}</border>`
    : "";
  return `<dxf>${font}${fillXml}${borderXml}</dxf>`;
}

function createStyles(design: BookDesign) {
  const base = design.font;
  const fontXml = (style: Style) =>
    `<font>${style.bold ? "<b/>" : ""}${style.italic ? "<i/>" : ""}${style.underline ? "<u/>" : ""}<sz val="${style.size ?? base.size}"/><color rgb="${argb(style.color ?? base.color)}"/><name val="${escapeXml(style.font ?? base.name)}"/></font>`;
  const formats = idTable([]);
  const formatXml: string[] = [];
  const fonts = idTable([fontXml({})]);
  const fills = idTable([
    '<fill><patternFill patternType="none"/></fill>',
    '<fill><patternFill patternType="gray125"/></fill>',
  ]);
  const borders = idTable(["<border><left/><right/><top/><bottom/><diagonal/></border>"]);
  const cells = idTable(['<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>']);
  const table = design.table;
  const dxfs = idTable([dxfXml(table.whole), dxfXml(table.header), dxfXml(table.total)]);

  function formatId(code: string | number): number {
    if (typeof code === "number") return code;
    const builtin = BUILTIN_FORMATS.get(code);
    if (builtin !== undefined) return builtin;
    const index = formats.id(code);
    formatXml[index] = `<numFmt numFmtId="${164 + index}" formatCode="${escapeXml(code)}"/>`;
    return 164 + index;
  }

  return {
    style(style: Style): number {
      const format = style.numFmt === undefined ? 0 : formatId(style.numFmt);
      const font = fonts.id(fontXml(style));
      const fill = style.fill
        ? fills.id(
            `<fill><patternFill patternType="solid"><fgColor rgb="${argb(style.fill)}"/><bgColor indexed="64"/></patternFill></fill>`,
          )
        : 0;
      const b = style.border;
      const border = b
        ? borders.id(
            `<border>${edgeXml("left", b.left)}${edgeXml("right", b.right)}${edgeXml("top", b.top)}${edgeXml("bottom", b.bottom)}<diagonal/></border>`,
          )
        : 0;
      const alignment =
        (style.align ? ` horizontal="${style.align}"` : "") +
        (style.valign ? ` vertical="${style.valign}"` : "") +
        (style.wrap ? ' wrapText="1"' : "") +
        (style.indent ? ` indent="${style.indent}"` : "");
      const applied =
        (format ? ' applyNumberFormat="1"' : "") +
        (font ? ' applyFont="1"' : "") +
        (fill ? ' applyFill="1"' : "") +
        (border ? ' applyBorder="1"' : "");
      return cells.id(
        `<xf numFmtId="${format}" fontId="${font}" fillId="${fill}" borderId="${border}" xfId="0"${applied}${alignment ? ` applyAlignment="1"><alignment${alignment}/></xf>` : "/>"}`,
      );
    },
    dxf: (dxf: Dxf) => dxfs.id(dxfXml(dxf)),
    xml: () =>
      `${XML_HEADER}<styleSheet xmlns="${NS_MAIN}">${formatXml.length ? `<numFmts count="${formatXml.length}">${formatXml.join("")}</numFmts>` : ""}${fonts.xml("fonts")}${fills.xml("fills")}${borders.xml("borders")}<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>${cells.xml("cellXfs")}<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>${dxfs.xml("dxfs")}<tableStyles count="1" defaultTableStyle="${escapeXml(table.name)}" defaultPivotStyle="PivotStyleLight16"><tableStyle name="${escapeXml(table.name)}" pivot="0" count="3"><tableStyleElement type="wholeTable" dxfId="0"/><tableStyleElement type="headerRow" dxfId="1"/><tableStyleElement type="totalRow" dxfId="2"/></tableStyle></tableStyles></styleSheet>`,
  };
}

/** Lets the page handle input, paint and take messages. */
export function nextTask(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function cellText(value: string): string {
  const text = value.length > MAX_CELL_CHARS ? value.slice(0, MAX_CELL_CHARS) : value;
  // NUL separates cells on the way to the worker, and XML cannot hold it anyway.
  return text.includes("\0") ? text.replaceAll("\0", "") : text;
}

/**
 * Streams rows to the worker in batches, so it compresses the first while the rest are read.
 * Returns each column's sum, 0 for those without numbers.
 */
async function postRows<R>(
  post: (op: XlsxOp, transfer?: Transferable[]) => void,
  { rows, columns }: NonNullable<Sheet<R>["body"]>,
  firstRow: number,
): Promise<number[]> {
  const sums = columns.map(() => 0);
  const choiceIds = columns.map(() => new Map<string, number>());
  const specs = columns.map((column): XlsxColumnSpec =>
    column.kind === "choice" ? { kind: "choice" } : { kind: column.kind, style: column.style ?? 0 },
  );
  post({ type: "columns", firstRow, hasHeight: false, columns: specs });

  const perRow = columns.filter((column) => column.kind !== "text").length;
  for (let start = 0; start < rows.length; start += ROWS_PER_BATCH) {
    const end = Math.min(rows.length, start + ROWS_PER_BATCH);
    const cells = new Float64Array((end - start) * perRow);
    const text: string[] = [];
    const choices: XlsxChoice[] = [];
    let at = 0;
    for (let r = start; r < end; r++) {
      const row = rows[r]!;
      for (let c = 0; c < columns.length; c++) {
        const column = columns[c]!;
        if (column.kind === "text") text.push(cellText(column.value(row)));
        else if (column.kind === "number") {
          const value = column.value(row);
          cells[at++] = value ?? NaN;
          if (value != null && Number.isFinite(value)) sums[c]! += value;
        } else {
          const value = column.value(row);
          const ids = choiceIds[c]!;
          let id = ids.get(value);
          if (id === undefined) {
            ids.set(value, (id = ids.size));
            choices.push({ column: c, text: value, style: column.style(value) });
          }
          cells[at++] = id;
        }
      }
    }
    if (text.length > 0) text.push("");
    post({ type: "rows", count: end - start, cells, text: text.join("\0"), choices }, [
      cells.buffer,
    ]);
    if ((end / ROWS_PER_BATCH) % BATCHES_PER_TASK === 0) await nextTask();
  }
  return sums;
}

/** The worker's next message: the finished file's chunks, or none when it is ready. */
function nextReply(worker: Worker): Promise<Uint8Array<ArrayBuffer>[]> {
  return new Promise((resolve, reject) => {
    worker.onmessage = (event: MessageEvent<XlsxReply>) => {
      const reply = event.data;
      if ("error" in reply) reject(new Error(reply.error));
      else resolve("chunks" in reply ? reply.chunks : []);
    };
    worker.onerror = (event) => reject(new Error(event.message || "Excel worker failed"));
  });
}

type StartedWorker = { worker: Worker; booted: Promise<unknown>; unused: number };

/** A worker started by `warmXlsx` for the next `buildXlsx`. */
let spare: StartedWorker | undefined;
const SPARE_LIFETIME_MS = 20_000;

/**
 * Starts the next export's worker now (it takes ~15 ms), when an export is likely to
 * follow, such as when the pointer reaches its button. Closed if no export takes it in 20 s.
 */
export function warmXlsx(): void {
  if (spare) return;
  const worker = new XlsxWorker();
  const unused = window.setTimeout(() => {
    worker.terminate();
    spare = undefined;
  }, SPARE_LIFETIME_MS);
  spare = { worker, booted: nextReply(worker), unused };
}

/**
 * Builds an .xlsx file. The sheets `build` adds are streamed to a worker, which writes and
 * compresses them as they arrive and is gone once the file is done.
 */
export async function buildXlsx(
  design: BookDesign,
  build: (book: Book) => Promise<void>,
): Promise<Blob> {
  const started = spare;
  spare = undefined;
  if (started) window.clearTimeout(started.unused);
  const worker = started?.worker ?? new XlsxWorker();
  try {
    // Chromium holds back what a page posts in the task that hears from a new worker until
    // that task ends, so the first rows would reach it late without another task.
    const ready = (started?.booted ?? nextReply(worker)).then(nextTask);
    const done = ready.then(() => nextReply(worker));
    // A worker failure before `build` returns is reported by the final await.
    done.catch(() => {});
    const post = (op: XlsxOp, transfer: Transferable[] = []) => worker.postMessage(op, transfer);
    await writeParts(post, ready, design, build);
    return new Blob(await done, { type: MIME });
  } finally {
    worker.terminate();
  }
}

/** Pixels Excel gives a column `width` characters wide in a font whose digits are `digit` wide. */
function widthPx(width: number, digit: number): number {
  return Math.round(width * digit);
}

/** The worksheet's extension list: solid data bars, which Excel 2010 added. */
function extensionsXml(bars: { id: string; ref: string }[]): string {
  if (bars.length === 0) return "";
  const rules = bars.map(
    ({ id, ref }) =>
      `<x14:conditionalFormatting xmlns:xm="${NS_XM}"><x14:cfRule type="dataBar" id="${id}"><x14:dataBar minLength="0" maxLength="100" gradient="0"><x14:cfvo type="autoMin"/><x14:cfvo type="autoMax"/><x14:negativeFillColor rgb="FFDC3C3D"/><x14:axisColor rgb="FF000000"/></x14:dataBar></x14:cfRule><xm:sqref>${ref}</xm:sqref></x14:conditionalFormatting>`,
  );
  return `<extLst><ext uri="{78C0D931-6437-407d-A8EE-F0AAD7539E65}" xmlns:x14="${NS_X14}"><x14:conditionalFormattings>${rules.join("")}</x14:conditionalFormattings></ext></extLst>`;
}

/** Data bar ids, unique in the workbook. */
let barIds = 0;

function rulesXml(rules: Rule[], bars: { id: string; ref: string }[]): string {
  return rules
    .map((rule, i) => {
      const priority = i + 1;
      if (rule.type === "bar") {
        const id = `{6C0E2A10-5F2B-4C1D-9A3E-${String(++barIds).padStart(12, "0")}}`;
        bars.push({ id, ref: rule.ref });
        return `<conditionalFormatting sqref="${rule.ref}"><cfRule type="dataBar" priority="${priority}"><dataBar><cfvo type="min"/><cfvo type="max"/><color rgb="${argb(rule.color)}"/></dataBar><extLst><ext uri="{B025F937-C7B1-47D3-B67F-A62EFF666E3E}" xmlns:x14="${NS_X14}"><x14:id>${id}</x14:id></ext></extLst></cfRule></conditionalFormatting>`;
      }
      if (rule.type === "scale") {
        const stops =
          rule.colors.length === 3
            ? '<cfvo type="min"/><cfvo type="percentile" val="50"/><cfvo type="max"/>'
            : '<cfvo type="min"/><cfvo type="max"/>';
        const colors = rule.colors.map((color) => `<color rgb="${argb(color)}"/>`).join("");
        return `<conditionalFormatting sqref="${rule.ref}"><cfRule type="colorScale" priority="${priority}"><colorScale>${stops}${colors}</colorScale></cfRule></conditionalFormatting>`;
      }
      const value = typeof rule.value === "number" ? rule.value : `"${rule.value}"`;
      return `<conditionalFormatting sqref="${rule.ref}"><cfRule type="cellIs" dxfId="${rule.dxf}" priority="${priority}" stopIfTrue="1" operator="${rule.operator}"><formula>${escapeXml(String(value))}</formula></cfRule></conditionalFormatting>`;
    })
    .join("");
}

async function writeParts(
  post: (op: XlsxOp, transfer?: Transferable[]) => void,
  ready: Promise<unknown>,
  design: BookDesign,
  build: (book: Book) => Promise<void>,
) {
  const styles = createStyles(design);
  const sheets: { name: string; printTitles: number; printArea: string; first: boolean }[] = [];
  const overrides: string[] = [];
  let tableCount = 0;
  let drawingCount = 0;
  let chartCount = 0;
  // Calibri's digits are 7 px wide at 11 pt; Excel measures widths in them.
  const digit = Math.round((design.font.size / 11) * 7);

  const part = (path: string, contentType: string | null, text: string) => {
    if (contentType)
      overrides.push(
        `<Override PartName="/${path}" ContentType="application/vnd.openxmlformats-${contentType}+xml"/>`,
      );
    post({ type: "entry", path });
    post({ type: "xml", text });
  };

  async function sheet<R>(spec: Sheet<R>) {
    await ready;
    const { head, body, foot, merges = [], tables = [], rules = [], links = [] } = spec;
    const { charts = [] } = spec;
    const first = spec.first === true;
    const bodyRow = head.length + 1;
    const footRow = bodyRow + (body?.rows.length ?? 0);
    const lastRow = Math.max(1, footRow - 1 + (foot ? 1 : 0));
    const index = sheets.push({
      name: spec.name,
      printTitles: spec.printTitles ?? 0,
      // Readers leave blank edge cells out of a print unless told.
      printArea: spec.onePage ? sheetRef(spec.name, 1, 1, spec.widths.length, lastRow) : "",
      first,
    });
    const relations: { type: string; target: string }[] = [];
    const canvas = spec.canvas ? ` style="${spec.canvas}"` : "";
    const cols = spec.widths.map(
      (width, i) =>
        `<col min="${i + 1}" max="${i + 1}" width="${width}"${canvas} customWidth="1"/>`,
    );
    if (canvas)
      cols.push(`<col min="${spec.widths.length + 1}" max="16384" width="8.43"${canvas}/>`);
    const sheetPr = `<sheetPr>${spec.tab ? `<tabColor rgb="${argb(spec.tab)}"/>` : ""}<pageSetUpPr fitToPage="1"/></sheetPr>`;
    const rowPt = spec.rowHeight ?? DEFAULT_ROW_PT;

    part(
      `xl/worksheets/sheet${index}.xml`,
      "officedocument.spreadsheetml.worksheet",
      `${XML_HEADER}<worksheet xmlns="${NS_MAIN}" xmlns:r="${NS_REL}">${sheetPr}<dimension ref="A1:${cellRef(Math.max(1, spec.widths.length), lastRow)}"/>${viewXml(spec, first)}<sheetFormatPr defaultRowHeight="${rowPt}" customHeight="1"/><cols>${cols.join("")}</cols><sheetData>${rowsXml(head, 1, design.font)}`,
    );
    const sums = body?.rows.length ? await postRows(post, body, bodyRow) : [];

    const bars: { id: string; ref: string }[] = [];
    let tail = `${foot ? rowsXml([foot(sums)], footRow, design.font) : ""}</sheetData>`;
    if (merges.length > 0)
      tail += `<mergeCells count="${merges.length}">${merges.map((ref) => `<mergeCell ref="${ref}"/>`).join("")}</mergeCells>`;
    tail += rulesXml(rules, bars);
    if (links.length > 0)
      tail += `<hyperlinks>${links.map(({ ref, to, tip }) => `<hyperlink ref="${ref}" location="${escapeXml(to)}"${tip ? ` tooltip="${escapeXml(tip)}"` : ""}/>`).join("")}</hyperlinks>`;
    tail +=
      (spec.onePage ? '<printOptions horizontalCentered="1"/>' : "") +
      '<pageMargins left="0.5" right="0.5" top="0.6" bottom="0.6" header="0.3" footer="0.3"/>' +
      `<pageSetup orientation="${spec.onePage ? "portrait" : "landscape"}" fitToWidth="1" fitToHeight="${spec.onePage ? 1 : 0}"/><headerFooter><oddFooter>${escapeXml(design.footer)}</oddFooter></headerFooter>`;
    if (charts.length > 0) {
      const target = `../drawings/drawing${++drawingCount}.xml`;
      tail += `<drawing r:id="rId${relations.push({ type: `${NS_REL}/drawing`, target })}"/>`;
    }
    const tableParts = tables.map((table) => {
      const target = `../tables/table${++tableCount}.xml`;
      const id = relations.push({ type: `${NS_REL}/table`, target });
      return { table, id: tableCount, xml: `<tablePart r:id="rId${id}"/>` };
    });
    if (tableParts.length > 0)
      tail += `<tableParts count="${tableParts.length}">${tableParts.map(({ xml }) => xml).join("")}</tableParts>`;
    tail += extensionsXml(bars);
    post({ type: "xml", text: `${tail}</worksheet>` });

    for (const { table, id } of tableParts)
      part(
        `xl/tables/table${id}.xml`,
        "officedocument.spreadsheetml.table",
        tableXml(table, id, design.table.name),
      );
    if (relations.length > 0)
      part(`xl/worksheets/_rels/sheet${index}.xml.rels`, null, relationshipsXml(relations));
    if (charts.length > 0) {
      const heights = new Map(head.map((row, i) => [i + 1, row.height]));
      const columnPx = (column: number) => widthPx(spec.widths[column - 1] ?? 8.43, digit);
      const rowPx = (row: number) => Math.round(((heights.get(row) ?? rowPt) * 4) / 3);
      const firstChart = chartCount + 1;
      const path = `xl/drawings/drawing${drawingCount}.xml`;
      part(path, "officedocument.drawing", drawingXml(charts, 1, columnPx, rowPx));
      const targets = charts.map((_, i) => ({
        type: `${NS_REL}/chart`,
        target: `../charts/chart${firstChart + i}.xml`,
      }));
      part(`xl/drawings/_rels/drawing${drawingCount}.xml.rels`, null, relationshipsXml(targets));
      for (const { chart } of charts)
        part(
          `xl/charts/chart${++chartCount}.xml`,
          "officedocument.drawingml.chart",
          "trend" in chart ? trendXml(chart) : chartXml(chart, design.chart),
        );
    }
  }

  await build({ ready, style: styles.style, dxf: styles.dxf, sheet });

  // Tabs in writing order, except the one shown first; files keep their writing order.
  const tabs = [...sheets.keys()].sort(
    (a, b) => Number(sheets[b]!.first) - Number(sheets[a]!.first),
  );
  const sheetList = tabs.map(
    (file) =>
      `<sheet name="${escapeXml(sheets[file]!.name)}" sheetId="${file + 1}" r:id="rId${file + 1}"/>`,
  );
  const titles = tabs.map((file, i) => {
    const { name, printTitles, printArea } = sheets[file]!;
    if (printArea)
      return `<definedName name="_xlnm.Print_Area" localSheetId="${i}">${escapeXml(printArea)}</definedName>`;
    if (printTitles === 0) return "";
    return `<definedName name="_xlnm.Print_Titles" localSheetId="${i}">'${escapeXml(name.replaceAll("'", "''"))}'!$1:$${printTitles}</definedName>`;
  });
  const definedNames = titles.join("");
  part(
    "xl/workbook.xml",
    "officedocument.spreadsheetml.sheet.main",
    `${XML_HEADER}<workbook xmlns="${NS_MAIN}" xmlns:r="${NS_REL}"><bookViews><workbookView xWindow="0" yWindow="0" windowWidth="28800" windowHeight="16000" activeTab="0"/></bookViews><sheets>${sheetList.join("")}</sheets>${definedNames ? `<definedNames>${definedNames}</definedNames>` : ""}<calcPr calcId="191029"/></workbook>`,
  );
  part(
    "xl/_rels/workbook.xml.rels",
    null,
    relationshipsXml([
      ...sheets.map((_, i) => ({
        type: `${NS_REL}/worksheet`,
        target: `worksheets/sheet${i + 1}.xml`,
      })),
      { type: `${NS_REL}/styles`, target: "styles.xml" },
      { type: `${NS_REL}/theme`, target: "theme/theme1.xml" },
    ]),
  );
  part("xl/styles.xml", "officedocument.spreadsheetml.styles", styles.xml());
  part("xl/theme/theme1.xml", "officedocument.theme", themeXml(design));
  const created = new Date().toISOString().replace(/\.\d+/, "");
  part(
    "docProps/core.xml",
    "package.core-properties",
    `${XML_HEADER}<cp:coreProperties xmlns:cp="${NS_PACKAGE}/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>${escapeXml(design.title)}</dc:title><dc:subject>${escapeXml(design.subject)}</dc:subject><dc:creator>${escapeXml(design.creator)}</dc:creator><dcterms:created xsi:type="dcterms:W3CDTF">${created}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${created}</dcterms:modified></cp:coreProperties>`,
  );
  const names = tabs
    .map((file) => `<vt:lpstr>${escapeXml(sheets[file]!.name)}</vt:lpstr>`)
    .join("");
  part(
    "docProps/app.xml",
    "officedocument.extended-properties",
    `${XML_HEADER}<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"><Application>${escapeXml(design.creator)}</Application><DocSecurity>0</DocSecurity><ScaleCrop>false</ScaleCrop><HeadingPairs><vt:vector size="2" baseType="variant"><vt:variant><vt:lpstr>Worksheets</vt:lpstr></vt:variant><vt:variant><vt:i4>${sheets.length}</vt:i4></vt:variant></vt:vector></HeadingPairs><TitlesOfParts><vt:vector size="${sheets.length}" baseType="lpstr">${names}</vt:vector></TitlesOfParts><LinksUpToDate>false</LinksUpToDate><SharedDoc>false</SharedDoc><HyperlinksChanged>false</HyperlinksChanged><AppVersion>16.0300</AppVersion></Properties>`,
  );
  part(
    "_rels/.rels",
    null,
    relationshipsXml([
      { type: `${NS_REL}/officeDocument`, target: "xl/workbook.xml" },
      {
        type: `${NS_PACKAGE}/relationships/metadata/core-properties`,
        target: "docProps/core.xml",
      },
      { type: `${NS_REL}/extended-properties`, target: "docProps/app.xml" },
    ]),
  );
  part(
    "[Content_Types].xml",
    null,
    `${XML_HEADER}<Types xmlns="${NS_PACKAGE}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${overrides.join("")}</Types>`,
  );
  post({ type: "finish" });
}

export function downloadXlsx(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
