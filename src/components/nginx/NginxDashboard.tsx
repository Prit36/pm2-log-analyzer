import { lazy, Loading, Match, Show, Switch } from "solid-js";
import type { NginxResult } from "../../nginx/types";
import { nginxState } from "../../store/nginxStore";
import { formatNum } from "../../preferences/numbers";
import { EmptyNote } from "../ui/primitives";
import { UnreadLines } from "../ui/UnreadLines";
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

const ClientsView = lazy(() => import("./NginxClients"));

export default function NginxDashboard() {
  return <Show when={nginxState.result}>{(result) => <Report result={result()} />}</Show>;
}

function Report(props: { result: NginxResult }) {
  const view = () => nginxState.activeView;
  return (
    <>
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
      <Unread result={props.result} />
      <NginxInspector />
    </>
  );
}

function Unread(props: { result: NginxResult }) {
  const d = () => props.result.diagnostics;
  const title = () =>
    [
      d().unmatchedCount > 0 ? `${formatNum(d().unmatchedCount)} lines skipped` : "",
      d().invalidTimingCount > 0 ? `${formatNum(d().invalidTimingCount)} unreadable timings` : "",
    ]
      .filter(Boolean)
      .join(" · ");
  return (
    <Show when={title()}>
      <UnreadLines
        title={title()}
        count={d().unmatchedCount}
        samples={d().unmatchedSample}
        total={d().totalLines}
        isWarning={d().unmatchedCount + d().invalidTimingCount > d().totalLines * 0.01}
      />
    </Show>
  );
}
