/** The look of every report: palette, number and date formats, and the styles of a workbook. */
import type { LogKind } from "../logs/kind";
import type { TagTone } from "../logs/tones";
import { preferencesStore } from "../preferences/preferences";
import type { Book, BookDesign, Style } from "./xlsx";

const FONT = "Calibri";
export const MONO = "Consolas";
const FONT_SIZE = 10;

/** The modes' colors, as the dashboards draw them. */
const ACCENT: Record<LogKind, string> = { pm2: "257DE0", mongo: "059669", nginx: "6A4CE2" };
export const KIND_NAME: Record<LogKind, string> = { pm2: "PM2", mongo: "MongoDB", nginx: "Nginx" };

export const INK = "0F172A";
export const TEXT = "1E293B";
export const SECONDARY = "475569";
export const MUTED = "64748B";
export const FAINT = "94A3B8";
export const LINE = "E2E8F0";
export const RULE = "CBD5E1";
export const CANVAS = "F5F7FA";
export const HEAD_FILL = "F1F5F9";
/** Chart colors for errors and for the slowest percentile. */
export const ERROR = "DC3C3D";
export const WARN = "F2A600";

/** Text colors for good, warning and bad figures. */
export const TONE = { good: "059669", warn: "D97706", bad: "E11D48" } as const;
export type Tone = keyof typeof TONE | "accent";

/** The app's tag colors: soft fill, strong text. */
export const TAG = {
  slate: ["F1F5F9", "475569"],
  sky: ["F0F9FF", "0369A1"],
  emerald: ["ECFDF5", "047857"],
  amber: ["FFFBEB", "B45309"],
  rose: ["FFF1F2", "BE123C"],
  violet: ["F5F3FF", "6D28D9"],
  indigo: ["EEF2FF", "4338CA"],
  teal: ["F0FDFA", "0F766E"],
} as const satisfies Record<TagTone, [fill: string, text: string]>;

/** Bars of 2xx, 3xx, 4xx and 5xx responses. */
export function statusColor(status: number): string {
  return (
    (["94A3B8", "94A3B8", "10B981", "0EA5E9", "F59E0B", "F43F5E"] as const)[
      Math.floor(status / 100)
    ] ?? FAINT
  );
}

/** `color` moved `amount` (0–1) of the way to white. */
export function tint(color: string, amount: number): string {
  let out = "";
  for (let i = 0; i < 6; i += 2) {
    const channel = Number.parseInt(color.slice(i, i + 2), 16);
    out += Math.round(channel + (255 - channel) * amount)
      .toString(16)
      .padStart(2, "0");
  }
  return out.toUpperCase();
}

const DATE_CODES = {
  monthDay: ["mmm d, yyyy", "mmm d"],
  dayMonth: ["d mmm yyyy", "d mmm"],
  dmy: ['dd"/"mm"/"yyyy', 'dd"/"mm'],
  mdy: ['mm"/"dd"/"yyyy', 'mm"/"dd'],
  dots: ['dd"."mm"."yyyy', 'dd"."mm"."'],
  iso: ['yyyy"-"mm"-"dd', 'mm"-"dd'],
} as const;

/** The format code that writes dates as this browser's locale does. */
function localeCode(options: Intl.DateTimeFormatOptions): string {
  const parts = new Intl.DateTimeFormat(undefined, { ...options, timeZone: "UTC" }).formatToParts(
    Date.UTC(2026, 0, 5),
  );
  return parts
    .map(({ type, value }) => {
      if (type === "day") return value.length > 1 ? "dd" : "d";
      if (type === "month") {
        if (!/^\d+$/.test(value)) return options.month === "long" ? "mmmm" : "mmm";
        return value.length > 1 ? "mm" : "m";
      }
      if (type === "year") return value.length > 2 ? "yyyy" : "yy";
      if (type === "weekday") return "ddd";
      return value ? `"${value.replaceAll('"', "")}"` : "";
    })
    .join("");
}

/** Number formats in the units and date style the app's preferences pick. */
function formats() {
  const { latency, dateFormat, clock } = preferencesStore.getState();
  const [date, day] =
    dateFormat === "system"
      ? [localeCode({}), localeCode({ month: "short", day: "numeric" })]
      : DATE_CODES[dateFormat];
  const time = clock === "12" ? "h:mm AM/PM" : "hh:mm";
  return {
    count: "#,##0",
    decimal: "#,##0.0",
    percent: '[=0]0%;[<0.0005]"<0.1%";0.0%',
    /** Milliseconds, as seconds from one second on unless the preferences ask for ms. */
    ms: latency === "ms" ? '[<10]0.0"ms";#,##0"ms"' : '[<10]0.0"ms";[<1000]#,##0"ms";#,##0.00,"s"',
    msAxis: latency === "ms" ? '#,##0"ms"' : '[<1000]#,##0"ms";#,##0.0,"s"',
    /** A duration stored in days, as "4.2s", "21m 54s" or "1h 48m". */
    duration: '[<0.000694444444444444][s].0"s";[<0.0416666666666667][m]"m "ss"s";[h]"h "mm"m"',
    bytes: '[<1000000]#,##0.0," KB";[<1000000000]#,##0.0,," MB";#,##0.00,,," GB"',
    ratio: '#,##0.0"×"',
    /** Counts in a heatmap's narrow cells. */
    compact: '[>=1000000]0.0,,"M";[>=1000]0.0,"K";0',
    date,
    day,
    dateTime: `${date} ${time}`,
    time,
    weekday: "ddd",
    /** An hour of the day, stored as a fraction of one. */
    hour: clock === "12" ? "h AM/PM" : "hh:mm",
    /** Narrow enough to stand under every hour of a day. */
    shortHour: clock === "12" ? "h AM/PM" : "hh",
  };
}

/** One unit for a whole count axis, picked from its largest value (never "50K" beside "1M"). */
export function countAxis(max: number): string {
  if (max >= 2_000_000) return '#,##0.0,,"M";;0';
  if (max >= 20_000) return '#,##0,"K";;0';
  return "#,##0";
}

export function bytesAxis(max: number): string {
  if (max >= 2e9) return '#,##0.0,,," GB";;0';
  if (max >= 2e6) return '#,##0,," MB";;0';
  return '#,##0," KB";;0';
}

// Digits nobody can see are cut: they hardly compress, and made up a quarter of a large workbook.
/** Milliseconds as a duration in days, for the duration format, to the nearest millisecond. */
export const days = (ms: number) => Math.round(ms / 0.864) / 1e8;

export const ratio = (part: number, total: number) =>
  total > 0 ? Math.round((part / total) * 1e9) / 1e9 : 0;

/** Milliseconds to the nearest microsecond. */
export const micros = (ms: number | null | undefined) => (ms ? Math.round(ms * 1000) / 1000 : ms);

export function design(kind: LogKind, title: string, subject: string): BookDesign {
  const accent = ACCENT[kind];
  const others = (Object.keys(ACCENT) as LogKind[])
    .filter((other) => other !== kind)
    .map((other) => ACCENT[other]);
  return {
    title,
    subject,
    creator: "Log Analyzer",
    font: { name: FONT, size: FONT_SIZE, color: TEXT },
    theme: {
      dark: [INK, "334155"],
      light: ["FFFFFF", HEAD_FILL],
      accents: [accent, ERROR, WARN, MUTED, ...others],
      link: accent,
    },
    table: {
      name: "Log Analyzer",
      whole: { border: { bottom: { color: RULE }, horizontal: { color: "EEF0F3" } } },
      header: {
        bold: true,
        color: SECONDARY,
        fill: HEAD_FILL,
        border: { bottom: { color: RULE } },
      },
      total: { bold: true, border: { top: { color: FAINT } } },
    },
    chart: { font: FONT, ink: INK, muted: MUTED, axis: RULE, grid: "EEF0F3", border: LINE },
    footer: `&L&8&K${MUTED}${KIND_NAME[kind]} report · &A&R&8&K${MUTED}Page &P of &N`,
  };
}

export type Kit = ReturnType<typeof createKit>;

export function createKit(book: Book, kind: LogKind) {
  const accent = ACCENT[kind];
  const f = formats();
  const base: Style = { valign: "center" };
  const style = (s: Style) => book.style({ ...base, ...s });
  const tones = {
    good: book.dxf({ color: TONE.good }),
    warn: book.dxf({ color: TONE.warn }),
    bad: book.dxf({ color: TONE.bad, bold: true }),
    badPlain: book.dxf({ color: TONE.bad }),
  };
  return {
    book,
    kind,
    accent,
    /** Data bars behind numbers: light enough to read the figure on. */
    bar: tint(accent, 0.62),
    f,
    style,
    tones,
    tag: (tone: TagTone, mono = false) =>
      style({
        fill: TAG[tone][0],
        color: TAG[tone][1],
        bold: true,
        size: 9,
        align: "center",
        font: mono ? MONO : FONT,
      }),
    toneColor: (tone: Tone | undefined) => (tone === "accent" ? accent : tone ? TONE[tone] : INK),
  };
}
