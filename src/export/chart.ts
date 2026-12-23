/** Native Excel charts (DrawingML), drawn from cells of the workbook so they stay editable. */

/** A series' cells and the values they hold, which Excel shows until it reads the cells. */
export type ChartSeries = {
  name: string;
  /** Absolute range, such as `'Hours'!$C$5:$C$172`. */
  ref: string;
  values: (number | null)[];
  color: string;
  dashed?: boolean;
  /** A color per point, for bars colored by what they stand for. */
  pointColors?: string[];
};

export type Chart = {
  kind: "column" | "line";
  stacked?: boolean;
  title: string;
  categories: { ref: string; values: (string | number)[]; format?: string };
  series: ChartSeries[];
  /** Number format of the value axis. */
  format: string;
  /** Logarithmic value axis; only drawn as one when every value is above zero. */
  log?: boolean;
  /** Label every nth category. */
  labelEvery?: number;
  /** Space between bars, as a percentage of a bar's width. */
  gap?: number;
};

/** A bare line of one range's values, drawn under a figure. */
export type Trend = { trend: string; title: string; color: string };

/** Fonts and neutral colors shared by every chart. */
export type ChartLook = {
  font: string;
  ink: string;
  muted: string;
  axis: string;
  grid: string;
  border: string;
};

const NS_C = "http://schemas.openxmlformats.org/drawingml/2006/chart";
const NS_A = "http://schemas.openxmlformats.org/drawingml/2006/main";
const NS_R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const CATEGORY_AXIS = 500_100;
const VALUE_AXIS = 500_200;
/** Label characters that fit side by side under half the width of a sheet. */
const MAX_LABEL_CHARS = 90;

function escape(text: string): string {
  return text.replace(/[&<>"]/g, (char) =>
    char === "&" ? "&amp;" : char === "<" ? "&lt;" : char === ">" ? "&gt;" : "&quot;",
  );
}

const fill = (color: string) => `<a:solidFill><a:srgbClr val="${color}"/></a:solidFill>`;
const stroke = (color: string, width = 9525) => `<a:ln w="${width}">${fill(color)}</a:ln>`;
const NO_LINE = "<a:ln><a:noFill/></a:ln>";

function textProps(look: ChartLook, size: number, color: string, rotation?: number): string {
  const turn = rotation === undefined ? "" : ` rot="${rotation * 60_000}" vert="horz"`;
  return `<c:txPr><a:bodyPr${turn}/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="${size * 100}" b="0">${fill(color)}<a:latin typeface="${escape(look.font)}"/></a:defRPr></a:pPr><a:endParaRPr lang="en-US"/></a:p></c:txPr>`;
}

/** A box placed by its share of the chart's size. */
function layout(box: { x: number; y: number; w?: number; h?: number }, inner = false): string {
  const size = box.w === undefined ? "" : `<c:w val="${box.w}"/><c:h val="${box.h}"/>`;
  return `<c:layout><c:manualLayout>${inner ? '<c:layoutTarget val="inner"/>' : ""}<c:xMode val="edge"/><c:yMode val="edge"/><c:x val="${box.x}"/><c:y val="${box.y}"/>${size}</c:manualLayout></c:layout>`;
}

function points(values: readonly (string | number | null)[]): string {
  let xml = `<c:ptCount val="${values.length}"/>`;
  values.forEach((value, i) => {
    if (value === null || (typeof value === "number" && !Number.isFinite(value))) return;
    xml += `<c:pt idx="${i}"><c:v>${typeof value === "string" ? escape(value) : value}</c:v></c:pt>`;
  });
  return xml;
}

function categoryXml({ ref, values, format }: Chart["categories"]): string {
  if (values.every((value) => typeof value === "number"))
    return `<c:cat><c:numRef><c:f>${escape(ref)}</c:f><c:numCache><c:formatCode>${escape(format ?? "General")}</c:formatCode>${points(values)}</c:numCache></c:numRef></c:cat>`;
  return `<c:cat><c:strRef><c:f>${escape(ref)}</c:f><c:strCache>${points(values.map(String))}</c:strCache></c:strRef></c:cat>`;
}

function seriesXml(chart: Chart, series: ChartSeries, index: number): string {
  const head = `<c:idx val="${index}"/><c:order val="${index}"/><c:tx><c:v>${escape(series.name)}</c:v></c:tx>`;
  const values = `<c:val><c:numRef><c:f>${escape(series.ref)}</c:f><c:numCache><c:formatCode>General</c:formatCode>${points(series.values)}</c:numCache></c:numRef></c:val>`;
  const categories = categoryXml(chart.categories);
  if (chart.kind === "line") {
    const dash = series.dashed ? '<a:prstDash val="sysDash"/>' : "";
    return `<c:ser>${head}<c:spPr><a:ln w="22225" cap="rnd">${fill(series.color)}${dash}<a:round/></a:ln></c:spPr><c:marker><c:symbol val="none"/></c:marker>${loneMarkers(series)}${categories}${values}<c:smooth val="0"/></c:ser>`;
  }
  const bars = (series.pointColors ?? [])
    .map(
      (color, i) =>
        `<c:dPt><c:idx val="${i}"/><c:invertIfNegative val="0"/><c:bubble3D val="0"/><c:spPr>${fill(color)}${NO_LINE}</c:spPr></c:dPt>`,
    )
    .join("");
  return `<c:ser>${head}<c:spPr>${fill(series.color)}${NO_LINE}</c:spPr><c:invertIfNegative val="0"/>${bars}${categories}${values}</c:ser>`;
}

/** Marks the values between two gaps, which no line reaches. */
function loneMarkers({ values, color }: ChartSeries): string {
  return values
    .map((value, i) =>
      value === null || (values[i - 1] ?? null) !== null || (values[i + 1] ?? null) !== null
        ? ""
        : `<c:dPt><c:idx val="${i}"/><c:marker><c:symbol val="circle"/><c:size val="5"/><c:spPr>${fill(color)}${NO_LINE}</c:spPr></c:marker><c:bubble3D val="0"/></c:dPt>`,
    )
    .join("");
}

/** Excel warns about every value at or below zero on a logarithmic axis. */
function canLog(chart: Chart): boolean {
  let any = false;
  for (const series of chart.series)
    for (const value of series.values) {
      if (value === null) continue;
      if (!(value > 0)) return false;
      any = true;
    }
  return any;
}

/** Readers take the values from the cells, so the file carries no copy of them. */
export function trendXml({ trend, color }: Trend): string {
  const hidden = '<c:delete val="1"/>';
  const series = `<c:ser><c:idx val="0"/><c:order val="0"/><c:spPr><a:ln w="15875" cap="rnd">${fill(color)}<a:round/></a:ln></c:spPr><c:marker><c:symbol val="none"/></c:marker><c:val><c:numRef><c:f>${escape(trend)}</c:f></c:numRef></c:val><c:smooth val="0"/></c:ser>`;
  const axes = `<c:catAx><c:axId val="${CATEGORY_AXIS}"/><c:scaling><c:orientation val="minMax"/></c:scaling>${hidden}<c:axPos val="b"/><c:crossAx val="${VALUE_AXIS}"/><c:auto val="0"/></c:catAx><c:valAx><c:axId val="${VALUE_AXIS}"/><c:scaling><c:orientation val="minMax"/><c:min val="0"/></c:scaling>${hidden}<c:axPos val="l"/><c:crossAx val="${CATEGORY_AXIS}"/><c:crossBetween val="midCat"/></c:valAx>`;
  const none = `<c:spPr><a:noFill/>${NO_LINE}</c:spPr>`;
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<c:chartSpace xmlns:c="${NS_C}" xmlns:a="${NS_A}" xmlns:r="${NS_R}"><c:roundedCorners val="0"/><c:chart><c:autoTitleDeleted val="1"/><c:plotArea>${layout({ x: 0.01, y: 0.08, w: 0.98, h: 0.84 }, true)}<c:lineChart><c:grouping val="standard"/><c:varyColors val="0"/>${series}<c:axId val="${CATEGORY_AXIS}"/><c:axId val="${VALUE_AXIS}"/></c:lineChart>${axes}${none}</c:plotArea><c:plotVisOnly val="1"/><c:dispBlanksAs val="span"/></c:chart>${none}</c:chartSpace>`;
}

export function chartXml(chart: Chart, look: ChartLook): string {
  const log = chart.log === true && canLog(chart);
  const legend = chart.series.length > 1;
  const series = chart.series.map((s, i) => seriesXml(chart, s, i)).join("");
  const axes = `<c:axId val="${CATEGORY_AXIS}"/><c:axId val="${VALUE_AXIS}"/>`;
  const plot =
    chart.kind === "line"
      ? `<c:lineChart><c:grouping val="standard"/><c:varyColors val="0"/>${series}<c:marker val="1"/>${axes}</c:lineChart>`
      : `<c:barChart><c:barDir val="col"/><c:grouping val="${chart.stacked ? "stacked" : "clustered"}"/><c:varyColors val="0"/>${series}<c:gapWidth val="${chart.gap ?? 60}"/>${chart.stacked ? '<c:overlap val="100"/>' : ""}${axes}</c:barChart>`;
  const skip = chart.labelEvery && chart.labelEvery > 1 ? chart.labelEvery : 0;
  // Labels that cannot fit side by side are slanted, or they break in the middle of a unit.
  const { values } = chart.categories;
  const wide = values.reduce((sum: number, v) => sum + String(v).length, 0) > MAX_LABEL_CHARS;
  const slanted = typeof values[0] === "string" && wide;
  // LibreOffice ignores the skip, and only leaves out crowded labels without a set rotation.
  const rotation = skip > 0 ? undefined : slanted ? -45 : 0;
  const categoryAxis = `<c:catAx><c:axId val="${CATEGORY_AXIS}"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:numFmt formatCode="${escape(chart.categories.format ?? "General")}" sourceLinked="0"/><c:majorTickMark val="none"/><c:minorTickMark val="none"/><c:tickLblPos val="low"/><c:spPr>${stroke(look.axis)}</c:spPr>${textProps(look, 8, look.muted, rotation)}<c:crossAx val="${VALUE_AXIS}"/><c:crosses val="${log ? "min" : "autoZero"}"/><c:auto val="0"/><c:lblAlgn val="ctr"/><c:lblOffset val="100"/>${skip ? `<c:tickLblSkip val="${skip}"/><c:tickMarkSkip val="${skip}"/>` : ""}<c:noMultiLvlLbl val="0"/></c:catAx>`;
  const valueAxis = `<c:valAx><c:axId val="${VALUE_AXIS}"/><c:scaling>${log ? '<c:logBase val="10"/>' : ""}<c:orientation val="minMax"/>${log ? "" : '<c:min val="0"/>'}</c:scaling><c:delete val="0"/><c:axPos val="l"/><c:majorGridlines><c:spPr>${stroke(look.grid)}</c:spPr></c:majorGridlines><c:numFmt formatCode="${escape(chart.format)}" sourceLinked="0"/><c:majorTickMark val="none"/><c:minorTickMark val="none"/><c:tickLblPos val="nextTo"/><c:spPr>${NO_LINE}</c:spPr>${textProps(look, 8, look.muted)}<c:crossAx val="${CATEGORY_AXIS}"/><c:crosses val="autoZero"/><c:crossBetween val="between"/></c:valAx>`;
  const title = `<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="1050" b="1"/></a:pPr><a:r><a:rPr lang="en-US" sz="1050" b="1">${fill(look.ink)}<a:latin typeface="${escape(look.font)}"/></a:rPr><a:t>${escape(chart.title)}</a:t></a:r></a:p></c:rich></c:tx>${layout({ x: 0.025, y: 0.04 })}<c:overlay val="0"/></c:title>`;
  const legendXml = legend
    ? `<c:legend><c:legendPos val="t"/>${layout({ x: 0.42, y: 0.03, w: 0.56, h: 0.1 })}<c:overlay val="0"/>${textProps(look, 8.5, look.muted)}</c:legend>`
    : "";
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<c:chartSpace xmlns:c="${NS_C}" xmlns:a="${NS_A}" xmlns:r="${NS_R}"><c:date1904 val="0"/><c:lang val="en-US"/><c:roundedCorners val="0"/><c:chart>${title}<c:autoTitleDeleted val="0"/><c:plotArea>${layout({ x: 0.085, y: 0.17, w: 0.89, h: slanted ? 0.62 : 0.68 }, true)}${plot}${categoryAxis}${valueAxis}<c:spPr><a:noFill/>${NO_LINE}</c:spPr></c:plotArea>${legendXml}<c:plotVisOnly val="1"/><c:dispBlanksAs val="gap"/></c:chart><c:spPr>${fill("FFFFFF")}${stroke(look.border)}</c:spPr>${textProps(look, 9, look.ink)}<c:printSettings><c:headerFooter/><c:pageMargins b="0.75" l="0.7" r="0.7" t="0.75" header="0.3" footer="0.3"/><c:pageSetup/></c:printSettings></c:chartSpace>`;
}
