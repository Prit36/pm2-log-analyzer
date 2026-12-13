import { createSignal, Show } from "solid-js";
import { analysisState } from "../store/analysisStore";
import { KpiRow } from "./KpiRow";
import { FilterBar } from "./FilterBar";
import { ApiTable, filteredApi } from "./ApiTable";
import { EndpointInspector } from "./EndpointInspector";
import { Pm2ChartPanel } from "./Pm2Charts";
import { CronTable } from "./CronTable";
import { SkippedDisclosure } from "./SkippedDisclosure";
import { PageHeader } from "./shell/PageHeader";
import { Presence } from "./ui/Presence";

export default function Pm2Dashboard() {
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
    <div class="rise-children mx-auto flex w-full max-w-[1600px] flex-col gap-3 px-3 pb-8 lg:px-6">
      <PageHeader mode="pm2" title="API latency" />
      <KpiRow />
      <FilterBar />
      <div class="grid items-start gap-3 2xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <div class="min-w-0">
          <ApiTable selectedKey={selectedKey()} onSelect={setSelectedKey} />
        </div>
        <Pm2ChartPanel onSelect={setSelectedKey} class="min-w-0 scroll-mt-20" />
      </div>
      <Show when={hasCron()}>
        <CronTable />
      </Show>
      <SkippedDisclosure />
      <Presence when={selected()}>
        {(row) => (
          <EndpointInspector
            row={row()}
            onSelect={setSelectedKey}
            onClose={() => setSelectedKey(null)}
          />
        )}
      </Presence>
    </div>
  );
}
