import { createMemo, For, Show } from "solid-js";
import { Dynamic, type JSX } from "@solidjs/web";
import type { NginxHotspot, NginxLatency, NginxMetric, NginxResult } from "../../nginx/types";
import { formatBytes, formatNum } from "../../utils/format";
import { cn } from "../../utils/cn";
import { ariaBool } from "../../utils/aria";
import { filterNginxEndpoint, getMethodClass } from "./NginxEndpointTable";
import { updateNginxFilters } from "./NginxFilterBar";
import { nginxState, nginxStore } from "../../store/nginxStore";
import { errorTone, latency, panelClass, panelTitleClass, percent } from "./nginxUi";
import { Sparkline } from "../ui/primitives";

type Kpi = {
  label: string;
  value: string;
  detail: string;
  valueTone?: string;
  title?: string;
  onClick?: () => void;
  active?: boolean;
};

const { setActiveView } = nginxStore.getState();

function timingKpi(label: string, time: NginxLatency, total: number, field: string): Kpi {
  if (time.count === 0) return { label, value: "—", detail: `${field} not logged` };
  const coverage = time.count < total ? ` · ${percent(time.count, total)} timed` : "";
  return {
    label,
    value: latency(time.p95Ms),
    detail: `avg ${latency(time.avgMs)} · p99 ${latency(time.p99Ms)}${coverage}`,
    title: `${formatNum(time.count)} of ${formatNum(total)} requests have ${field}`,
  };
}

const MIX_TONES = [
  { label: "2xx", tone: "bg-emerald-500" },
  { label: "3xx", tone: "bg-sky-500" },
  { label: "4xx", tone: "bg-amber-500" },
  { label: "5xx", tone: "bg-rose-500" },
];

export function NginxKpiRow(props: { result: NginxResult }) {
  const errorsOnly = () => nginxState.filters.statusFamily === "errors";
  const s = () => props.result.summary;
  const hourCounts = createMemo(() => props.result.hourlyStats.map((h) => h.count));
  const items = createMemo((): Kpi[] => {
    const result = props.result;
    const sum = result.summary;
    let peak = 0;
    for (const bucket of result.hourlyStats) peak = Math.max(peak, bucket.count);
    let serverErrors = 0;
    for (const row of result.statusCounts) if (row.status >= 500) serverErrors += row.count;
    const rate = sum.count > 0 ? sum.errorCount / sum.count : 0;
    const rateTone =
      rate > 0.05
        ? "text-rose-600 dark:text-rose-400"
        : rate > 0.01
          ? "text-amber-600 dark:text-amber-400"
          : "text-emerald-600 dark:text-emerald-400";
    const topClient = result.clients[0];
    const errors = errorsOnly();
    const out: Kpi[] = [
      {
        label: "Requests",
        value: formatNum(sum.count),
        detail: peak > 0 ? `peak ${formatNum(peak)} / hour` : "",
      },
      {
        label: "Error rate",
        value: percent(sum.errorCount, sum.count),
        detail: `${formatNum(sum.errorCount)} errors · ${formatNum(serverErrors)} are 5xx`,
        valueTone: rateTone,
        title: errors ? "Show all responses" : "Show only 4xx + 5xx responses",
        active: errors,
        onClick: () =>
          updateNginxFilters({ statusFamily: errors ? "all" : "errors", statusCode: 0 }),
      },
    ];
    if (sum.requestTime.count > 0)
      out.push(timingKpi("Request time p95", sum.requestTime, sum.count, "rt"));
    if (sum.upstreamTime.count > 0)
      out.push({
        ...timingKpi("Upstream time p95", sum.upstreamTime, sum.count, "urt"),
        title: "Total recorded upstream time (sum of attempts)",
      });
    out.push(
      {
        label: "Bandwidth",
        value: formatBytes(sum.bodyBytes),
        detail:
          sum.count > 0
            ? `avg ${formatBytes(Math.round(sum.bodyBytes / sum.count))} / request`
            : "",
        title: "body_bytes_sent (excludes headers)",
      },
      {
        label: "Unique clients",
        value: formatNum(sum.uniqueClients),
        detail: topClient ? `top ${topClient.value} · ${percent(topClient.count, sum.count)}` : "",
        title: "Open the Clients tab",
        onClick: () => setActiveView("clients"),
      },
    );
    return out;
  });
  const mix = createMemo(() => {
    const counts = [0, 0, 0, 0];
    for (const row of props.result.statusCounts) {
      const slot = Math.floor(row.status / 100) - 2;
      if (slot >= 0 && slot < 4) counts[slot] = (counts[slot] ?? 0) + row.count;
    }
    return MIX_TONES.map((m, i) => ({ ...m, count: counts[i] ?? 0 }));
  });
  return (
    <section
      data-testid="nginx-kpi-row"
      aria-label="Traffic summary"
      class="overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900"
    >
      <div
        class={cn(
          "grid grid-cols-2",
          items().length === 4
            ? "md:grid-cols-4"
            : items().length === 5
              ? "md:grid-cols-5"
              : "md:grid-cols-3 xl:grid-cols-6",
        )}
      >
        <For each={items()}>
          {(item, index) => (
            <Dynamic
              component={item.onClick ? "button" : "div"}
              title={item.title}
              type={item.onClick ? "button" : undefined}
              onClick={item.onClick}
              aria-pressed={item.onClick ? ariaBool(item.active === true) : undefined}
              class={cn(
                "flex min-w-0 flex-col border-slate-100 px-3.5 py-2.5 text-left dark:border-slate-800",
                index() > 0 && "md:border-l",
                "max-md:border-b max-md:odd:border-r",
                item.onClick && "hover:bg-slate-50 dark:hover:bg-slate-800/50",
                item.active && "bg-violet-50 dark:bg-violet-950/40",
              )}
            >
              <span class="flex items-center gap-1 text-xs text-slate-500 dark:text-slate-400">
                {item.label}
                <Show when={item.onClick}>
                  <span aria-hidden="true" class="text-slate-300 dark:text-slate-600">
                    ›
                  </span>
                </Show>
              </span>
              <span
                class={cn(
                  "mt-1 font-mono-data text-xl font-semibold tabular-nums text-slate-900 dark:text-slate-100",
                  item.valueTone,
                )}
              >
                {item.value}
              </span>
              <Show when={item.detail}>
                <span class="mt-0.5 truncate text-xs text-slate-500 dark:text-slate-400">
                  {item.detail}
                </span>
              </Show>
              <Show when={index() === 0 && hourCounts().length > 1}>
                <Sparkline
                  values={hourCounts()}
                  strokeClass="stroke-violet-500"
                  fillClass="fill-violet-500/10"
                  class="mt-1.5 h-5"
                />
              </Show>
            </Dynamic>
          )}
        </For>
      </div>
      <Show when={s().count > 0}>
        <div class="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-slate-100 px-4 py-2.5 dark:border-slate-800">
          <span class="text-xs text-slate-500 dark:text-slate-400">Status mix</span>
          <div
            class="flex h-2 min-w-40 flex-1 overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800"
            role="img"
            aria-label={mix()
              .map((m) => `${m.label} ${percent(m.count, s().count)}`)
              .join(", ")}
          >
            <For each={mix()}>
              {(m) => (
                <Show when={m.count > 0}>
                  <span class={m.tone} style={{ width: `${(m.count / s().count) * 100}%` }} />
                </Show>
              )}
            </For>
          </div>
          <ul class="flex flex-wrap gap-x-3 text-xs text-slate-600 tabular-nums dark:text-slate-300">
            <For each={mix()}>
              {(m) => (
                <li class="flex items-center gap-1.5">
                  <span class={cn("size-2 rounded-full", m.tone)} aria-hidden="true" />
                  {m.label} {percent(m.count, s().count)}
                </li>
              )}
            </For>
          </ul>
        </div>
      </Show>
    </section>
  );
}

function HotspotRow(props: {
  rank: number;
  row: NginxHotspot;
  value: string;
  valueTone?: string;
  detail: string;
  share: number;
  barTone: string;
}) {
  return (
    <li class="px-3 py-1.5">
      <div class="flex items-center gap-2">
        <span class="w-3 shrink-0 text-right text-[10px] tabular-nums text-slate-400">
          {props.rank}
        </span>
        <span
          class={cn(
            "w-11 shrink-0 rounded py-0.5 text-center text-[10px] font-bold uppercase tracking-wide ring-1 dark:ring-0",
            getMethodClass(props.row.method),
          )}
        >
          {props.row.method}
        </span>
        <button
          type="button"
          title={`Filter the dashboard to ${props.row.path}`}
          onClick={() => filterNginxEndpoint(props.row.path)}
          class="min-w-0 flex-1 truncate text-left font-mono-data text-[11px] text-slate-800 hover:text-violet-600 dark:text-slate-200 dark:hover:text-violet-400"
        >
          {props.row.path}
        </button>
        <span
          class={cn(
            "shrink-0 font-mono-data text-xs font-semibold tabular-nums text-slate-900 dark:text-slate-100",
            props.valueTone,
          )}
        >
          {props.value}
        </span>
      </div>
      <div class="mt-1 flex items-center gap-2 pl-6">
        <span class="h-1 flex-1 overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
          <span
            class={cn("block h-full rounded-full", props.barTone)}
            style={{ width: `${Math.max(2, props.share * 100)}%` }}
          />
        </span>
        <span class="shrink-0 text-[10px] tabular-nums text-slate-500 dark:text-slate-400">
          {props.detail}
        </span>
      </div>
    </li>
  );
}

function PanelHeader(props: { title: JSX.Element; subtitle?: string }) {
  return (
    <div class="flex items-center justify-between gap-2 border-b border-slate-100 px-3.5 py-2.5 dark:border-slate-800">
      {String(props.title) === props.title ? (
        <h2 class={panelTitleClass}>{props.title}</h2>
      ) : (
        props.title
      )}
      <Show when={props.subtitle}>
        <span class="text-[11px] text-slate-400 dark:text-slate-500">{props.subtitle}</span>
      </Show>
    </div>
  );
}

function Empty(props: { children: string }) {
  return <p class="px-3 py-6 text-center text-xs text-slate-500">{props.children}</p>;
}

export function NginxSlowestPanel(props: {
  result: NginxResult;
  metric: NginxMetric;
  title?: JSX.Element;
}) {
  const rows = () => props.result.slowestEndpoints;
  const max = () => rows()[0]?.p95Ms ?? 0;
  return (
    <section class={panelClass}>
      <PanelHeader
        title={props.title ?? "Slowest endpoints"}
        subtitle={`p95 ${props.metric === "request" ? "request" : "upstream"}`}
      />
      <Show when={rows().length > 0} fallback={<Empty>No timed requests recorded.</Empty>}>
        <ol class="divide-y divide-slate-100 dark:divide-slate-800">
          <For each={rows()}>
            {(row, index) => (
              <HotspotRow
                rank={index() + 1}
                row={row}
                value={latency(row.p95Ms)}
                detail={`${formatNum(row.timedCount)} timed · avg ${latency(row.avgMs)}`}
                share={max() > 0 ? (row.p95Ms ?? 0) / max() : 0}
                barTone="bg-amber-500"
              />
            )}
          </For>
        </ol>
      </Show>
    </section>
  );
}

export function NginxFailingPanel(props: { result: NginxResult; title?: JSX.Element }) {
  const rows = () => props.result.failingEndpoints;
  const max = () => rows()[0]?.errorCount ?? 0;
  return (
    <section class={panelClass}>
      <PanelHeader title={props.title ?? "Most errors"} subtitle="4xx + 5xx" />
      <Show
        when={rows().length > 0}
        fallback={<Empty>No error responses in this selection.</Empty>}
      >
        <ol class="divide-y divide-slate-100 dark:divide-slate-800">
          <For each={rows()}>
            {(row, index) => (
              <HotspotRow
                rank={index() + 1}
                row={row}
                value={formatNum(row.errorCount)}
                valueTone={errorTone(row.errorCount, row.count)}
                detail={`${percent(row.errorCount, row.count)} of ${formatNum(row.count)}`}
                share={max() > 0 ? row.errorCount / max() : 0}
                barTone="bg-rose-500"
              />
            )}
          </For>
        </ol>
      </Show>
    </section>
  );
}

export function NginxLatencyProfile(props: { result: NginxResult }) {
  const rt = () => props.result.summary.requestTime;
  const urt = () => props.result.summary.upstreamTime;
  const rows = createMemo(() => {
    const r = rt();
    const u = urt();
    return [
      ["p50", r.p50Ms, u.p50Ms],
      ["p90", r.p90Ms, u.p90Ms],
      ["p95", r.p95Ms, u.p95Ms],
      ["p99", r.p99Ms, u.p99Ms],
      ["Max", r.maxMs, u.maxMs],
      ["Average", r.avgMs, u.avgMs],
    ] as const;
  });
  const scale = () => Math.max(rt().p99Ms ?? 0, urt().p99Ms ?? 0);
  const bar = (value: number | null, tone: string) => (
    <span class="h-1 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
      <span
        class={cn("block h-full rounded-full", tone)}
        style={{
          width: `${value == null || scale() <= 0 ? 0 : Math.min(100, (value * 100) / scale())}%`,
        }}
      />
    </span>
  );
  return (
    <section class={panelClass}>
      <PanelHeader title="Latency profile" subtitle="rt vs urt" />
      <Show
        when={rt().count > 0 || urt().count > 0}
        fallback={<Empty>No rt= or urt= timings in these logs.</Empty>}
      >
        <div class="px-3 py-2">
          <div class="grid grid-cols-[56px_1fr_1fr] gap-x-4 pb-1 text-xs font-medium text-slate-500 dark:text-slate-400">
            <span />
            <span class="flex items-center gap-1.5">
              <span class="size-2 rounded-full bg-violet-500" /> Request
            </span>
            <span class="flex items-center gap-1.5">
              <span class="size-2 rounded-full bg-sky-500" /> Upstream
            </span>
          </div>
          <For each={rows()}>
            {([label, request, upstream]) => (
              <div class="grid grid-cols-[56px_1fr_1fr] items-center gap-x-4 border-t border-slate-100 py-[3px] text-xs dark:border-slate-800">
                <span class="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                  {label}
                </span>
                <span class="flex flex-col gap-0.5">
                  <span class="font-mono-data tabular-nums text-slate-800 dark:text-slate-100">
                    {latency(request)}
                  </span>
                  {label !== "Max" && bar(request, "bg-violet-500")}
                </span>
                <span class="flex flex-col gap-0.5">
                  <span class="font-mono-data tabular-nums text-slate-800 dark:text-slate-100">
                    {latency(upstream)}
                  </span>
                  {label !== "Max" && bar(upstream, "bg-sky-500")}
                </span>
              </div>
            )}
          </For>
          <div class="grid grid-cols-[56px_1fr_1fr] gap-x-4 border-t border-slate-100 py-1 text-[11px] text-slate-500 dark:border-slate-800 dark:text-slate-400">
            <span class="font-medium">Timed</span>
            <span class="tabular-nums">{percent(rt().count, props.result.summary.count)}</span>
            <span class="tabular-nums">{percent(urt().count, props.result.summary.count)}</span>
          </div>
        </div>
      </Show>
    </section>
  );
}
