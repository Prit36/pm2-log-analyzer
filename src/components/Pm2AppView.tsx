import { createSignal, Show } from "solid-js";
import { analysisState } from "../store/analysisStore";
import { KpiRow } from "./KpiRow";
import { FilterBar } from "./FilterBar";
import { ApiTable, filteredApi } from "./ApiTable";
import { EndpointInspector } from "./EndpointInspector";
import {
  Pm2Heatmap,
  Pm2LatencyDistribution,
  Pm2TopEndpoints,
  Pm2TrafficChart,
  pm2ShowHeatmap,
} from "./Pm2Charts";
import { CronTable } from "./CronTable";
import { SkippedDisclosure } from "./SkippedDisclosure";
import { Welcome } from "./ui/Welcome";

const PM2_EXAMPLE = "2026-07-24T00:00:10: GET /api/orders/7f3a 200 142.5 ms - 512";

export function Pm2AppView() {
  return (
    <Show
      when={analysisState.hasData}
      fallback={
        <Welcome
          mode="pm2"
          title="PM2 API logs"
          formats="PM2 out/error logs as .log or .txt, or zipped, gzipped, RAR, 7z and TAR archives of them. Everything is parsed on this device."
          example={PM2_EXAMPLE}
          panels={["Endpoints", "Requests over time"]}
        />
      }
    >
      <Pm2Dashboard />
    </Show>
  );
}

function Pm2Dashboard() {
  const [selectedKey, setSelectedKey] = createSignal<string | null>(null);
  const hasCron = () => {
    const c = analysisState.result?.cronSummary;
    return !!c && c.starts + c.dones + c.fails > 0;
  };
  const selected = () => {
    const key = selectedKey();
    return key ? filteredApi().all.find((r) => r.key === key) : undefined;
  };

  return (
    <div class="mx-auto flex w-full max-w-[1600px] flex-col gap-3 px-3 pb-8 lg:px-6">
      <div class="flex items-center justify-between gap-3 pt-4">
        <h1 class="text-lg font-semibold tracking-tight text-slate-900 dark:text-white">
          API latency
        </h1>
        <Show when={analysisState.isParsing}>
          <span class="text-xs font-medium text-blue-600 tabular-nums dark:text-blue-400">
            Updating… {analysisState.progress?.percent ?? 0}%
          </span>
        </Show>
      </div>
      <KpiRow />
      <FilterBar />
      <div class="grid gap-3 xl:grid-cols-3">
        <Pm2TrafficChart class="xl:col-span-2" />
        <Pm2LatencyDistribution />
      </div>
      <Show when={pm2ShowHeatmap()}>
        <Pm2Heatmap />
      </Show>
      <div class="grid items-start gap-3 xl:grid-cols-3">
        <div class="min-w-0 xl:col-span-2">
          <ApiTable selectedKey={selectedKey()} onSelect={setSelectedKey} />
        </div>
        <Pm2TopEndpoints onSelect={setSelectedKey} class="xl:col-span-1" />
      </div>
      <Show when={hasCron()}>
        <CronTable />
      </Show>
      <SkippedDisclosure />
      <Show when={selected()}>
        {(row) => (
          <EndpointInspector
            row={row()}
            totalRequests={analysisState.result?.summary.matched ?? 0}
            onClose={() => setSelectedKey(null)}
          />
        )}
      </Show>
    </div>
  );
}
