import { formatMsTick } from "../preferences/numbers";

/** What has requests by latency. */
type Row = { latencyBins: ArrayLike<number> };

/**
 * Upper bounds (ms, exclusive) of the latency histogram bins every core emits, as in
 * `wasm/request-core/src/latency.rs`; `tests/unit/constants.json` holds both together. Bin 0 is below the first edge; the last is open.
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
export function sumLatencyBins(rows: readonly Row[]): Float64Array {
  const sum = new Float64Array(LATENCY_BIN_COUNT);
  for (const row of rows) {
    const bins = row.latencyBins;
    for (let i = 0; i < LATENCY_BIN_COUNT; i++) sum[i]! += bins[i] ?? 0;
  }
  return sum;
}

/** The bin that holds the 95th percentile of `rows`, as a label such as "250–500ms". */
export function p95Range(rows: readonly Row[]): string {
  const bins = sumLatencyBins(rows);
  let left = bins.reduce((total, count) => total + count, 0) * 0.95;
  return binLabel(
    Math.max(
      0,
      bins.findIndex((count) => (left -= count) <= 0),
    ),
  );
}
