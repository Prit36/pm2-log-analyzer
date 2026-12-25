import { createMemo, createRoot } from "solid-js";
import { preferencesState } from "./preferences";
import { formatFullDate } from "./dates";

/** Number formats for the chosen digit grouping and decimal mark. */
const numbers = createRoot(() =>
  createMemo(() => {
    const picked = preferencesState.numbers;
    const locale = picked === "system" ? undefined : picked;
    const grouped = new Intl.NumberFormat(locale);
    const mark = grouped.formatToParts(1.5).find(({ type }) => type === "decimal")?.value ?? ".";
    return {
      grouped,
      mark,
      compact: new Intl.NumberFormat(locale && mark !== "." ? "en-US" : locale, {
        notation: "compact",
        maximumFractionDigits: 1,
      }),
    };
  }),
);

/** A number written with a point, with the chosen decimal mark instead. */
export function decimal(text: string | number): string {
  return String(text).replace(".", numbers().mark);
}

/** Whether a time is shown in milliseconds rather than seconds. */
const inMs = (ms: number) => ms < 1000 || preferencesState.latency === "ms";

export function formatMs(ms: number) {
  if (!Number.isFinite(ms)) return "-";
  if (inMs(ms)) return `${formatNum(Math.round(ms))}ms`;
  return `${decimal((ms / 1000).toFixed(2))}s`;
}

/** Display-only duration: like formatMs below a minute, then "21m 54s" / "1h 48m". */
export function formatDuration(ms: number) {
  if (!Number.isFinite(ms) || ms < 60_000) return formatMs(ms);
  const totalSec = Math.round(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m ${totalSec % 60}s`;
}

/** "12%", "1.5%" or "<0.1%" of a total. */
export function formatShare(part: number, total: number): string {
  if (total <= 0 || part <= 0) return "0%";
  const percent = (part * 100) / total;
  return `${decimal(percent < 0.1 ? "<0.1" : percent.toFixed(percent >= 10 ? 0 : 1))}%`;
}

/** Large counts as "4.6B", "12K". */
export function formatCompact(n: number) {
  const { compact, mark } = numbers();
  // System formats are already in the system's language.
  return preferencesState.numbers === "system" || mark === "."
    ? compact.format(n)
    : decimal(compact.format(n));
}

/** Docs examined per doc returned, e.g. "12×", "2.9M×"; "—" when nothing was scanned. */
export function formatRatio(ratio: number) {
  if (!Number.isFinite(ratio) || ratio <= 0) return "—";
  if (ratio < 10) return `${decimal(Number(ratio.toFixed(1)))}×`;
  return `${ratio < 10_000 ? formatNum(Math.round(ratio)) : formatCompact(ratio)}×`;
}

/** Compact chart axis tick: "0", "250ms", "1.5s", "12s". */
export function formatMsTick(ms: number) {
  if (ms === 0) return "0";
  if (inMs(ms)) return `${formatNum(Math.round(ms))}ms`;
  return `${decimal(Number((ms / 1000).toFixed(1)))}s`;
}

/**
 * Count axis tick in one unit for the whole axis, picked from its top tick:
 * "0, 50K, 100K, 150K" (never "50K" beside "1L" or "1.5M").
 */
export function formatCountAxisTick(n: number, top: number) {
  if (n === 0) return "0";
  if (top >= 1e9) return `${decimal(Number((n / 1e9).toFixed(1)))}B`;
  if (top >= 1e6) return `${decimal(Number((n / 1e6).toFixed(1)))}M`;
  if (top >= 1e4) return `${decimal(Number((n / 1e3).toFixed(1)))}K`;
  return formatNum(n);
}

export function formatNum(n: number) {
  return numbers().grouped.format(n);
}

export function plural(count: number, one: string, many = `${one}s`): string {
  return `${formatNum(count)} ${count === 1 ? one : many}`;
}

export function formatBytes(bytes: number): string {
  if (bytes === 0) return "0 B";
  const k = 1024;
  const sizes = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(sizes.length - 1, Math.floor(Math.log(bytes) / Math.log(k)));
  return `${decimal(Number((bytes / k ** i).toFixed(1)))} ${sizes[i]}`;
}

/** A logged day, "YYYY-MM-DD", in the chosen date format. */
export function formatDate(date?: string): string {
  if (!date) return "";
  const t = Date.parse(date.slice(0, 10));
  return Number.isNaN(t) ? date : formatFullDate(t);
}

/** Files an import could not read, or only in part. */
export function unreadMessage(names: string[]) {
  return `Could not read ${names.join(", ")} (damaged, encrypted or unsupported)`;
}
