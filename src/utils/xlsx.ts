import XlsxWorker from "../workers/xlsxWorker.ts?worker";
import type { XlsxChoice, XlsxColumnSpec, XlsxOp, XlsxReply } from "../workers/xlsxWorker";

/** Characters a cell can hold; Excel refuses to open a file with longer ones. */
const MAX_CELL_CHARS = 32_767;
const ROWS_PER_BATCH = 4096;
/** Batches read before the page gets to handle input and paint (about 10 ms). */
const BATCHES_PER_TASK = 8;
const NS_MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const NS_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const NS_PACKAGE = "http://schemas.openxmlformats.org/package/2006";
const XML_HEADER = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

export type XlsxStyle = {
  numFmt?: string;
  /** Calibri; size defaults to 11 and color to the theme's text color. Colors are RRGGBB. */
  size?: number;
  bold?: boolean;
  color?: string;
  fill?: string;
  align?: "left" | "center";
  middle?: boolean;
  wrap?: boolean;
};

export type XlsxCell = {
  value: string | number | null;
  style?: number;
  /** Formula whose last computed value is `value`. */
  formula?: string;
};

export type XlsxRow = { height?: number; cells: (XlsxCell | null)[] };

/** One column of a sheet's streamed rows; `style` is an id from `XlsxBook.style`. */
export type XlsxColumn<Row> =
  /** null, undefined and non-finite numbers leave the cell blank. */
  | { kind: "number"; style?: number; value: (row: Row) => number | null | undefined }
  | { kind: "text"; style?: number; value: (row: Row) => string }
  /** A few repeated values, each with its own style. */
  | { kind: "choice"; style: (value: string) => number; value: (row: Row) => string };

export type XlsxTableColumn = { name: string; total?: "sum" | "label" };

export type XlsxTable = {
  name: string;
  /** 1-based position of the header cell. */
  row: number;
  column?: number;
  rowCount: number;
  columns: XlsxTableColumn[];
  totals?: boolean;
};

/** An image, added with `XlsxBook.image`, over a 1-based, inclusive cell range. */
export type XlsxImage = {
  image: string;
  from: [column: number, row: number];
  to: [column: number, row: number];
};

export type XlsxSheet<Row> = {
  name: string;
  widths: number[];
  freeze?: { rows: number; columns: number };
  hideGridLines?: boolean;
  /** Rows written from row 1 down, before the streamed ones. */
  head: XlsxRow[];
  body?: {
    rows: Row[];
    columns: XlsxColumn<Row>[];
    height?: (row: Row) => number;
  };
  /** The row after the streamed ones, given the sum of each number column. */
  foot?: (sums: number[]) => XlsxRow;
  merges?: string[];
  tables?: XlsxTable[];
  /** Ranges whose numbers above zero show in bold red. */
  alerts?: string[];
  print?: { titleRows: number; footer: string };
  images?: XlsxImage[];
};

export type XlsxBook = {
  /** The worker cannot start while the page is busy, so await this before long work. */
  ready: Promise<unknown>;
  style: (style: XlsxStyle) => number;
  /** Encodes an image while sheets are written, so add it early. */
  image: (image: ImageBitmap) => string;
  /** Await each sheet before adding the next. */
  sheet: <Row>(sheet: XlsxSheet<Row>) => Promise<void>;
};

export type XlsxProperties = { creator: string; title?: string; subject?: string };

function columnName(index: number): string {
  let name = "";
  for (let n = index; n > 0; n = Math.floor((n - 1) / 26))
    name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  return name;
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

function cellXml(cell: XlsxCell | null, ref: string): string {
  if (!cell) return "";
  const open = `<c r="${ref}"${cell.style ? ` s="${cell.style}"` : ""}`;
  const { value } = cell;
  if (value === null) return `${open}/>`;
  if (cell.formula) return `${open}><f>${escapeXml(cell.formula)}</f><v>${value}</v></c>`;
  if (Number.isFinite(value)) return `${open}><v>${value}</v></c>`;
  const text = escapeXml(String(value).slice(0, MAX_CELL_CHARS));
  return `${open} t="inlineStr"><is><t xml:space="preserve">${text}</t></is></c>`;
}

function rowXml(row: XlsxRow, number: number): string {
  const height = row.height ? ` ht="${row.height}" customHeight="1"` : "";
  const cells = row.cells.map((cell, i) => cellXml(cell, `${columnName(i + 1)}${number}`));
  return `<row r="${number}"${height}>${cells.join("")}</row>`;
}

function rowsXml(rows: XlsxRow[], firstRow: number): string {
  return rows.map((row, i) => rowXml(row, firstRow + i)).join("");
}

function viewXml({
  freeze,
  hideGridLines,
}: Pick<XlsxSheet<never>, "freeze" | "hideGridLines">): string {
  let pane = "";
  if (freeze) {
    const { rows, columns } = freeze;
    const active = columns > 0 ? "bottomRight" : "bottomLeft";
    pane =
      `<pane${columns > 0 ? ` xSplit="${columns}"` : ""} ySplit="${rows}" topLeftCell="${columnName(columns + 1)}${rows + 1}" activePane="${active}" state="frozen"/>` +
      `<selection pane="${active}"/>`;
  }
  return `<sheetViews><sheetView${hideGridLines ? ' showGridLines="0"' : ""} workbookViewId="0">${pane}</sheetView></sheetViews>`;
}

/** Excel needs at least one data row in a table, so an empty one keeps a blank row. */
function tableRef(table: XlsxTable, totals: boolean): string {
  const column = table.column ?? 1;
  const last = table.row + Math.max(1, table.rowCount) + (totals && table.totals ? 1 : 0);
  return `${columnName(column)}${table.row}:${columnName(column + table.columns.length - 1)}${last}`;
}

function tableXml(table: XlsxTable, id: number): string {
  const columns = table.columns.map((column, i) => {
    const total =
      column.total === "sum"
        ? ' totalsRowFunction="sum"'
        : column.total === "label"
          ? ' totalsRowLabel="Total"'
          : "";
    return `<tableColumn id="${i + 1}" name="${escapeXml(column.name)}"${total}/>`;
  });
  return `${XML_HEADER}<table xmlns="${NS_MAIN}" id="${id}" name="${table.name}" displayName="${table.name}" ref="${tableRef(table, true)}" ${table.totals ? 'totalsRowCount="1"' : 'totalsRowShown="0"'}><autoFilter ref="${tableRef(table, false)}"/><tableColumns count="${columns.length}">${columns.join("")}</tableColumns><tableStyleInfo name="TableStyleMedium2" showFirstColumn="0" showLastColumn="0" showRowStripes="1" showColumnStripes="0"/></table>`;
}

function relationshipsXml(targets: { type: string; target: string }[]): string {
  const items = targets.map(
    ({ type, target }, i) => `<Relationship Id="rId${i + 1}" Type="${type}" Target="${target}"/>`,
  );
  return `${XML_HEADER}<Relationships xmlns="${NS_PACKAGE}/relationships">${items.join("")}</Relationships>`;
}

function drawingXml(images: XlsxImage[]): string {
  const anchors = images.map(({ from, to }, i) => {
    // Anchors are 0-based and end at the top left of the cell after the range.
    const start = `<xdr:col>${from[0] - 1}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${from[1] - 1}</xdr:row><xdr:rowOff>0</xdr:rowOff>`;
    const end = `<xdr:col>${to[0]}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${to[1]}</xdr:row><xdr:rowOff>0</xdr:rowOff>`;
    return `<xdr:twoCellAnchor editAs="oneCell"><xdr:from>${start}</xdr:from><xdr:to>${end}</xdr:to><xdr:pic><xdr:nvPicPr><xdr:cNvPr id="${i + 1}" name="Picture ${i + 1}"/><xdr:cNvPicPr><a:picLocks noChangeAspect="1"/></xdr:cNvPicPr></xdr:nvPicPr><xdr:blipFill><a:blip r:embed="rId${i + 1}"/><a:stretch><a:fillRect/></a:stretch></xdr:blipFill><xdr:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></xdr:spPr></xdr:pic><xdr:clientData/></xdr:twoCellAnchor>`;
  });
  return `${XML_HEADER}<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="${NS_REL}">${anchors.join("")}</xdr:wsDr>`;
}

/** The Office theme's colors and fonts, which the table style and default font refer to. */
function themeXml(): string {
  const solid = '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>';
  const colors = [
    ["dk1", '<a:sysClr val="windowText" lastClr="000000"/>'],
    ["lt1", '<a:sysClr val="window" lastClr="FFFFFF"/>'],
    ...[
      ["dk2", "1F497D"],
      ["lt2", "EEECE1"],
      ["accent1", "4F81BD"],
      ["accent2", "C0504D"],
      ["accent3", "9BBB59"],
      ["accent4", "8064A2"],
      ["accent5", "4BACC6"],
      ["accent6", "F79646"],
      ["hlink", "0000FF"],
      ["folHlink", "800080"],
    ].map(([name, color]) => [name, `<a:srgbClr val="${color}"/>`]),
  ].map(([name, color]) => `<a:${name}>${color}</a:${name}>`);
  const font = (name: string) =>
    `<a:latin typeface="${name}"/><a:ea typeface=""/><a:cs typeface=""/>`;
  const effect = "<a:effectStyle><a:effectLst/></a:effectStyle>";
  return `${XML_HEADER}<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Office Theme"><a:themeElements><a:clrScheme name="Office">${colors.join("")}</a:clrScheme><a:fontScheme name="Office"><a:majorFont>${font("Cambria")}</a:majorFont><a:minorFont>${font("Calibri")}</a:minorFont></a:fontScheme><a:fmtScheme name="Office"><a:fillStyleLst>${solid.repeat(3)}</a:fillStyleLst><a:lnStyleLst>${`<a:ln w="9525">${solid}</a:ln>`.repeat(3)}</a:lnStyleLst><a:effectStyleLst>${effect.repeat(3)}</a:effectStyleLst><a:bgFillStyleLst>${solid.repeat(3)}</a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>`;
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
    xml: (tag: string) => `<${tag} count="${ids.size}">${[...ids.keys()].join("")}</${tag}>`,
  };
}

const DEFAULT_FONT_COLOR = '<color theme="1"/>';
const BUILTIN_FORMATS = new Map([
  ["0", 1],
  ["#,##0", 3],
]);

function createStyles() {
  const fontXml = (size: number, bold: boolean, color: string) =>
    `<font>${bold ? "<b/>" : ""}<sz val="${size}"/>${color}<name val="Calibri"/><family val="2"/></font>`;
  const formats = idTable([]);
  const formatCodes: string[] = [];
  const fonts = idTable([fontXml(11, false, DEFAULT_FONT_COLOR)]);
  const fills = idTable([
    '<fill><patternFill patternType="none"/></fill>',
    '<fill><patternFill patternType="gray125"/></fill>',
  ]);
  const cells = idTable(['<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>']);

  function formatId(code: string): number {
    const builtin = BUILTIN_FORMATS.get(code);
    if (builtin) return builtin;
    const index = formats.id(code);
    formatCodes[index] = `<numFmt numFmtId="${164 + index}" formatCode="${escapeXml(code)}"/>`;
    return 164 + index;
  }

  return {
    style(style: XlsxStyle): number {
      const format = style.numFmt ? formatId(style.numFmt) : 0;
      const color = style.color ? `<color rgb="FF${style.color}"/>` : DEFAULT_FONT_COLOR;
      const font = fonts.id(fontXml(style.size ?? 11, style.bold ?? false, color));
      const fill = style.fill
        ? fills.id(
            `<fill><patternFill patternType="solid"><fgColor rgb="FF${style.fill}"/></patternFill></fill>`,
          )
        : 0;
      const alignment =
        (style.align ? ` horizontal="${style.align}"` : "") +
        (style.middle ? ' vertical="center"' : "") +
        (style.wrap ? ' wrapText="1"' : "");
      return cells.id(
        `<xf numFmtId="${format}" fontId="${font}" fillId="${fill}" borderId="0" xfId="0"${format ? ' applyNumberFormat="1"' : ""}${font ? ' applyFont="1"' : ""}${fill ? ' applyFill="1"' : ""}${alignment ? ` applyAlignment="1"><alignment${alignment}/></xf>` : "/>"}`,
      );
    },
    xml: () =>
      `${XML_HEADER}<styleSheet xmlns="${NS_MAIN}">${formatCodes.length ? `<numFmts count="${formatCodes.length}">${formatCodes.join("")}</numFmts>` : ""}${fonts.xml("fonts")}${fills.xml("fills")}<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>${cells.xml("cellXfs")}<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles><dxfs count="1"><dxf><font><b/><color rgb="FFDC2626"/></font></dxf></dxfs><tableStyles count="0" defaultTableStyle="TableStyleMedium2" defaultPivotStyle="PivotStyleLight16"/></styleSheet>`,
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
async function postRows<Row>(
  post: (op: XlsxOp, transfer?: Transferable[]) => void,
  { rows, columns, height }: NonNullable<XlsxSheet<Row>["body"]>,
  firstRow: number,
): Promise<number[]> {
  const sums = columns.map(() => 0);
  const choiceIds = columns.map(() => new Map<string, number>());
  const specs = columns.map((column): XlsxColumnSpec =>
    column.kind === "choice" ? { kind: "choice" } : { kind: column.kind, style: column.style ?? 0 },
  );
  post({ type: "columns", firstRow, hasHeight: height !== undefined, columns: specs });

  const perRow = (height ? 1 : 0) + columns.filter((column) => column.kind !== "text").length;
  for (let start = 0; start < rows.length; start += ROWS_PER_BATCH) {
    const end = Math.min(rows.length, start + ROWS_PER_BATCH);
    const cells = new Float64Array((end - start) * perRow);
    const text: string[] = [];
    const choices: XlsxChoice[] = [];
    let at = 0;
    for (let r = start; r < end; r++) {
      const row = rows[r]!;
      if (height) cells[at++] = height(row);
      for (let c = 0; c < columns.length; c++) {
        const column = columns[c]!;
        if (column.kind === "text") text.push(cellText(column.value(row)));
        else if (column.kind === "number") {
          const value = column.value(row);
          cells[at++] = value ?? NaN;
          sums[c]! += value ?? 0;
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
  properties: XlsxProperties,
  build: (book: XlsxBook) => Promise<void>,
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
    await writeParts(post, ready, properties, build);
    return new Blob(await done, { type: MIME });
  } finally {
    worker.terminate();
  }
}

async function writeParts(
  post: (op: XlsxOp, transfer?: Transferable[]) => void,
  ready: Promise<unknown>,
  properties: XlsxProperties,
  build: (book: XlsxBook) => Promise<void>,
) {
  const styles = createStyles();
  const sheets: { name: string; titleRows: number }[] = [];
  const overrides: string[] = [];
  let tableCount = 0;
  let imageCount = 0;
  let drawingCount = 0;

  const part = (path: string, contentType: string | null, text: string) => {
    if (contentType)
      overrides.push(
        `<Override PartName="/${path}" ContentType="application/vnd.openxmlformats-${contentType}+xml"/>`,
      );
    post({ type: "entry", path });
    post({ type: "xml", text });
  };

  function image(bitmap: ImageBitmap): string {
    const name = `image${++imageCount}.png`;
    post({ type: "png", path: `xl/media/${name}`, image: bitmap }, [bitmap]);
    return name;
  }

  async function sheet<Row>(spec: XlsxSheet<Row>) {
    await ready;
    const { head, body, foot, merges = [], tables = [], alerts = [], images = [] } = spec;
    const { print } = spec;
    const index = sheets.push({ name: spec.name, titleRows: print?.titleRows ?? 0 });
    const bodyRow = head.length + 1;
    const footRow = bodyRow + (body?.rows.length ?? 0);
    const lastRow = footRow - 1 + (foot ? 1 : 0);
    const relations: { type: string; target: string }[] = [];
    const cols = spec.widths.map(
      (width, i) => `<col min="${i + 1}" max="${i + 1}" width="${width}" customWidth="1"/>`,
    );

    part(
      `xl/worksheets/sheet${index}.xml`,
      "officedocument.spreadsheetml.worksheet",
      `${XML_HEADER}<worksheet xmlns="${NS_MAIN}" xmlns:r="${NS_REL}">${print ? '<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>' : ""}<dimension ref="A1:${columnName(spec.widths.length)}${lastRow}"/>${viewXml(spec)}<sheetFormatPr defaultRowHeight="15"/><cols>${cols.join("")}</cols><sheetData>${rowsXml(head, 1)}`,
    );
    const sums = body?.rows.length ? await postRows(post, body, bodyRow) : [];

    let tail = `${foot ? rowXml(foot(sums), footRow) : ""}</sheetData>`;
    if (merges.length > 0)
      tail += `<mergeCells count="${merges.length}">${merges.map((ref) => `<mergeCell ref="${ref}"/>`).join("")}</mergeCells>`;
    alerts.forEach((ref, i) => {
      tail += `<conditionalFormatting sqref="${ref}"><cfRule type="cellIs" dxfId="0" priority="${i + 1}" operator="greaterThan"><formula>0</formula></cfRule></conditionalFormatting>`;
    });
    tail +=
      '<pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/>';
    if (print)
      tail += `<pageSetup orientation="landscape" fitToWidth="1" fitToHeight="0"/><headerFooter><oddFooter>${escapeXml(print.footer)}</oddFooter></headerFooter>`;
    if (images.length > 0) {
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
    post({ type: "xml", text: `${tail}</worksheet>` });

    for (const { table, id } of tableParts)
      part(`xl/tables/table${id}.xml`, "officedocument.spreadsheetml.table", tableXml(table, id));
    if (relations.length > 0)
      part(`xl/worksheets/_rels/sheet${index}.xml.rels`, null, relationshipsXml(relations));
    if (images.length > 0) {
      const path = `xl/drawings/drawing${drawingCount}.xml`;
      part(path, "officedocument.drawing", drawingXml(images));
      const targets = images.map(({ image: name }) => ({
        type: `${NS_REL}/image`,
        target: `../media/${name}`,
      }));
      part(`xl/drawings/_rels/drawing${drawingCount}.xml.rels`, null, relationshipsXml(targets));
    }
  }

  await build({ ready, style: styles.style, image, sheet });

  const sheetList = sheets.map(
    ({ name }, i) => `<sheet name="${escapeXml(name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`,
  );
  const titles = sheets.map(({ name, titleRows }, i) =>
    titleRows > 0
      ? `<definedName name="_xlnm.Print_Titles" localSheetId="${i}">'${escapeXml(name)}'!$1:$${titleRows}</definedName>`
      : "",
  );
  const definedNames = titles.join("");
  part(
    "xl/workbook.xml",
    "officedocument.spreadsheetml.sheet.main",
    `${XML_HEADER}<workbook xmlns="${NS_MAIN}" xmlns:r="${NS_REL}"><bookViews><workbookView activeTab="0"/></bookViews><sheets>${sheetList.join("")}</sheets>${definedNames ? `<definedNames>${definedNames}</definedNames>` : ""}<calcPr calcId="171027"/></workbook>`,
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
  part("xl/theme/theme1.xml", "officedocument.theme", themeXml());
  const created = new Date().toISOString().replace(/\.\d+/, "");
  const { creator, title = "", subject = "" } = properties;
  part(
    "docProps/core.xml",
    "package.core-properties",
    `${XML_HEADER}<cp:coreProperties xmlns:cp="${NS_PACKAGE}/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>${escapeXml(title)}</dc:title><dc:subject>${escapeXml(subject)}</dc:subject><dc:creator>${escapeXml(creator)}</dc:creator><dc:description>${subject ? `Source: ${escapeXml(subject)}` : ""}</dc:description><dcterms:created xsi:type="dcterms:W3CDTF">${created}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${created}</dcterms:modified></cp:coreProperties>`,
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
    ]),
  );
  part(
    "[Content_Types].xml",
    null,
    `${XML_HEADER}<Types xmlns="${NS_PACKAGE}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/>${overrides.join("")}</Types>`,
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
