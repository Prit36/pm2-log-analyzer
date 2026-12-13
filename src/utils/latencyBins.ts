import type { AggregatedEndpoint } from "../parser";
import { formatMsTick } from "./format";

/**
 * Upper bounds (ms, exclusive) of the latency histogram bins every core emits
 * (`pm2_core::LATENCY_BIN_EDGES_MS`). Bin 0 is below the first edge; the last is open.
 */
export const LATENCY_BIN_EDGES_MS = [
  1, 2.5, 5, 10, 25, 50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000, 25_000, 50_000, 100_000,
] as const;
export const LATENCY_BIN_COUNT = LATENCY_BIN_EDGES_MS.length + 1;

/** Lower bound of bin `index` in ms (0 for the first bin). */
export function binStartMs(index: number): number {
  return index === 0 ? 0 : LATENCY_BIN_EDGES_MS[index - 1]!;
}

/** "<1ms", "100–250ms", "≥100s". */
export function binLabel(index: number): string {
  if (index === 0) return `<${formatMsTick(LATENCY_BIN_EDGES_MS[0])}`;
  if (index >= LATENCY_BIN_EDGES_MS.length) return `≥${formatMsTick(binStartMs(index))}`;
  return `${formatMsTick(binStartMs(index))}–${formatMsTick(LATENCY_BIN_EDGES_MS[index]!)}`;
}

/** Bin that holds `ms`. */
export function binOf(ms: number): number {
  let index = 0;
  while (index < LATENCY_BIN_EDGES_MS.length && LATENCY_BIN_EDGES_MS[index]! <= ms) index++;
  return index;
}

/** Requests per bin over every endpoint in `rows`. */
export function sumLatencyBins(rows: AggregatedEndpoint[]): Float64Array {
  const sum = new Float64Array(LATENCY_BIN_COUNT);
  for (const row of rows) {
    const bins = row.latencyBins;
    for (let i = 0; i < LATENCY_BIN_COUNT; i++) sum[i]! += bins[i] ?? 0;
  }
  return sum;
}

/** The bin that holds the 95th percentile of `rows`, as a label such as "250–500ms". */
export function p95Range(rows: AggregatedEndpoint[]): string {
  const bins = sumLatencyBins(rows);
  let left = bins.reduce((total, count) => total + count, 0) * 0.95;
  return binLabel(
    Math.max(
      0,
      bins.findIndex((count) => (left -= count) <= 0),
    ),
  );
}

/** Upper bounds of the Excel report's ranges; each is a bin edge, so no bin is split. */
const REPORT_EDGES_MS = [50, 100, 250, 500, 1_000, 2_500, Infinity];

/** Requests per response-time range, over every endpoint in `rows`. */
export function latencyDistribution(rows: AggregatedEndpoint[]) {
  const ranges = [
    "<50ms",
    "50-100ms",
    "100-250ms",
    "250-500ms",
    "500ms-1s",
    "1s-2.5s",
    "≥2.5s",
  ].map((label) => ({ label, count: 0 }));
  sumLatencyBins(rows).forEach((count, bin) => {
    ranges[REPORT_EDGES_MS.findIndex((edge) => binStartMs(bin) < edge)]!.count += count;
  });
  return ranges;
}
