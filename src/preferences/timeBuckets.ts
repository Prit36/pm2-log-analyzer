/** Timeline helpers. Log times carry no zone, so every bucket is read and shown as UTC. */
import { formatDay, formatHour, formatLongDay, formatTimeRange } from "./dates";

export type Granularity = "hour" | "day";

export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;

/** Epoch ms of "YYYY-MM-DD" or "YYYY-MM-DD HH:00" read as UTC; null if malformed. */
export function bucketTime(label: string): number | null {
  const y = Number(label.slice(0, 4));
  const m = Number(label.slice(5, 7));
  const d = Number(label.slice(8, 10));
  const h = label.length >= 13 ? Number(label.slice(11, 13)) : 0;
  if (!y || !m || !d || !Number.isFinite(h)) return null;
  return Date.UTC(y, m - 1, d, h);
}

/** Axis tick: days show the date; hours show the time, and the date at midnight. */
export function timeTick(granularity: Granularity, multiDay: boolean) {
  return (t: number) => {
    if (granularity === "day") return formatDay(t);
    if (multiDay && t % DAY_MS === 0) return formatDay(t);
    return formatHour(t);
  };
}

export function timeTitle(t: number, granularity: Granularity, step = HOUR_MS): string {
  if (granularity === "day") return formatLongDay(t);
  return `${formatLongDay(t)} · ${formatTimeRange(t, step)}`;
}

/** Hourly views stay readable up to two weeks; past that only days are offered. */
export const MAX_HOURLY_SPAN = 14 * DAY_MS;

/** Hours for up to a week of data, days beyond that. */
export function defaultGranularity(firstT: number, lastT: number): Granularity {
  return lastT - firstT <= 7 * DAY_MS ? "hour" : "day";
}

/**
 * Points every `step` from the first, or an earlier `start`, to the last, so quiet periods show
 * as empty rather than being skipped. Left as is when that would mean more than `limit` points.
 */
export function fillGaps<T extends { t: number }>(
  points: T[],
  step: number,
  empty: (t: number) => T,
  { start = points[0]?.t ?? 0, limit = 2_000 } = {},
): T[] {
  if (points.length === 0) return points;
  const last = points[points.length - 1]!.t;
  if ((last - start) / step > limit) return points;
  const out: T[] = [];
  let index = 0;
  for (let t = start; t <= last; t += step) {
    if (index < points.length && points[index]!.t === t) out.push(points[index++]!);
    else out.push(empty(t));
  }
  return out;
}
