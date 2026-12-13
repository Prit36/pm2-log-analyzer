export function formatMs(ms: number) {
  if (!Number.isFinite(ms)) return "-";
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)}s`;
  return `${ms.toFixed(0)}ms`;
}

/** Display-only duration: like formatMs below a minute, then "21m 54s" / "1h 48m". */
export function formatDuration(ms: number) {
  if (!Number.isFinite(ms) || ms < 60_000) return formatMs(ms);
  const totalSec = Math.round(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m ${totalSec % 60}s`;
}

const compactFormat = new Intl.NumberFormat(undefined, {
  notation: "compact",
  maximumFractionDigits: 1,
});

/** Large counts as "4.6B", "12K". */
export function formatCompact(n: number) {
  return compactFormat.format(n);
}

/** Docs examined per doc returned, e.g. "12×", "2.9M×"; "—" when nothing was scanned. */
export function formatRatio(ratio: number) {
  if (!Number.isFinite(ratio) || ratio <= 0) return "—";
  if (ratio < 10) return `${Number(ratio.toFixed(1))}×`;
  return `${ratio < 10_000 ? formatNum(Math.round(ratio)) : compactFormat.format(ratio)}×`;
}

/** Compact chart axis tick: "0", "250ms", "1.5s", "12s". */
export function formatMsTick(ms: number) {
  if (ms === 0) return "0";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${Number((ms / 1000).toFixed(1))}s`;
}

/**
 * Count axis tick in one unit for the whole axis, picked from its top tick:
 * "0, 50K, 100K, 150K" (never "50K" beside "1L" or "1.5M").
 */
export function formatCountAxisTick(n: number, top: number) {
  if (n === 0) return "0";
  if (top >= 1e9) return `${Number((n / 1e9).toFixed(1))}B`;
  if (top >= 1e6) return `${Number((n / 1e6).toFixed(1))}M`;
  if (top >= 1e4) return `${Number((n / 1e3).toFixed(1))}K`;
  return numberFormat.format(n);
}

const numberFormat = new Intl.NumberFormat();

export function formatNum(n: number) {
  return numberFormat.format(n);
}

export function formatBytes(bytes: number): string {
  if (bytes === 0) return "0 B";
  const k = 1024;
  const sizes = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(sizes.length - 1, Math.floor(Math.log(bytes) / Math.log(k)));
  return `${Number.parseFloat((bytes / k ** i).toFixed(1))} ${sizes[i]}`;
}

export function formatDate(date?: string): string {
  if (!date) return "";
  const [y, m, d] = date.split("-");
  return y && m && d ? new Date(+y, +m - 1, +d.slice(0, 2)).toLocaleDateString() : date;
}

/** Files an import could not read, or only in part. */
export function unreadMessage(names: string[]) {
  return `Could not read ${names.join(", ")} (damaged, encrypted or unsupported)`;
}
