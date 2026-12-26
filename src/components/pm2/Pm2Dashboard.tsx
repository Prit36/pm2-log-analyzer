import { createSignal, Show } from "solid-js";
import { pm2State } from "../../store/pm2Store";
import { Pm2KpiRow } from "./Pm2KpiRow";
import { Pm2FilterBar } from "./Pm2FilterBar";
import { EndpointTable } from "./EndpointTable";
import { filteredEndpoints } from "../../store/pm2Rows";
import { EndpointInspector } from "./EndpointInspector";
import { Pm2ChartPanel } from "./Pm2Charts";
import { CronTable } from "./CronTable";
import { formatNum } from "../../preferences/numbers";
import { Presence } from "../ui/Presence";
import { UnreadLines } from "../ui/UnreadLines";

export default function Pm2Dashboard() {
  const [selectedKey, setSelectedKey] = createSignal<string | null>(null);
  const hasCron = () => {
    const c = pm2State.result?.cronSummary;
    return !!c && c.starts + c.dones + c.fails > 0;
  };
  const selected = () => {
    const key = selectedKey();
    return key ? filteredEndpoints().all.find((r) => r.key === key) : undefined;
  };

  return (
    <>
      <Pm2KpiRow />
      <Pm2FilterBar />
      <div class="grid items-start gap-3 2xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <div class="min-w-0">
          <EndpointTable selectedKey={selectedKey()} onSelect={setSelectedKey} />
        </div>
        <Pm2ChartPanel onSelect={setSelectedKey} class="min-w-0 scroll-mt-20" />
      </div>
      <Show when={hasCron()}>
        <CronTable />
      </Show>
      <Show when={pm2State.result?.unmatchedCount}>
        {(count) => (
          <UnreadLines
            title={`${formatNum(count())} lines skipped`}
            count={count()}
            samples={pm2State.result?.unmatchedSample ?? []}
          />
        )}
      </Show>
      <Presence when={selected()}>
        {(row) => (
          <EndpointInspector
            row={row()}
            onSelect={setSelectedKey}
            onClose={() => setSelectedKey(null)}
          />
        )}
      </Presence>
    </>
  );
}
