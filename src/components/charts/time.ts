/** Timeline helpers. Log times carry no zone, so every bucket is read and shown as UTC. */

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

const dayFormat = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});
const longDayFormat = new Intl.DateTimeFormat(undefined, {
  weekday: "short",
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});
const hourFormat = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
  timeZone: "UTC",
});
const weekdayFormat = new Intl.DateTimeFormat(undefined, { weekday: "short", timeZone: "UTC" });

export function formatDay(t: number): string {
  return dayFormat.format(t);
}

export function formatWeekdayDay(t: number): string {
  return `${weekdayFormat.format(t)} ${dayFormat.format(t)}`;
}

const clockFormat = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
  timeZone: "UTC",
});

/** "14:33:20". */
export function formatClock(t: number): string {
  return clockFormat.format(t);
}

/** "Sep 7, 14:33:20"; a log line without a time reads "—". */
export function formatMoment(t: number): string {
  return t > 0 ? `${dayFormat.format(t)}, ${clockFormat.format(t)}` : "—";
}

/** Axis tick: days show the date; hours show the time, and the date at midnight. */
export function timeTick(granularity: Granularity, multiDay: boolean) {
  return (t: number) => {
    if (granularity === "day") return dayFormat.format(t);
    if (multiDay && t % DAY_MS === 0) return dayFormat.format(t);
    return hourFormat.format(t);
  };
}

export function timeTitle(t: number, granularity: Granularity, step = HOUR_MS): string {
  if (granularity === "day") return longDayFormat.format(t);
  return `${longDayFormat.format(t)} · ${hourFormat.format(t)}–${hourFormat.format(t + step)}`;
}

/** Hourly views stay readable up to two weeks; past that only days are offered. */
export const MAX_HOURLY_SPAN = 14 * DAY_MS;

/** Hours for up to a week of data, days beyond that. */
export function defaultGranularity(firstT: number, lastT: number): Granularity {
  return lastT - firstT <= 7 * DAY_MS ? "hour" : "day";
}

/**
 * Points every `step` from the first to the last, so quiet periods show as empty
 * rather than being skipped. Left as is when that would mean too many points.
 */
export function fillGaps<T extends { t: number }>(
  points: T[],
  step: number,
  empty: (t: number) => T,
): T[] {
  if (points.length < 2) return points;
  const first = points[0]!.t;
  const last = points[points.length - 1]!.t;
  if ((last - first) / step > 2_000) return points;
  const out: T[] = [];
  let index = 0;
  for (let t = first; t <= last; t += step) {
    if (index < points.length && points[index]!.t === t) out.push(points[index++]!);
    else out.push(empty(t));
  }
  return out;
}
