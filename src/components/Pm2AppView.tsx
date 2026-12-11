import { useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { useAnalysisStore } from "../store/analysisStore";
import { KpiRow } from "./KpiRow";
import { FilterBar } from "./FilterBar";
import { ApiTable, useFilteredApiRows } from "./ApiTable";
import { EndpointInspector } from "./EndpointInspector";
import {
  Pm2Heatmap,
  Pm2LatencyDistribution,
  Pm2TopEndpoints,
  Pm2TrafficChart,
  usePm2ShowHeatmap,
} from "./Pm2Charts";
import { CronTable, useFilteredCronRows } from "./CronTable";
import { SkippedDisclosure } from "./SkippedDisclosure";
import { Welcome } from "./ui/Welcome";

const PM2_EXAMPLE = "2026-07-24T00:00:10: GET /api/orders/7f3a 200 142.5 ms - 512";

/** Progress lives here, not in the dashboard: each tick would re-render every chart. */
function Pm2Updating() {
  const percent = useAnalysisStore((s) => (s.isParsing ? (s.progress?.percent ?? 0) : null));
  if (percent === null) return null;
  return (
    <span className="text-xs font-medium text-blue-600 tabular-nums dark:text-blue-400">
      Updating… {percent}%
    </span>
  );
}

function Pm2Welcome() {
  const { isParsing, progress } = useAnalysisStore(
    useShallow((s) => ({ isParsing: s.isParsing, progress: s.progress })),
  );
  return (
    <Welcome
      mode="pm2"
      title="PM2 API logs"
      formats="PM2 out/error logs as .log or .txt, or zipped, gzipped, RAR, 7z and TAR archives of them. Everything is parsed on this device."
      example={PM2_EXAMPLE}
      panels={["Endpoints", "Requests over time"]}
      isParsing={isParsing}
      progress={progress}
    />
  );
}

export function Pm2AppView() {
  const { hasData, hasCron, totalRequests } = useAnalysisStore(
    useShallow((s) => {
      const c = s.result?.cronSummary;
      return {
        hasData: s.hasData,
        hasCron: !!c && c.starts + c.dones + c.fails > 0,
        totalRequests: s.result?.summary.matched ?? 0,
      };
    }),
  );
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const { all: allRows, rows: apiRows, matchedEndpoints, matchedRequests } = useFilteredApiRows();
  const cronRows = useFilteredCronRows();
  const showHeatmap = usePm2ShowHeatmap();

  if (!hasData) return <Pm2Welcome />;

  const selected = selectedKey ? allRows.find((r) => r.key === selectedKey) : undefined;
  const inspector = selected && (
    <EndpointInspector
      row={selected}
      totalRequests={totalRequests}
      onClose={() => setSelectedKey(null)}
    />
  );
  const table = (
    <ApiTable
      rows={apiRows}
      matched={matchedEndpoints}
      selectedKey={selectedKey}
      onSelect={setSelectedKey}
    />
  );

  const top = (
    <Pm2TopEndpoints rows={allRows} onSelect={setSelectedKey} className="xl:col-span-1" />
  );

  return (
    <div className="mx-auto flex w-full max-w-[1600px] flex-col gap-3 px-3 pb-8 lg:px-6">
      <div className="flex items-center justify-between gap-3 pt-4">
        <h1 className="text-lg font-semibold tracking-tight text-slate-900 dark:text-white">
          API latency
        </h1>
        <Pm2Updating />
      </div>
      <KpiRow />
      <FilterBar
        matchedRequests={matchedRequests}
        matchedEndpoints={matchedEndpoints}
        totalRequests={totalRequests}
      />
      <div className="grid gap-3 xl:grid-cols-3">
        <Pm2TrafficChart className="xl:col-span-2" />
        <Pm2LatencyDistribution rows={allRows} />
      </div>
      {showHeatmap && <Pm2Heatmap />}
      <div className="grid items-start gap-3 xl:grid-cols-3">
        <div className="min-w-0 xl:col-span-2">{table}</div>
        {top}
      </div>
      {hasCron && <CronTable rows={cronRows} />}
      <SkippedDisclosure />
      {inspector}
    </div>
  );
}
