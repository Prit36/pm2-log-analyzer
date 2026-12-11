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
