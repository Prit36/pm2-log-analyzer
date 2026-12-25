import { formatShare, formatBytes, formatCompact, formatNum } from "../../preferences/numbers";
import { clientErrors, formatLatency } from "../../nginx/describe";
import { countActiveNginxFilters, type NginxLatency, type NginxResult } from "../../nginx/types";
import { nginxState } from "../../store/nginxStore";
import { HOUR_MS } from "../../preferences/timeBuckets";
import { KpiCard, type KpiItem } from "../ui/KpiCard";

function timeItem(label: string, time: NginxLatency): KpiItem {
  return {
    label,
    value: formatLatency(time.p95Ms),
    detail: `p50 ${formatLatency(time.p50Ms)} · p99 ${formatLatency(time.p99Ms)}`,
  };
}

function itemsFor({ summary, clients, errorGroupCounts }: NginxResult): KpiItem[] {
  const rate = summary.count > 0 ? clientErrors(summary) / summary.count : 0;
  const items: KpiItem[] = [
    {
      label: "4xx rate",
      value: formatShare(clientErrors(summary), summary.count),
      detail: `${formatNum(clientErrors(summary))} responses`,
      tone: rate > 0.1 ? "text-amber-600 dark:text-amber-400" : undefined,
    },
    {
      label: "5xx responses",
      value: formatNum(summary.serverErrorCount),
      detail:
        summary.serverErrorCount > 0
          ? `${formatShare(summary.serverErrorCount, summary.count)} · ${formatNum(errorGroupCounts[1])} distinct`
          : "0%",
      tone: summary.serverErrorCount > 0 ? "text-rose-600 dark:text-rose-400" : undefined,
    },
  ];
  if (summary.requestTime.count > 0) items.push(timeItem("p95 request", summary.requestTime));
  if (summary.upstreamTime.count > 0) items.push(timeItem("p95 upstream", summary.upstreamTime));
  const top = clients[0];
  items.push(
    {
      label: "Data sent",
      value: formatBytes(summary.bodyBytes),
      detail: `${formatBytes(Math.round(summary.bodyBytes / Math.max(1, summary.count)))} per request`,
    },
    {
      label: "Clients",
      value: formatNum(summary.uniqueClients),
      detail: top ? `busiest ${formatShare(top.count, summary.count)} of requests` : "",
    },
  );
  return items;
}

export function NginxKpiRow(props: { result: NginxResult }) {
  const aside = () => {
    if (countActiveNginxFilters(nginxState.filters) > 0)
      return `of ${formatNum(props.result.diagnostics.matchedLines)}`;
    let peak = 0;
    for (const { count } of props.result.hourlyStats) if (count > peak) peak = count;
    return peak > 0 ? `peak ${formatCompact(peak)} / hour` : "";
  };
  const fine = () => props.result.fineMinutes > 0;
  return (
    <KpiCard
      kind="nginx"
      label="Nginx key metrics"
      testId="nginx-kpi-row"
      lead={{
        label: "Requests",
        aside: aside(),
        value: formatNum(props.result.summary.count),
        trend: fine() ? props.result.fineStats : props.result.hourlyStats,
        step: fine() ? props.result.fineMinutes * 60_000 : HOUR_MS,
      }}
      items={itemsFor(props.result)}
    />
  );
}
