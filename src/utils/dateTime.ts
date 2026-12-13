/**
 * Dates and times as the preferences ask for them. Log times are epoch ms that read the log's own
 * clock as UTC, so printing them as UTC shows what the log says.
 */
import { preferencesState, type DateFormat } from "../store/preferencesStore";

const MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
const WEEKDAYS = "Sun Mon Tue Wed Thu Fri Sat".split(" ");

const two = (n: number) => String(n).padStart(2, "0");

type DateStyle = {
  short: (month: number, day: number) => string;
  full: (year: number, month: number, day: number) => string;
};

const DATE_STYLES = {
  monthDay: {
    short: (m, d) => `${MONTHS[m - 1]} ${d}`,
    full: (y, m, d) => `${MONTHS[m - 1]} ${d}, ${y}`,
  },
  dayMonth: {
    short: (m, d) => `${d} ${MONTHS[m - 1]}`,
    full: (y, m, d) => `${d} ${MONTHS[m - 1]} ${y}`,
  },
  dmy: {
    short: (m, d) => `${two(d)}/${two(m)}`,
    full: (y, m, d) => `${two(d)}/${two(m)}/${y}`,
  },
  mdy: {
    short: (m, d) => `${two(m)}/${two(d)}`,
    full: (y, m, d) => `${two(m)}/${two(d)}/${y}`,
  },
  dots: {
    short: (m, d) => `${two(d)}.${two(m)}.`,
    full: (y, m, d) => `${two(d)}.${two(m)}.${y}`,
  },
  iso: {
    short: (m, d) => `${two(m)}-${two(d)}`,
    full: (y, m, d) => `${y}-${two(m)}-${two(d)}`,
  },
} satisfies Record<Exclude<DateFormat, "system">, DateStyle>;

const systemDay = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});
const systemDate = new Intl.DateTimeFormat(undefined, { timeZone: "UTC" });
const systemLongDay = new Intl.DateTimeFormat(undefined, {
  weekday: "short",
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});

const systemWeekday = new Intl.DateTimeFormat(undefined, { weekday: "short", timeZone: "UTC" });

const weekday = (t: number) =>
  preferencesState.dateFormat === "system"
    ? systemWeekday.format(t)
    : WEEKDAYS[new Date(t).getUTCDay()];

/** "Sep 7". */
export function formatDay(t: number): string {
  const format = preferencesState.dateFormat;
  if (format === "system") return systemDay.format(t);
  const date = new Date(t);
  return DATE_STYLES[format].short(date.getUTCMonth() + 1, date.getUTCDate());
}

/** "Sep 7, 2026". */
export function formatFullDate(t: number, format = preferencesState.dateFormat): string {
  if (format === "system") return systemDate.format(t);
  const date = new Date(t);
  return DATE_STYLES[format].full(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate());
}

/** "Mon Sep 7". */
export function formatWeekdayDay(t: number): string {
  return `${weekday(t)} ${formatDay(t)}`;
}

/** "Mon, Sep 7, 2026". */
export function formatLongDay(t: number): string {
  if (preferencesState.dateFormat === "system") return systemLongDay.format(t);
  return `${weekday(t)}, ${formatFullDate(t)}`;
}

function clock(t: number, rest: (date: Date) => string): string {
  const date = new Date(t);
  const hour = date.getUTCHours();
  if (preferencesState.clock === "24") return two(hour) + rest(date);
  return `${hour % 12 || 12}${rest(date)} ${hour < 12 ? "AM" : "PM"}`;
}

/** "14:33" or "2:33 PM". */
export function formatTime(t: number): string {
  return clock(t, (date) => `:${two(date.getUTCMinutes())}`);
}

/** "14:33:20" or "2:33:20 PM". */
export function formatClock(t: number): string {
  return clock(t, (date) => `:${two(date.getUTCMinutes())}:${two(date.getUTCSeconds())}`);
}

/** "14:00" or "2 PM", with the minutes when there are any. */
export function formatHour(t: number): string {
  return preferencesState.clock === "12" && new Date(t).getUTCMinutes() === 0
    ? clock(t, () => "")
    : formatTime(t);
}

/** "14:00–15:00" or "2 PM–3 PM", the `step` ms from `t` on. */
export function formatTimeRange(t: number, step: number): string {
  const format = step % 3_600_000 === 0 ? formatHour : formatTime;
  return `${format(t)}–${format(t + step)}`;
}

/** A log time as "Sep 7, 14:33:20"; a log line without a time reads "—". */
export function formatMoment(t: number): string {
  return t > 0 ? `${formatDay(t)}, ${formatClock(t)}` : "—";
}

/** The computer's own date and time, for "Generated" notes. */
export function formatNow(): string {
  const now = new Date();
  const t = now.getTime() - now.getTimezoneOffset() * 60_000;
  return `${formatFullDate(t)}, ${formatClock(t)}`;
}
