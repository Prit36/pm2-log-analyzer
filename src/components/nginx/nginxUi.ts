import { formatMs } from "../../utils/format";

export const panelClass =
  "overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900";
export const panelTitleClass = "text-sm font-semibold text-slate-900 dark:text-slate-100";
export const mutedClass = "text-xs text-slate-500 dark:text-slate-400";

const compactFormat = new Intl.NumberFormat(undefined, {
  notation: "compact",
  maximumFractionDigits: 1,
});

export function latency(value: number | null): string {
  return value == null ? "—" : formatMs(value);
}

export function percent(part: number, total: number): string {
  const value = total > 0 ? (part * 100) / total : 0;
  return `${value > 0 && value < 0.1 ? "<0.1" : value.toFixed(value >= 10 ? 0 : 1)}%`;
}

export function compactNum(value: number): string {
  return compactFormat.format(value);
}

const BYTE_UNITS = ["B", "KB", "MB", "GB", "TB"];

/** The power of 1024 a bytes axis is laid out in: the largest one not above `max`. */
export function bytesAxisUnit(max: number): number {
  let unit = 1;
  while (max >= unit * 1024 && unit < 1024 ** 4) unit *= 1024;
  return unit;
}

/** Bytes axis tick in the axis's one unit: "0", "1 MB", "1.5 MB", "2 MB". */
export function formatBytesAxisTick(bytes: number, _top: number, unit: number): string {
  if (bytes === 0) return "0";
  const name = BYTE_UNITS[Math.round(Math.log(unit) / Math.log(1024))] ?? "B";
  return `${Number((bytes / unit).toFixed(2))} ${name}`;
}

export type StatusTone = "ok" | "redirect" | "client" | "server" | "other";

export function statusTone(status: number): StatusTone {
  if (status >= 500) return "server";
  if (status >= 400) return "client";
  if (status >= 300) return "redirect";
  if (status >= 200) return "ok";
  return "other";
}

export const toneColor = {
  ok: "#10b981",
  redirect: "#0ea5e9",
  client: "#f59e0b",
  server: "#f43f5e",
  other: "#94a3b8",
} satisfies Record<StatusTone, string>;

export const toneLabel = {
  ok: "2xx Success",
  redirect: "3xx Redirect",
  client: "4xx Client error",
  server: "5xx Server error",
  other: "Other",
} satisfies Record<StatusTone, string>;

/** Error-rate text color: red above 5%, amber above 1%. */
export function errorTone(errors: number, count: number): string {
  const rate = count > 0 ? errors / count : 0;
  if (rate > 0.05) return "text-rose-600 dark:text-rose-400";
  if (rate > 0.01) return "text-amber-600 dark:text-amber-400";
  return "text-slate-500 dark:text-slate-400";
}

/** Drops the shared date/year prefix from bucket labels so chart axes stay readable. */
export function bucketLabelFormatter(labels: string[]): (label: string) => string {
  const first = labels[0] ?? "";
  const sameDay = labels.every((label) => label.slice(0, 10) === first.slice(0, 10));
  const sameYear = labels.every((label) => label.slice(0, 4) === first.slice(0, 4));
  return (label) => {
    if (label.length > 10 && sameDay) return label.slice(11);
    if (sameYear && label.length >= 10) return label.slice(5);
    return label;
  };
}
