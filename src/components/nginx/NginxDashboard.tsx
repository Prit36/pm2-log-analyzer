import { For, lazy, Loading, Match, Show, Switch } from "solid-js";
import AlertTriangle from "@lucide/solid/icons/triangle-exclamation-point";
import ChevronDown from "@lucide/solid/icons/chevron-down";
import type { NginxResult } from "../../nginx/types";
import { nginxState } from "../../store/nginxStore";
import { cn } from "../../utils/cn";
import { formatNum } from "../../utils/format";
import { PageHeader } from "../shell/PageHeader";
import { EmptyNote } from "../ui/primitives";
import { NginxFilterBar, NginxViewTabs } from "./NginxFilterBar";
import { NginxInspector } from "./NginxInspector";
import { NginxKpiRow } from "./NginxKpiRow";
import {
  EndpointsView,
  ErrorsView,
  ReferrersView,
  TrafficView,
  UserAgentsView,
} from "./NginxViews";
import { NGINX_VIEW_INFO } from "./views";

const ClientsView = lazy(() => import("./NginxClients"));

export default function NginxDashboard(props: { result: NginxResult }) {
  const view = () => nginxState.activeView;
  return (
    <div class="rise-children mx-auto flex w-full max-w-[1600px] flex-col gap-3 px-3 pb-8 lg:px-6">
      <PageHeader mode="nginx" title={NGINX_VIEW_INFO[view()].label} />
      <NginxViewTabs />
      <NginxKpiRow result={props.result} />
      <NginxFilterBar />
      <Switch>
        <Match when={view() === "endpoints"}>
          <EndpointsView result={props.result} />
        </Match>
        <Match when={view() === "errors"}>
          <ErrorsView result={props.result} />
        </Match>
        <Match when={view() === "traffic"}>
          <TrafficView result={props.result} />
        </Match>
        <Match when={view() === "clients"}>
          <Loading
            fallback={
              <div class="animate-late">
                <EmptyNote>Loading clients…</EmptyNote>
              </div>
            }
          >
            <ClientsView result={props.result} />
          </Loading>
        </Match>
        <Match when={view() === "referrers"}>
          <ReferrersView result={props.result} />
        </Match>
        <Match when={view() === "userAgents"}>
          <UserAgentsView result={props.result} />
        </Match>
      </Switch>
      <UnreadLines result={props.result} />
      <NginxInspector />
    </div>
  );
}

/** Lines the parser could not read; amber once they are more than a few odd ones. */
function UnreadLines(props: { result: NginxResult }) {
  const d = () => props.result.diagnostics;
  const warn = () => d().unmatchedCount + d().invalidTimingCount > d().totalLines * 0.01;
  const parts = () =>
    [
      d().unmatchedCount > 0 ? `${formatNum(d().unmatchedCount)} lines skipped` : "",
      d().invalidTimingCount > 0 ? `${formatNum(d().invalidTimingCount)} unreadable timings` : "",
    ].filter(Boolean);
  return (
    <Show when={parts().length > 0}>
      <details
        class={cn(
          "disclosure group rounded-xl border",
          warn()
            ? "border-amber-200 bg-amber-50/60 text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/20 dark:text-amber-300"
            : "border-slate-200 bg-white text-slate-700 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300",
        )}
      >
        <summary class="flex cursor-pointer list-none items-center gap-2 rounded-xl px-3.5 py-2.5 text-[13px] font-medium [&::-webkit-details-marker]:hidden">
          <Show when={warn()}>
            <AlertTriangle class="size-3.5 shrink-0" aria-hidden="true" />
          </Show>
          {parts().join(" · ")}
          <span class="font-normal text-slate-500 tabular-nums dark:text-slate-400">
            of {formatNum(d().totalLines)}
          </span>
          <Show when={d().unmatchedSample.length > 0}>
            <ChevronDown
              class="ml-auto size-4 shrink-0 text-slate-400 transition-transform group-open:rotate-180"
              aria-hidden="true"
            />
          </Show>
        </summary>
        <Show when={d().unmatchedSample.length > 0}>
          <ul class="max-h-48 space-y-1 overflow-auto border-t border-slate-100 px-3.5 py-2.5 font-mono-data text-[11px] text-slate-600 dark:border-slate-800 dark:text-slate-400">
            <For each={d().unmatchedSample}>
              {(line) => (
                <li class="truncate" title={line}>
                  {line}
                </li>
              )}
            </For>
          </ul>
        </Show>
      </details>
    </Show>
  );
}
