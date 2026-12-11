import { Match, Switch } from "solid-js";
import { mongoState, type MongoActiveView } from "../../store/mongoStore";
import { MongoKpiRow } from "./MongoKpiRow";
import { MongoFilterBar } from "./MongoFilterBar";
import { MongoIndexAdvisor } from "./MongoIndexAdvisor";
import { MongoPatternTable } from "./MongoPatternTable";
import { MongoSlowQueryTable } from "./MongoSlowQueryTable";
import { MongoCharts } from "./MongoCharts";
import { MongoDiagnosticsPanel } from "./MongoDiagnosticsPanel";
import { MongoUserActivityPanel } from "./MongoUserActivityPanel";
import { MongoQueryDetailModal } from "./MongoQueryDetailModal";
import { PageHeader } from "../shell/PageHeader";

const VIEW_TITLES = {
  patterns: "Query patterns",
  slow_queries: "Slow query log",
  users: "Users & clients",
  charts: "Charts",
  diagnostics: "Diagnostics",
} satisfies Record<MongoActiveView, string>;

export default function MongoDashboard() {
  return (
    <>
      <div class="mx-auto flex w-full max-w-[1600px] flex-col gap-3 px-3 pb-8 lg:px-6">
        <PageHeader mode="mongo" title={VIEW_TITLES[mongoState.activeView]} />
        <MongoKpiRow />
        <MongoFilterBar />
        <Switch>
          <Match when={mongoState.activeView === "patterns"}>
            <MongoIndexAdvisor />
            <MongoPatternTable />
          </Match>
          <Match when={mongoState.activeView === "slow_queries"}>
            <MongoSlowQueryTable />
          </Match>
          <Match when={mongoState.activeView === "users"}>
            <MongoUserActivityPanel />
          </Match>
          <Match when={mongoState.activeView === "charts"}>
            <MongoCharts />
          </Match>
          <Match when={mongoState.activeView === "diagnostics"}>
            <MongoDiagnosticsPanel />
          </Match>
        </Switch>
      </div>
      <MongoQueryDetailModal />
    </>
  );
}
