import { percentile, sortAsc } from "./percentiles";
import { makeRelHist, RelHist, type RelHistWire } from "./relHist";
import type {
  CronAggregated,
  CronEventCompact,
  DaySummary,
  EndpointDetail,
  EndpointStatus,
  EndpointTimeline,
  HourlyBucket,
  ParseOptions,
} from "./types";

export type HourlyBucketPartial = {
  count: number;
  errorCount: number;
  sum: number;
  max: number;
  sketch: RelHistWire;
};

export type HourlyPartial = {
  buckets: HourlyBucketPartial[];
};

function sketchQuantile(sketch: RelHist, q: number, n: number): number {
  if (n === 0) return 0;
  return sketch.quantile(q);
}

// ── Cron ────────────────────────────────────────────────────────────────────

type CronBucket = {
  name: string;
  starts: number;
  durations: number[];
  fails: number;
  lastRunTs?: string;
  lastDurationMs?: number;
};

function getOrCreateCronBucket(map: Map<string, CronBucket>, name: string): CronBucket {
  let bucket = map.get(name);
  if (bucket) return bucket;
  bucket = { name, starts: 0, durations: [], fails: 0 };
  map.set(name, bucket);
  return bucket;
}

function resolveCronDuration(
  ev: CronEventCompact,
  startMap: Map<string, string | undefined>,
  minMs: number,
): number | undefined {
  if (ev.durationMs !== undefined) return ev.durationMs >= minMs ? ev.durationMs : undefined;
  const startTs = startMap.get(ev.name);
  if (!startTs || !ev.ts) return undefined;
  const s = Date.parse(startTs.replace(" ", "T"));
  const e = Date.parse(ev.ts.replace(" ", "T"));
  if (Number.isNaN(s) || Number.isNaN(e) || e < s) return undefined;
  const dur = e - s;
  return dur >= minMs ? dur : undefined;
}

function handleCronStart(
  bucket: CronBucket,
  ev: CronEventCompact,
  startMap: Map<string, string | undefined>,
): void {
  bucket.starts++;
  startMap.set(ev.name, ev.ts);
}

function handleCronCompletion(
  bucket: CronBucket,
  ev: CronEventCompact,
  startMap: Map<string, string | undefined>,
  minMs: number,
): void {
  const dur = resolveCronDuration(ev, startMap, minMs);
  startMap.delete(ev.name);
  if (dur !== undefined) {
    bucket.durations.push(dur);
    // Rotated logs may come newest first.
    if (!ev.ts || !bucket.lastRunTs || ev.ts >= bucket.lastRunTs) {
      bucket.lastDurationMs = dur;
      if (ev.ts) bucket.lastRunTs = ev.ts;
    }
  }
  if (ev.event === "fail") bucket.fails++;
}

function buildCronRows(
  map: Map<string, CronBucket>,
  cronShowFailedOnly: boolean,
): CronAggregated[] {
  const out: CronAggregated[] = [];
  for (const b of map.values()) {
    if (cronShowFailedOnly && b.fails === 0) continue;
    const sorted = sortAsc(b.durations);
    const runs = sorted.length;
    const sum = sorted.reduce((a, x) => a + x, 0);
    const row: CronAggregated = {
      name: b.name,
      runs,
      starts: b.starts,
      fails: b.fails,
      avgMs: runs ? sum / runs : 0,
      p50Ms: percentile(sorted, 50),
      p90Ms: percentile(sorted, 90),
      p95Ms: percentile(sorted, 95),
      p99Ms: percentile(sorted, 99),
      minMs: sorted[0] ?? 0,
      maxMs: sorted[runs - 1] ?? 0,
    };
    if (b.lastRunTs !== undefined) row.lastRunTs = b.lastRunTs;
    if (b.lastDurationMs !== undefined) row.lastDurationMs = b.lastDurationMs;
    out.push(row);
  }
  return out;
}

export function aggregateCron(events: CronEventCompact[], options: ParseOptions): CronAggregated[] {
  const q = options.cronQuery.trim().toLowerCase();
  const minMs = options.cronMinMs;
  const dateFilter = options.dateFilter && options.dateFilter !== "all" ? options.dateFilter : null;
  const map = new Map<string, CronBucket>();
  const startMap = new Map<string, string | undefined>();

  for (const ev of events) {
    if (q && !ev.name.toLowerCase().includes(q)) continue;
    if (dateFilter && ev.ts && !ev.ts.startsWith(dateFilter)) {
      // A run that ends on the filtered day may have started before midnight.
      if (ev.event === "start") startMap.set(ev.name, ev.ts);
      else startMap.delete(ev.name);
      continue;
    }
    const bucket = getOrCreateCronBucket(map, ev.name);
    if (ev.event === "start") handleCronStart(bucket, ev, startMap);
    else handleCronCompletion(bucket, ev, startMap, minMs);
  }

  return buildCronRows(map, options.cronShowFailedOnly);
}

export function mergeHourlyPartials(partials: HourlyPartial[]): HourlyPartial {
  const buckets = Array.from({ length: 24 }, () => ({
    count: 0,
    errorCount: 0,
    sum: 0,
    max: 0,
    sketch: makeRelHist(),
  }));
  for (const partial of partials) {
    for (let hour = 0; hour < 24; hour++) {
      const source = partial.buckets[hour];
      if (!source) continue;
      const target = buckets[hour]!;
      target.count += source.count;
      target.errorCount += source.errorCount;
      target.sum += source.sum;
      if (source.max > target.max) target.max = source.max;
      target.sketch.mergeWire(source.sketch);
    }
  }
  return {
    buckets: buckets.map((bucket) => ({
      count: bucket.count,
      errorCount: bucket.errorCount,
      sum: bucket.sum,
      max: bucket.max,
      sketch: bucket.sketch.toWire(),
    })),
  };
}

export type DayMerged = {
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
  days: DayMerged[];
};

export type MergedDailyResult = DailyPartial;

function ensureDayEntry(
  map: Map<
    string,
    {
      date: string;
      count: number;
      errorCount: number;
      slowCount: number;
      sum: number;
      max: number;
      sketch: RelHist;
      hourly: { count: number; errorCount: number; sum: number; max: number; sketch: RelHist }[];
    }
  >,
  date: string,
) {
  let target = map.get(date);
  if (target) return target;
  target = {
    date,
    count: 0,
    errorCount: 0,
    slowCount: 0,
    sum: 0,
    max: 0,
    sketch: makeRelHist(),
    hourly: Array.from({ length: 24 }, () => ({
      count: 0,
      errorCount: 0,
      sum: 0,
      max: 0,
      sketch: makeRelHist(),
    })),
  };
  map.set(date, target);
  return target;
}

function mergeDayFromPartial(target: ReturnType<typeof ensureDayEntry>, d: DayMerged): void {
  target.count += d.count;
  target.errorCount += d.errorCount;
  target.slowCount += d.slowCount;
  target.sum += d.sum;
  if (d.max > target.max) target.max = d.max;
  target.sketch.mergeWire(d.sketch);
  for (let h = 0; h < 24; h++) {
    const srcH = d.hourly[h];
    if (!srcH) continue;
    const tgtH = target.hourly[h]!;
    tgtH.count += srcH.count;
    tgtH.errorCount += srcH.errorCount;
    tgtH.sum += srcH.sum;
    if (srcH.max > tgtH.max) tgtH.max = srcH.max;
    tgtH.sketch.mergeWire(srcH.sketch);
  }
}

export function mergeDailyPartials(partials: DailyPartial[]): MergedDailyResult {
  const map = new Map<string, ReturnType<typeof ensureDayEntry>>();

  for (const partial of partials) {
    for (const d of partial.days) {
      const target = ensureDayEntry(map, d.date);
      mergeDayFromPartial(target, d);
    }
  }

  const days = Array.from(map.values()).map((target) => ({
    date: target.date,
    count: target.count,
    errorCount: target.errorCount,
    slowCount: target.slowCount,
    sum: target.sum,
    max: target.max,
    sketch: target.sketch.toWire(),
    hourly: target.hourly.map((h) => ({
      count: h.count,
      errorCount: h.errorCount,
      sum: h.sum,
      max: h.max,
      sketch: h.sketch.toWire(),
    })),
  }));

  days.sort((a, b) => a.date.localeCompare(b.date));
  return { days };
}

export function finalizeDailyStats(partial: MergedDailyResult): DaySummary[] {
  return partial.days.map((d) => {
    const sk = RelHist.fromWire(d.sketch);
    const hourlyStats: HourlyBucket[] = d.hourly.map((h, hour) => {
      const hSk = RelHist.fromWire(h.sketch);
      return {
        hour,
        label: `${String(hour).padStart(2, "0")}:00`,
        count: h.count,
        errorCount: h.errorCount,
        avgMs: h.count > 0 ? Math.round(h.sum / h.count) : 0,
        p95Ms: Math.round(sketchQuantile(hSk, 0.95, h.count)),
        p99Ms: Math.round(sketchQuantile(hSk, 0.99, h.count)),
        maxMs: Math.round(h.max),
      };
    });

    return {
      date: d.date,
      count: d.count,
      errorCount: d.errorCount,
      slowCount: d.slowCount,
      avgMs: d.count > 0 ? Math.round(d.sum / d.count) : 0,
      p95Ms: Math.round(sketchQuantile(sk, 0.95, d.count)),
      p99Ms: Math.round(sketchQuantile(sk, 0.99, d.count)),
      maxMs: Math.round(d.max),
      hourlyStats,
    };
  });
}

/** One shard's hits of one endpoint in one hour of one date (`date` null: undated lines). */
export type TimelineBucketPartial = HourlyBucketPartial & {
  date: string | null;
  hour: number;
  slowCount: number;
};

type TimelineAcc = { count: number; errorCount: number; sum: number; max: number; sketch: RelHist };

function timelineAcc(): TimelineAcc {
  return { count: 0, errorCount: 0, sum: 0, max: 0, sketch: makeRelHist() };
}

function addTimelineBucket(acc: TimelineAcc, bucket: TimelineBucketPartial): void {
  acc.count += bucket.count;
  acc.errorCount += bucket.errorCount;
  acc.sum += bucket.sum;
  if (bucket.max > acc.max) acc.max = bucket.max;
  acc.sketch.mergeWire(bucket.sketch);
}

function timelineHour(hour: number, acc: TimelineAcc | undefined): HourlyBucket {
  const count = acc?.count ?? 0;
  return {
    hour,
    label: `${String(hour).padStart(2, "0")}:00`,
    count,
    errorCount: acc?.errorCount ?? 0,
    avgMs: acc && count > 0 ? Math.round(acc.sum / count) : 0,
    p95Ms: acc ? Math.round(sketchQuantile(acc.sketch, 0.95, count)) : 0,
    p99Ms: acc ? Math.round(sketchQuantile(acc.sketch, 0.99, count)) : 0,
    maxMs: acc ? Math.round(acc.max) : 0,
  };
}

/**
 * Every shard's (date, hour) buckets for one endpoint → its days (with their hours) and
 * hour-of-day profile, as `finalizeDailyStats` / `finalizeHourlyStats` give the dashboard.
 * Only touched hours get a sketch.
 */
export function mergeTimelineBuckets(buckets: TimelineBucketPartial[]): EndpointTimeline {
  const profile: (TimelineAcc | undefined)[] = [];
  const days = new Map<
    string,
    { total: TimelineAcc; slowCount: number; hours: (TimelineAcc | undefined)[] }
  >();
  for (const bucket of buckets) {
    if (bucket.hour < 24) addTimelineBucket((profile[bucket.hour] ??= timelineAcc()), bucket);
    if (bucket.date === null) continue;
    let day = days.get(bucket.date);
    if (!day) {
      day = { total: timelineAcc(), slowCount: 0, hours: [] };
      days.set(bucket.date, day);
    }
    addTimelineBucket(day.total, bucket);
    day.slowCount += bucket.slowCount;
    if (bucket.hour < 24) addTimelineBucket((day.hours[bucket.hour] ??= timelineAcc()), bucket);
  }
  const dailyStats: DaySummary[] = [];
  for (const [date, { total, slowCount, hours }] of days) {
    dailyStats.push({
      date,
      count: total.count,
      errorCount: total.errorCount,
      slowCount,
      avgMs: total.count > 0 ? Math.round(total.sum / total.count) : 0,
      p95Ms: Math.round(sketchQuantile(total.sketch, 0.95, total.count)),
      p99Ms: Math.round(sketchQuantile(total.sketch, 0.99, total.count)),
      maxMs: Math.round(total.max),
      hourlyStats: Array.from({ length: 24 }, (_, hour) => timelineHour(hour, hours[hour])),
    });
  }
  dailyStats.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return {
    dailyStats,
    hourlyStats: Array.from({ length: 24 }, (_, hour) => timelineHour(hour, profile[hour])),
  };
}

type StatusAcc = { count: number; sum: number; min: number; max: number; sketch: RelHist };

/**
 * Every shard's detail of one endpoint (`decodeEndpointDetailWire`), merged into what
 * `finish` returns. Paths are kept in columns, so a million of them never become objects.
 */
export class EndpointDetailMerge {
  private readonly timeline: TimelineBucketPartial[] = [];
  private readonly statuses = new Map<number, StatusAcc>();
  private readonly index = new Map<string, number>();
  private readonly path: string[] = [];
  private readonly count: number[] = [];
  private readonly clientErrors: number[] = [];
  private readonly serverErrors: number[] = [];
  private readonly sum: number[] = [];
  private readonly min: number[] = [];
  private readonly max: number[] = [];
  private readonly first: number[] = [];
  private readonly last: number[] = [];

  addBucket(bucket: TimelineBucketPartial): void {
    this.timeline.push(bucket);
  }

  addStatus(
    status: number,
    count: number,
    sum: number,
    min: number,
    max: number,
    sketch: RelHistWire,
  ): void {
    let acc = this.statuses.get(status);
    if (!acc) {
      acc = { count: 0, sum: 0, min: Infinity, max: 0, sketch: makeRelHist() };
      this.statuses.set(status, acc);
    }
    acc.count += count;
    acc.sum += sum;
    acc.min = Math.min(acc.min, min);
    acc.max = Math.max(acc.max, max);
    acc.sketch.mergeWire(sketch);
  }

  /** `first` and `last` are `YYYYMMDD * 32 + hour`, 0 without a dated request. */
  addPath(
    path: string,
    count: number,
    clientErrors: number,
    serverErrors: number,
    sum: number,
    min: number,
    max: number,
    first: number,
    last: number,
  ): void {
    let at = this.index.get(path);
    if (at === undefined) {
      at = this.path.push(path) - 1;
      this.index.set(path, at);
      this.count.push(count);
      this.clientErrors.push(clientErrors);
      this.serverErrors.push(serverErrors);
      this.sum.push(sum);
      this.min.push(min);
      this.max.push(max);
      this.first.push(first);
      this.last.push(last);
      return;
    }
    this.count[at]! += count;
    this.clientErrors[at]! += clientErrors;
    this.serverErrors[at]! += serverErrors;
    this.sum[at]! += sum;
    this.min[at] = Math.min(this.min[at]!, min);
    this.max[at] = Math.max(this.max[at]!, max);
    if (first > 0 && (this.first[at] === 0 || first < this.first[at]!)) this.first[at] = first;
    this.last[at] = Math.max(this.last[at]!, last);
  }

  finish(): EndpointDetail {
    const statuses: EndpointStatus[] = [];
    for (const [status, acc] of this.statuses) {
      const [p50, , p95, p99] = acc.sketch.quantiles4();
      statuses.push({
        status,
        count: acc.count,
        avgMs: acc.count > 0 ? acc.sum / acc.count : 0,
        minMs: acc.min,
        p50Ms: p50,
        p95Ms: p95,
        p99Ms: p99,
        maxMs: acc.max,
      });
    }
    statuses.sort((a, b) => b.count - a.count || a.status - b.status);

    const { path, count } = this;
    const order = new Uint32Array(path.length);
    for (let i = 0; i < order.length; i++) order[i] = i;
    order.sort((a, b) => count[b]! - count[a]! || (path[a]! < path[b]! ? -1 : 1));
    const pick = (from: number[], to: Float64Array | Uint32Array) => {
      for (let i = 0; i < order.length; i++) to[i] = from[order[i]!]!;
      return to;
    };
    const n = order.length;
    const avgMs = new Float64Array(n);
    for (let i = 0; i < n; i++) avgMs[i] = this.sum[order[i]!]! / this.count[order[i]!]!;
    return {
      timeline: mergeTimelineBuckets(this.timeline),
      statuses,
      paths: {
        path: Array.from(order, (i) => path[i]!),
        count: pick(count, new Uint32Array(n)),
        clientErrors: pick(this.clientErrors, new Uint32Array(n)),
        serverErrors: pick(this.serverErrors, new Uint32Array(n)),
        avgMs,
        minMs: pick(this.min, new Float64Array(n)),
        maxMs: pick(this.max, new Float64Array(n)),
        firstSeen: pick(this.first, new Uint32Array(n)),
        lastSeen: pick(this.last, new Uint32Array(n)),
      },
    };
  }
}

export function finalizeHourlyStats(partial: HourlyPartial): HourlyBucket[] {
  return partial.buckets.map((bucket, hour) => {
    const sketch = RelHist.fromWire(bucket.sketch);
    return {
      hour,
      label: `${String(hour).padStart(2, "0")}:00`,
      count: bucket.count,
      errorCount: bucket.errorCount,
      avgMs: bucket.count > 0 ? Math.round(bucket.sum / bucket.count) : 0,
      p95Ms: Math.round(sketchQuantile(sketch, 0.95, bucket.count)),
      p99Ms: Math.round(sketchQuantile(sketch, 0.99, bucket.count)),
      maxMs: Math.round(bucket.max),
    };
  });
}
