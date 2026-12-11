import { createSignal, For, lazy, Loading, Match, Show, Switch } from "solid-js";
import { AlertTriangle, Info } from "@lucide/solid";
import { nginxState } from "../../store/nginxStore";
import type { NginxResult, NginxView } from "../../nginx/types";
import { formatNum } from "../../utils/format";
import { cn } from "../../utils/cn";
import { ariaBool } from "../../utils/aria";
import { Welcome } from "../ui/Welcome";
import { MODE_THEME } from "../ui/theme";
import { NginxFilterBar } from "./NginxFilterBar";
import { NginxEndpointTable } from "./NginxEndpointTable";
import { NginxReferrersView, NginxUserAgentsView } from "./NginxBreakdowns";
import { NginxTimelineChart, NginxTrafficView } from "./NginxTraffic";
import { percent } from "./nginxUi";
import { NginxFailingPanel, NginxKpiRow, NginxSlowestPanel } from "./NginxOverview";

const NginxClientsView = lazy(() => import("./NginxClientsView"));

type Metric = "request" | "upstream";

function Diagnostics(props: { result: NginxResult }) {
  const d = () => props.result.diagnostics;
  const warn = () => d().unmatchedCount > 0 || d().invalidTimingCount > 0;
  return (
    <details
      class={cn(
        "rounded-xl border px-3.5 py-2.5 text-[13px]",
        warn()
          ? "border-amber-200 bg-amber-50/60 text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/20 dark:text-amber-300"
          : "border-slate-200 text-slate-500 dark:border-slate-800 dark:text-slate-400",
      )}
    >
      <summary class="flex cursor-pointer list-none items-center gap-2 [&::-webkit-details-marker]:hidden">
        <Show when={warn()} fallback={<Info class="size-3.5 shrink-0" aria-hidden="true" />}>
          <AlertTriangle class="size-3.5 shrink-0" aria-hidden="true" />
        </Show>
        <span>
          Parsed {formatNum(d().matchedLines)} of {formatNum(d().totalLines)} lines (
          {percent(d().matchedLines, d().totalLines)})
          {d().unmatchedCount > 0 ? ` · ${formatNum(d().unmatchedCount)} unrecognized` : ""}
          {d().invalidTimingCount > 0
            ? ` · ${formatNum(d().invalidTimingCount)} invalid timings`
            : ""}
        </span>
      </summary>
      <p class="mt-2">
        Expects the combined log format with optional rt= / urt= fields. Missing timings are
        unavailable; zero is a valid measurement. Referrers and user agents keep the logged values.
      </p>
      <Show when={d().unmatchedSample.length > 0}>
        <pre class="mt-2 overflow-x-auto whitespace-pre-wrap break-all rounded bg-white/70 p-2 font-mono-data text-[11px] dark:bg-slate-950/50">
          {d().unmatchedSample.join("\n")}
        </pre>
      </Show>
    </details>
  );
}

type SideTab = "time" | "errors" | "slowest";

function SidePanel(props: { result: NginxResult; metric: Metric }) {
  const [selected, setSelected] = createSignal<SideTab>("time");
  const tabs = () => {
    const out: { key: SideTab; label: string }[] = [{ key: "time", label: "Over time" }];
    if (props.result.failingEndpoints.length > 0) out.push({ key: "errors", label: "Most errors" });
    if (props.result.slowestEndpoints.length > 0) out.push({ key: "slowest", label: "Slowest" });
    return out;
  };
  const tab = (): SideTab => (tabs().some((item) => item.key === selected()) ? selected() : "time");
  const strip = () => (
    <div
      role="tablist"
      aria-label="Overview panels"
      class="flex items-center gap-1 rounded-lg bg-slate-100 p-0.5 text-xs dark:bg-slate-800/80"
    >
      <For each={tabs()}>
        {(item) => (
          <button
            type="button"
            role="tab"
            aria-selected={ariaBool(tab() === item.key)}
            onClick={() => setSelected(item.key)}
            class={cn(
              "whitespace-nowrap rounded-md px-2 py-0.5 font-medium transition-colors",
              tab() === item.key
                ? MODE_THEME.nginx.segActive
                : "text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200",
            )}
          >
            {item.label}
          </button>
        )}
      </For>
    </div>
  );
  return (
    <Switch>
      <Match when={tab() === "errors"}>
        <NginxFailingPanel result={props.result} title={strip()} />
      </Match>
      <Match when={tab() === "slowest"}>
        <NginxSlowestPanel result={props.result} metric={props.metric} title={strip()} />
      </Match>
      <Match when={tab() === "time"}>
        <NginxTimelineChart result={props.result} metric={props.metric} compact title={strip()} />
      </Match>
    </Switch>
  );
}

function Overview(props: { result: NginxResult; metric: Metric }) {
  return (
    <Show
      when={props.result.summary.count > 0}
      fallback={<NginxEndpointTable result={props.result} metric={props.metric} />}
    >
      <div class="grid items-start gap-3 2xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <div class="min-w-0">
          <NginxEndpointTable result={props.result} metric={props.metric} />
        </div>
        <div class="min-w-0">
          <SidePanel result={props.result} metric={props.metric} />
        </div>
      </div>
    </Show>
  );
}

const NGINX_EXAMPLE =
  '203.0.113.7 - - [13/Oct/2026:12:33:59 +0400] "GET /api/orders HTTP/1.1" 200 866 "-" "Mozilla/5.0" rt=0.845 urt=0.842';

const VIEW_TITLES = {
  endpoints: "Endpoints",
  traffic: "Traffic",
  clients: "Clients",
  referrers: "Referrers",
  userAgents: "User agents",
} satisfies Record<NginxView, string>;

export function NginxAppView() {
  return (
    <Show
      when={nginxState.result}
      fallback={
        <Welcome
          mode="nginx"
          title="Nginx access logs"
          formats="Combined-format access logs, optionally with rt= and urt= timings, as plain files or archives. Rotated and gzipped logs can be dropped together."
          example={NGINX_EXAMPLE}
          panels={["Endpoints", "Requests over time"]}
        />
      }
    >
      {(result) => <NginxDashboard result={result()} />}
    </Show>
  );
}

function NginxDashboard(props: { result: NginxResult }) {
  const metric = () => nginxState.filters.metric;
  const view = () => nginxState.activeView;
  return (
    <div class="mx-auto flex w-full max-w-[1600px] flex-col gap-3 px-3 pb-8 lg:px-6">
      <div class="flex items-center justify-between gap-3 pt-4">
        <h1 class="text-lg font-semibold tracking-tight text-slate-900 dark:text-white">
          {VIEW_TITLES[view()]}
        </h1>
        <Show when={nginxState.isParsing}>
          <span class="text-xs font-medium text-violet-600 tabular-nums dark:text-violet-400">
            Updating… {nginxState.progress?.percent ?? 0}%
          </span>
        </Show>
      </div>
      <NginxKpiRow result={props.result} />
      <NginxFilterBar />
      <Switch>
        <Match when={view() === "endpoints"}>
          <Overview result={props.result} metric={metric()} />
        </Match>
        <Match when={view() === "traffic"}>
          <NginxTrafficView result={props.result} metric={metric()} />
        </Match>
        <Match when={view() === "clients"}>
          <Loading fallback={<p class="p-4 text-xs text-slate-500">Loading clients…</p>}>
            <NginxClientsView result={props.result} />
          </Loading>
        </Match>
        <Match when={view() === "referrers"}>
          <NginxReferrersView result={props.result} />
        </Match>
        <Match when={view() === "userAgents"}>
          <NginxUserAgentsView result={props.result} />
        </Match>
      </Switch>
      <Diagnostics result={props.result} />
    </div>
  );
}
