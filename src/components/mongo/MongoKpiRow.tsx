import { Show } from "solid-js";
import { formatReads, readsPerResult } from "../../mongo/describe";
import type { MongoAggregationResult } from "../../mongo/types";
import { mongoState } from "../../store/mongoStore";
import { formatCompact, formatDuration, formatMs, formatNum } from "../../utils/format";
import { share } from "../charts/kit";
import { HOUR_MS } from "../charts/time";
import { KpiCard, type KpiItem } from "../ui/KpiCard";

const WARN = "text-amber-600 dark:text-amber-400";

/** Headline slow-query figures: one lead tile with the load curve, then the supporting numbers. */
export function MongoKpiRow() {
  return (
    <Show when={mongoState.result}>
      {(result) => (
        <KpiCard
          mode="mongo"
          label="MongoDB key metrics"
          testId="mongo-kpi-row"
          lead={{
            label: "Slow queries",
            aside: `${formatNum(result().shapes.length)} distinct`,
            value: formatNum(result().summary.count),
            trend: result().hourly,
            step: HOUR_MS,
          }}
          items={itemsFor(result())}
        />
      )}
    </Show>
  );
}

function itemsFor({ summary }: MongoAggregationResult): KpiItem[] {
  const items: KpiItem[] = [
    {
      label: "Total time",
      value: formatDuration(summary.totalMs),
      detail: `slowest ${formatDuration(summary.maxMs)}`,
    },
    {
      label: "p95 duration",
      value: formatMs(summary.p95Ms),
      detail: `p50 ${formatMs(summary.p50Ms)} · p99 ${formatMs(summary.p99Ms)}`,
    },
    {
      label: "Read per result",
      value: formatReads(summary),
      detail: `${formatCompact(summary.docs)} documents read`,
      tone: readsPerResult(summary) >= 100 ? WARN : undefined,
    },
  ];
  // Older servers do not log these times.
  if (summary.planningMs > 0)
    items.push({
      label: "Choosing plans",
      value: share(summary.planningMs, summary.totalMs),
      detail: `${formatDuration(summary.planningMs)} of total time`,
      tone: summary.planningMs > summary.totalMs / 5 ? WARN : undefined,
    });
  if (summary.readMs > 0)
    items.push({
      label: "Waiting on storage",
      value: share(summary.readMs, summary.totalMs),
      detail: `${formatDuration(summary.readMs)} of total time`,
    });
  return items;
}
