/** A sheet with a table: its fields, totals and highlights. */
import { methodTone, statusTone, type TagTone } from "../logs/tones";
import { formatNum } from "../preferences/numbers";
import {
  FAINT,
  HEAD_FILL,
  INK,
  type Kit,
  micros,
  MONO,
  MUTED,
  ratio,
  RULE,
  SECONDARY,
} from "./kit";
import {
  type Column,
  MAX_ROWS,
  rangeRef,
  type Rule,
  sheetRef,
  type Style,
  type Total,
} from "./xlsx";

/** Rows above a data sheet's table: title, meta, a gap; the header is the next. */
export const HEADER_ROW = 4;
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
