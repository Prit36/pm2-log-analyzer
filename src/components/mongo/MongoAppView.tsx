import { useShallow } from "zustand/react/shallow";
import { useMongoStore, type MongoActiveView } from "../../store/mongoStore";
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

/** Progress lives here, not in the dashboard: each tick would re-render every chart. */
function MongoUpdating() {
  const percent = useMongoStore((s) => (s.isParsing ? (s.progress?.percent ?? 0) : null));
  if (percent === null) return null;
  return (
    <span className="text-xs font-medium text-emerald-600 tabular-nums dark:text-emerald-400">
      Updating… {percent}%
    </span>
  );
}

function MongoWelcome() {
  const { isParsing, progress } = useMongoStore(
    useShallow((s) => ({ isParsing: s.isParsing, progress: s.progress })),
  );
  return (
    <Welcome
      mode="mongo"
      title="MongoDB slow queries"
      formats="mongod JSON logs (4.4 and later) as .log or .json, or archives of them. Slow-query lines are grouped into query shapes with index suggestions."
      example={MONGO_EXAMPLE}
      panels={["Query patterns", "Slow queries over time"]}
      isParsing={isParsing}
      progress={progress}
    />
  );
}

export function MongoAppView() {
  const { hasData, activeView } = useMongoStore(
    useShallow((s) => ({
      hasData: s.hasData,
      activeView: s.activeView,
    })),
  );

  if (!hasData) {
    return (
      <>
        <MongoWelcome />
        <MongoQueryDetailModal />
      </>
    );
  }

  return (
    <div className="mx-auto flex w-full max-w-[1600px] flex-col gap-3 px-3 pb-8 lg:px-6">
      <div className="flex items-center justify-between gap-3 pt-4">
        <h1 className="text-lg font-semibold tracking-tight text-slate-900 dark:text-white">
          {VIEW_TITLES[activeView]}
        </h1>
        <MongoUpdating />
      </div>
      <MongoKpiRow />
      <MongoFilterBar />
      {activeView === "patterns" && (
        <>
          <MongoIndexAdvisor />
          <MongoPatternTable />
        </>
      )}
      {activeView === "slow_queries" && <MongoSlowQueryTable />}
      {activeView === "users" && <MongoUserActivityPanel />}
      {activeView === "charts" && <MongoCharts />}
      {activeView === "diagnostics" && <MongoDiagnosticsPanel />}
      <MongoQueryDetailModal />
    </div>
  );
}
