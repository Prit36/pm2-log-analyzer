import { createSignal, onCleanup, type Accessor } from "solid-js";

/**
 * Geometry for the hand-drawn SVG charts: element sizing, nice linear ticks, band
 * layout, and path builders that emit one `d` string per series (one DOM node per
 * series instead of one per point).
 */

type SizeListener = (width: number, height: number) => void;

const listeners = new WeakMap<Element, SizeListener>();
let observer: ResizeObserver | null = null;

function sharedObserver(): ResizeObserver {
  observer ??= new ResizeObserver((entries) => {
    for (const entry of entries) {
      const box = entry.contentBoxSize[0];
      const width = box ? box.inlineSize : entry.contentRect.width;
      const height = box ? box.blockSize : entry.contentRect.height;
      listeners.get(entry.target)?.(width, height);
    }
  });
  return observer;
}

/** A measured element: pass `ref` to it, then read its content-box size. */
export type ElementSize = {
  ref: (el: Element) => void;
  width: Accessor<number>;
  height: Accessor<number>;
};

/** Content-box size of an element, tracked by one ResizeObserver shared by every chart. */
export function createSize(): ElementSize {
  const [width, setWidth] = createSignal(0);
  const [height, setHeight] = createSignal(0);
  let target: Element | null = null;
  onCleanup(() => {
    if (!target) return;
    sharedObserver().unobserve(target);
    listeners.delete(target);
  });
  return {
    ref: (el) => {
      target = el;
      listeners.set(el, (w, h) => {
        // A hidden mode view reports 0×0; keep the last size so nothing re-lays out for it.
        if (w === 0 && h === 0) return;
        setWidth(Math.round(w));
        setHeight(Math.round(h));
      });
      sharedObserver().observe(el);
    },
    width,
    height,
  };
}

/** A 0-based axis with a 1/2/2.5/5 step: about `count` ticks up to a rounded top. */
export function niceTicks(max: number, count = 4, integer = true): number[] {
  if (!(max > 0)) return [0, 1];
  const raw = max / count;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  let step = magnitude * 10;
  for (const m of [1, 2, 2.5, 5, 10]) {
    if (raw <= m * magnitude) {
      step = m * magnitude;
      break;
    }
  }
  if (integer) step = Math.max(1, Math.round(step));
  const top = Math.ceil(max / step - 1e-9) * step;
  const ticks: number[] = [];
  for (let v = 0; v <= top + step * 1e-9; v += step) ticks.push(Number(v.toPrecision(12)));
  return ticks;
}

export type Band = {
  /** Width of one category slot. */
  step: number;
  /** Width of the bar inside a slot. */
  bar: number;
  /** Left edge of slot i's bar. */
  x: (i: number) => number;
  /** Center of slot i. */
  center: (i: number) => number;
  /** Slot under a plot x, clamped to the data. */
  index: (x: number) => number;
};

/** Category slots across `width`; `gap` is the share of a slot left empty on each side. */
export function band(count: number, width: number, gap: number, maxBar: number): Band {
  const step = count > 0 ? width / count : width;
  const bar = Math.max(1, Math.min(maxBar, step * (1 - 2 * gap)));
  const pad = (step - bar) / 2;
  return {
    step,
    bar,
    x: (i) => i * step + pad,
    center: (i) => i * step + step / 2,
    index: (x) => Math.max(0, Math.min(count - 1, Math.floor(x / step))),
  };
}

const r2 = (v: number) => Math.round(v * 100) / 100;

/** Bars as one path; `round` gives each bar a rounded top of up to that radius. */
export function barsPath(
  rects: ArrayLike<{ x: number; y: number; w: number; h: number } | null>,
  round: number,
): string {
  let d = "";
  for (let i = 0; i < rects.length; i++) {
    const r = rects[i];
    if (!r || r.h <= 0 || r.w <= 0) continue;
    const x = r2(r.x);
    const y = r2(r.y);
    const w = r2(r.w);
    const h = r2(r.h);
    const rad = Math.min(round, w / 2, h);
    if (rad <= 0.5) {
      d += `M${x},${r2(y + h)}V${y}h${w}V${r2(y + h)}Z`;
      continue;
    }
    const k = r2(rad);
    d += `M${x},${r2(y + h)}V${r2(y + k)}a${k},${k} 0 0 1 ${k},${-k}h${r2(w - 2 * k)}a${k},${k} 0 0 1 ${k},${k}V${r2(y + h)}Z`;
  }
  return d;
}

/**
 * Monotone cubic line through the points (d3's curveMonotoneX), split at nulls so
 * missing periods show as gaps.
 */
export function linePath(xs: ArrayLike<number>, ys: ArrayLike<number | null>): string {
  let d = "";
  let run: [number, number][] = [];
  const flush = () => {
    if (run.length > 0) d += monotone(run);
    run = [];
  };
  for (let i = 0; i < xs.length; i++) {
    const y = ys[i];
    if (y == null || !Number.isFinite(y)) flush();
    else run.push([xs[i]!, y]);
  }
  flush();
  return d;
}

/** Closed area under the line down to `baseY`, with the same gaps. */
export function areaPath(xs: ArrayLike<number>, ys: ArrayLike<number | null>, baseY: number) {
  let d = "";
  let run: [number, number][] = [];
  const flush = () => {
    if (run.length > 1) {
      const last = run[run.length - 1]!;
      d += `${monotone(run)}L${r2(last[0])},${r2(baseY)}L${r2(run[0]![0])},${r2(baseY)}Z`;
    }
    run = [];
  };
  for (let i = 0; i < xs.length; i++) {
    const y = ys[i];
    if (y == null || !Number.isFinite(y)) flush();
    else run.push([xs[i]!, y]);
  }
  flush();
  return d;
}

function sign(x: number) {
  return x < 0 ? -1 : 1;
}

function monotone(points: [number, number][]): string {
  const n = points.length;
  const [x0, y0] = points[0]!;
  let d = `M${r2(x0)},${r2(y0)}`;
  if (n === 1) return d;
  if (n === 2) return `${d}L${r2(points[1]![0])},${r2(points[1]![1])}`;
  // Tangents per Fritsch–Carlson / Steffen, as d3-shape's monotoneX.
  const t = new Float64Array(n);
  for (let i = 1; i < n - 1; i++) {
    const [xa, ya] = points[i - 1]!;
    const [xb, yb] = points[i]!;
    const [xc, yc] = points[i + 1]!;
    const h0 = xb - xa;
    const h1 = xc - xb;
    const s0 = (yb - ya) / (h0 || (h1 < 0 ? -0 : 0));
    const s1 = (yc - yb) / (h1 || (h0 < 0 ? -0 : 0));
    const p = (s0 * h1 + s1 * h0) / (h0 + h1);
    t[i] = (sign(s0) + sign(s1)) * Math.min(Math.abs(s0), Math.abs(s1), 0.5 * Math.abs(p)) || 0;
  }
  const end = (i: number, j: number, ti: number) => {
    const h = points[j]![0] - points[i]![0];
    return h ? ((3 * (points[j]![1] - points[i]![1])) / h - ti) / 2 : ti;
  };
  t[0] = end(0, 1, t[1]!);
  t[n - 1] = end(n - 2, n - 1, t[n - 2]!);
  for (let i = 0; i < n - 1; i++) {
    const [xa, ya] = points[i]!;
    const [xb, yb] = points[i + 1]!;
    const dx = (xb - xa) / 3;
    d += `C${r2(xa + dx)},${r2(ya + dx * t[i]!)},${r2(xb - dx)},${r2(yb - dx * t[i + 1]!)},${r2(xb)},${r2(yb)}`;
  }
  return d;
}

/** Indices to label on a category axis so labels at least `minGap` px apart never overlap. */
export function labelIndices(
  count: number,
  step: number,
  labelWidth: (i: number) => number,
  minGap: number,
  aligned?: (i: number, every: number) => boolean,
): number[] {
  if (count === 0) return [];
  let widest = 0;
  for (let i = 0; i < count; i += Math.max(1, Math.floor(count / 24))) {
    widest = Math.max(widest, labelWidth(i));
  }
  const need = widest + minGap;
  let every = 1;
  for (const candidate of [1, 2, 3, 4, 6, 8, 12, 24, 48, 72, 96, 168, 336, 720]) {
    every = candidate;
    if (candidate * step >= need) break;
  }
  if (every * step < need) every = Math.ceil(need / step);
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    if (aligned ? aligned(i, every) : i % every === 0) out.push(i);
  }
  // Drop a label that would collide with the one before it (alignment can bunch them).
  return out.filter((i, k) => k === 0 || (i - out[k - 1]!) * step >= need);
}

/** Approximate rendered width of an 11px tabular label. */
export function textWidth(text: string, px = 11): number {
  return text.length * px * 0.58;
}
