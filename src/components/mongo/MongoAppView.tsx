import { Match, Show, Switch } from "solid-js";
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
import { Welcome } from "../ui/Welcome";

const MONGO_EXAMPLE =
  '{"t":{"$date":"2026-09-10T08:12:01Z"},"msg":"Slow query","attr":{"ns":"app.orders","durationMillis":742}}';

const VIEW_TITLES = {
  patterns: "Query patterns",
  slow_queries: "Slow query log",
  users: "Users & clients",
  charts: "Charts",
  diagnostics: "Diagnostics",
} satisfies Record<MongoActiveView, string>;

export function MongoAppView() {
  return (
    <>
      <Show
        when={mongoState.hasData}
        fallback={
          <Welcome
            mode="mongo"
            title="MongoDB slow queries"
            formats="mongod JSON logs (4.4 and later) as .log or .json, or archives of them. Slow-query lines are grouped into query shapes with index suggestions."
            example={MONGO_EXAMPLE}
            panels={["Query patterns", "Slow queries over time"]}
          />
        }
      >
        <div class="mx-auto flex w-full max-w-[1600px] flex-col gap-3 px-3 pb-8 lg:px-6">
          <div class="flex items-center justify-between gap-3 pt-4">
            <h1 class="text-lg font-semibold tracking-tight text-slate-900 dark:text-white">
              {VIEW_TITLES[mongoState.activeView]}
            </h1>
            <Show when={mongoState.isParsing}>
              <span class="text-xs font-medium text-emerald-600 tabular-nums dark:text-emerald-400">
                Updating… {mongoState.progress?.percent ?? 0}%
              </span>
            </Show>
          </div>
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
      </Show>
      <MongoQueryDetailModal />
    </>
  );
}
