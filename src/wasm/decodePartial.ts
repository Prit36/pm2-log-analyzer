import type {
  EndpointDetailMerge,
  HourlyBucketPartial,
  HourlyPartial,
  TimelineBucketPartial,
} from "../parser/aggregate";
import type { AggregatedEndpoint, CronEventCompact, LogMethod, LogSummary } from "../parser";
import { bucketValue, RelHist, type RelHistWire } from "../parser/relHist";
import { METHODS } from "../parser";
import { LATENCY_BIN_COUNT } from "../utils/latencyBins";

const MAGIC = 0x504d3250; // PM2P

function u32(view: DataView, o: number): number {
  return view.getUint32(o, true);
}
function f32(view: DataView, o: number): number {
  return view.getFloat32(o, true);
}
function f64(view: DataView, o: number): number {
  return view.getFloat64(o, true);
}

type ReadBytesResult = {
  bytes: Uint8Array;
  next: number;
};

function readBytes(buf: Uint8Array, view: DataView, o: number): ReadBytesResult {
  const len = u32(view, o);
  o += 4;
  return { bytes: buf.subarray(o, o + len), next: o + len };
}

type DecodedSketch = {
  sketch: RelHistWire;
  next: number;
};

function decodeSketchAt(view: DataView, o: number): DecodedSketch {
  const count = u32(view, o);
  const n = u32(view, 4 + o);
  const buckets: [number, number][] = [];
  let cur = o + 8;
  for (let i = 0; i < n; i++) {
    const k = view.getInt32(cur, true);
    const c = u32(view, cur + 4);
    buckets.push([k, c]);
    cur += 8;
  }
  return { sketch: { buckets, count }, next: cur };
}

const HOURLY_MAGIC = 0x504d3248;

export function decodeHourlyWire(buf: Uint8Array): HourlyPartial {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (buf.byteLength < 8 || u32(view, 0) !== HOURLY_MAGIC) throw new Error("bad PM2H magic");
  const version = view.getUint16(4, true);
  if (version !== 1) throw new Error(`unsupported PM2H version ${version}`);
  const bucketCount = view.getUint16(6, true);
  if (bucketCount !== 24) throw new Error(`unsupported PM2H bucket count ${bucketCount}`);

  const buckets: HourlyBucketPartial[] = [];
  let o = 8;
  for (let i = 0; i < bucketCount; i++) {
    const count = u32(view, o);
    const errorCount = u32(view, o + 4);
    const sum = f64(view, o + 8);
    const max = f32(view, o + 16);
    o += 24;
    const { sketch, next } = decodeSketchAt(view, o);
    o = next;
    buckets.push({ count, errorCount, sum, max, sketch });
  }
  if (o !== buf.byteLength) throw new Error("trailing PM2H bytes");
  return { buckets };
}

const dec = new TextDecoder();
/** Keeps a leading byte order mark, which belongs to the first path. */
const pathsDecoder = new TextDecoder("utf-8", { ignoreBOM: true });

/** API rows as columns, which cost far less to post to another thread than objects. */
export type ApiColumns = {
  /** Index into METHODS, per row. */
  methods: Uint8Array<ArrayBuffer>;
  /** Paths joined by newlines; a path comes from one log line, so it has none. */
  paths: string;
  /** API_FIELDS numbers per row, in the order `apiFromColumns` reads them. */
  numbers: Float64Array<ArrayBuffer>;
  /** LATENCY_BIN_COUNT latency histogram counts per row. */
  bins: Uint32Array<ArrayBuffer>;
};

const API_FIELDS = 9;

export const EMPTY_API_COLUMNS: ApiColumns = {
  methods: new Uint8Array(0),
  paths: "",
  numbers: new Float64Array(0),
  bins: new Uint32Array(0),
};

/** Rebuild API rows from columns. */
export function apiFromColumns({
  methods,
  paths,
  numbers,
  bins,
}: ApiColumns): AggregatedEndpoint[] {
  const api: AggregatedEndpoint[] = [];
  let start = 0;
  for (let row = 0; row < methods.length; row++) {
    let end = paths.indexOf("\n", start);
    if (end < 0) end = paths.length;
    const path = paths.slice(start, end);
    start = end + 1;
    const method = METHODS[methods[row]!]!;
    const n = row * API_FIELDS;
    api.push({
      key: method + " " + path,
      method,
      path,
      count: numbers[n]!,
      avgMs: numbers[n + 1]!,
      p50Ms: numbers[n + 2]!,
      p90Ms: numbers[n + 3]!,
      p95Ms: numbers[n + 4]!,
      p99Ms: numbers[n + 5]!,
      minMs: numbers[n + 6]!,
      maxMs: numbers[n + 7]!,
      errorCount: numbers[n + 8]!,
      latencyBins: bins.subarray(row * LATENCY_BIN_COUNT, (row + 1) * LATENCY_BIN_COUNT),
    });
  }
  return api;
}

/** Byte size of one row in pm2-core's `merge_pm2_columns` output. */
const MERGED_ROW_BYTES = 64;
/** pm2-core's bucket key for a quantile no bucket reaches. */
const NO_KEY = -0x80000000;

/**
 * API columns from pm2-core's `merge_pm2_columns`, which merges the shard partials'
 * endpoints and picks each quantile's bucket key; the keys become values here, with the
 * same `bucketValue` as the rest of the browser code.
 */
export function apiColumnsFromMerge(merged: Uint8Array): ApiColumns {
  const view = new DataView(merged.buffer, merged.byteOffset, merged.byteLength);
  const rows = u32(view, 0);
  const methods = new Uint8Array(rows);
  const numbers = new Float64Array(rows * API_FIELDS);
  let o = 4;
  for (let r = 0; r < rows; r++, o += MERGED_ROW_BYTES) {
    methods[r] = merged[o]!;
    const c = f64(view, o + 8);
    const sketchCount = f64(view, o + 40);
    const n = r * API_FIELDS;
    numbers[n] = c;
    numbers[n + 1] = c ? f64(view, o + 16) / c : 0;
    for (let q = 0; q < 4; q++) {
      const key = view.getInt32(o + 48 + q * 4, true);
      numbers[n + 2 + q] = sketchCount === 0 || key === NO_KEY ? 0 : bucketValue(key);
    }
    numbers[n + 6] = c ? f32(view, o + 24) : 0;
    numbers[n + 7] = c ? f32(view, o + 28) : 0;
    numbers[n + 8] = f64(view, o + 32);
  }
  // Each row's latency bins follow the rows, then the paths.
  // A slice is aligned for the typed view; Wasm and every browser are little-endian.
  const bins = new Uint32Array(merged.slice(o, o + rows * LATENCY_BIN_COUNT * 4).buffer);
  o += bins.byteLength;
  return { methods, paths: pathsDecoder.decode(merged.subarray(o)), numbers, bins };
}

/** Summary over every PM2P partial, or null when none carries one or `withSummary` is off. */
export function mergePm2Summary(wires: Uint8Array[], withSummary: boolean): LogSummary | null {
  let matched = 0;
  let unmatched = 0;
  let sketch: RelHist | null = null;
  let sum = 0;
  let max = 0;
  let errors = 0;
  let slow = 0;
  for (const buf of wires) {
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    if (u32(view, 0) !== MAGIC) throw new Error("bad PM2P magic");
    const version = view.getUint16(4, true);
    if (version !== 1) throw new Error(`unsupported PM2P version ${version}`);
    const flags = buf[7]!;
    matched += u32(view, 12);
    unmatched += u32(view, 16);
    if (!(flags & 1) || !withSummary) continue;
    sum += f64(view, 20);
    const shardMax = f32(view, 28);
    if (shardMax > max) max = shardMax;
    errors += u32(view, 32);
    slow += u32(view, 36);
    sketch ??= new RelHist();
    sketch.mergeWire(decodeSketchAt(view, 44).sketch); // 40: sketch length
  }
  return sketch
    ? {
        matched,
        unmatched,
        max,
        avg: matched ? sum / matched : 0,
        p95Ms: matched ? sketch.quantile(0.95) : 0,
        errors,
        slow,
      }
    : null;
}

export function decodeCronWire(buf: Uint8Array): CronEventCompact[] {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let o = 0;
  const n = u32(view, o);
  o += 4;
  const out: CronEventCompact[] = [];
  const eventNames = ["start", "done", "fail"] as const;
  for (let i = 0; i < n; i++) {
    const event = eventNames[buf[o]!] ?? "start";
    o += 1;
    const nameR = readBytes(buf, view, o);
    o = nameR.next;
    const hasTs = buf[o]!;
    o += 1;
    let ts: string | undefined;
    if (hasTs) {
      const tsR = readBytes(buf, view, o);
      o = tsR.next;
      ts = dec.decode(tsR.bytes);
    }
    const hasDur = buf[o]!;
    o += 1;
    let durationMs: number | undefined;
    if (hasDur) {
      durationMs = f32(view, o);
      o += 4;
    }
    const ev: CronEventCompact = { event, name: dec.decode(nameR.bytes) };
    if (ts !== undefined) ev.ts = ts;
    if (durationMs !== undefined) ev.durationMs = durationMs;
    out.push(ev);
  }
  return out;
}

export function decodeUnmatchedWire(buf: Uint8Array): string[] {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let o = 0;
  const n = u32(view, o);
  o += 4;
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    const r = readBytes(buf, view, o);
    o = r.next;
    out.push(dec.decode(r.bytes));
  }
  return out;
}

export const DAILY_MAGIC = 0x504d3244; // PM2D

export type DailyBucketPartial = {
  date: string;
  count: number;
  errorCount: number;
  slowCount: number;
  sum: number;
  max: number;
  sketch: RelHistWire;
  hourly: HourlyBucketPartial[];
};

export type DailyPartial = {
  days: DailyBucketPartial[];
};

/** Decode `store::encode_timeline`: one endpoint's (date, hour) buckets from one shard. */
export function decodeTimelineWire(buf: Uint8Array): TimelineBucketPartial[] {
  const buckets: TimelineBucketPartial[] = [];
  readTimeline(buf, new DataView(buf.buffer, buf.byteOffset, buf.byteLength), (bucket) =>
    buckets.push(bucket),
  );
  return buckets;
}

/** Decode `store::encode_detail`: one shard's buckets, statuses and paths of one endpoint. */
export function decodeEndpointDetailWire(buf: Uint8Array, into: EndpointDetailMerge): void {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let o = readTimeline(buf, view, (bucket) => into.addBucket(bucket));
  const statusCount = u32(view, o);
  o += 4;
  for (let i = 0; i < statusCount; i++) {
    const status = view.getUint16(o, true);
    const count = u32(view, o + 4);
    const sum = f64(view, o + 8);
    const min = f32(view, o + 16);
    const max = f32(view, o + 20);
    const { sketch, next } = decodeSketchAt(view, o + 28); // + 24: sketch length
    o = next;
    into.addStatus(status, count, sum, min, max, sketch);
  }
  const pathCount = u32(view, o);
  o += 4;
  for (let i = 0; i < pathCount; i++) {
    const length = u32(view, o + 36);
    into.addPath(
      dec.decode(buf.subarray(o + 40, o + 40 + length)),
      u32(view, o),
      u32(view, o + 4),
      u32(view, o + 8),
      f64(view, o + 12),
      f32(view, o + 20),
      f32(view, o + 24),
      u32(view, o + 28),
      u32(view, o + 32),
    );
    o += 40 + length;
  }
}

/** Read the buckets of `store::encode_timeline` at the start of `buf`; returns where they end. */
function readTimeline(
  buf: Uint8Array,
  view: DataView,
  onBucket: (bucket: TimelineBucketPartial) => void,
): number {
  const n = u32(view, 0);
  let o = 4;
  for (let i = 0; i < n; i++) {
    const date = buf[o] === 1 ? dec.decode(buf.subarray(o + 1, o + 11)) : null;
    const hour = buf[o + 11]!;
    const count = u32(view, o + 12);
    const errorCount = u32(view, o + 16);
    const slowCount = u32(view, o + 20);
    const sum = f64(view, o + 24);
    const max = f32(view, o + 32);
    const { sketch, next } = decodeSketchAt(view, o + 40); // + 4: sketch length
    o = next;
    onBucket({ date, hour, count, errorCount, slowCount, sum, max, sketch });
  }
  return o;
}

export function decodeDatesWire(buf: Uint8Array): string[] {
  if (buf.byteLength < 4) return [];
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const count = u32(view, 0);
  let o = 4;
  const dates: string[] = [];
  for (let i = 0; i < count; i++) {
    const r = readBytes(buf, view, o);
    o = r.next;
    dates.push(dec.decode(r.bytes));
  }
  return dates;
}

export function decodeDailyWire(buf: Uint8Array): DailyPartial {
  if (buf.byteLength === 0) return { days: [] };
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (buf.byteLength < 8 || u32(view, 0) !== DAILY_MAGIC) throw new Error("bad PM2D magic");
  const version = view.getUint16(4, true);
  if (version !== 1) throw new Error(`unsupported PM2D version ${version}`);
  const dayCount = view.getUint16(6, true);

  const days: DailyBucketPartial[] = [];
  let o = 8;
  for (let i = 0; i < dayCount; i++) {
    const dateBytes = buf.subarray(o, o + 10);
    const date = dec.decode(dateBytes);
    o += 12; // 10 bytes date + 2 bytes pad
    const count = u32(view, o);
    const errorCount = u32(view, o + 4);
    const slowCount = u32(view, o + 8);
    const sum = f64(view, o + 12);
    const max = f32(view, o + 20);
    o += 28; // 24 + 4 for skLen
    const { sketch, next } = decodeSketchAt(view, o);
    o = next;

    const hourly: HourlyBucketPartial[] = [];
    for (let h = 0; h < 24; h++) {
      const hCount = u32(view, o);
      const hError = u32(view, o + 4);
      const hSum = f64(view, o + 8);
      const hMax = f32(view, o + 16);
      o += 24; // 20 + 4 for hSkLen
      const { sketch: hSketch, next: hNext } = decodeSketchAt(view, o);
      o = hNext;
      hourly.push({ count: hCount, errorCount: hError, sum: hSum, max: hMax, sketch: hSketch });
    }

    days.push({ date, count, errorCount, slowCount, sum, max, sketch, hourly });
  }

  return { days };
}

export function methodsFromMask(mask: number): LogMethod[] {
  const out: LogMethod[] = [];
  for (let i = 0; i < METHODS.length; i++) {
    if (mask & (1 << i)) out.push(METHODS[i]!);
  }
  return out.sort((a, b) => a.localeCompare(b));
}

export function normalizeModeCode(mode: string): number {
  if (mode === "stripQuery") return 1;
  if (mode === "collapseIds") return 2;
  return 0;
}

export function statusFamilyCode(family: string): number {
  if (family === "2xx") return 2;
  if (family === "3xx") return 3;
  if (family === "4xx") return 4;
  if (family === "5xx") return 5;
  return 0;
}
