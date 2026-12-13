import { createMemo, createSignal, For, Show } from "solid-js";
import { filterNginx } from "../../hooks/useNginxParserWorker";
import { endpointKey, formatLatency, splitReferrer, valueSelection } from "../../nginx/describe";
import { statusSelection } from "../../nginx/describe";
import type { NginxErrorGroup, NginxResult, NginxTimeBucket } from "../../nginx/types";
import { nginxState, nginxStore, type NginxSelection } from "../../store/nginxStore";
import { cn } from "../../utils/cn";
import { formatBytes, formatNum } from "../../utils/format";
import { ChartTabs, share } from "../charts/kit";
import { DAY_MS, formatWeekdayDay, HOUR_MS } from "../charts/time";
import { DataTable, type Column, type SortedRows } from "../ui/DataTable";
import { EmptyNote, inputClass, Panel, Segmented, StatGrid, type Stat } from "../ui/primitives";
import { MODE_THEME } from "../ui/theme";
import {
  LatencyDistribution,
  NginxHeatmap,
  NginxTimeline,
  StatusList,
  TimingTable,
  type TimelineMetric,
} from "./NginxCharts";
import { KindTag } from "./NginxTags";
import {
  agentGroup,
  agentRows,
  chosenTime,
  countColumns,
  coverage,
  endpointColumns,
  endpointSort,
  errorColumns,
  errorSelection,
  errorTables,
  isTimed,
  membersColumn,
  nameColumn,
  referrerGroup,
  referrerRows,
  rowKey,
  setAgentGroup,
  setReferrerGroup,
  sourceSort,
  strong,
  type AgentRow,
  type SourceRow,
} from "./tables";

const { select } = nginxStore.getState();

export const panelClass = "min-w-0 overflow-hidden";
export const NO_REQUESTS = "No requests match these filters.";
const CHART_GRID = "grid min-w-0 items-start gap-3 lg:grid-cols-2 2xl:grid-cols-1";

/** The open row of a view's own table. */
export function selectedKey(...kinds: NginxSelection["kind"][]): string | undefined {
  const root = nginxState.drawer[0];
  return root && kinds.includes(root.kind) ? root.key : undefined;
}

const openStatus = (status: number) => select(statusSelection(status));

const trafficMetrics = (): TimelineMetric[] =>
  isTimed() ? ["requests", "latency", "bandwidth"] : ["requests", "bandwidth"];

// Endpoints

const ROW_LIMITS = [50, 100, 250, 500];

function RowLimit() {
  const limits = () => {
    const { topN } = nginxState.filters;
    return ROW_LIMITS.includes(topN) ? ROW_LIMITS : [topN, ...ROW_LIMITS];
  };
  return (
    <select
      aria-label="Endpoints listed"
      class={cn(inputClass, MODE_THEME.nginx.ring, "h-7 text-xs")}
      value={nginxState.filters.topN}
      onChange={(e) => filterNginx({ topN: Number(e.currentTarget.value) })}
    >
      <For each={limits()}>{(limit) => <option value={limit}>Top {limit}</option>}</For>
    </select>
  );
}

export function EndpointsView(props: { result: NginxResult }) {
  return (
    <div class="grid items-start gap-3 2xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
      <Panel
        title="Endpoints"
        meta={coverage(props.result.endpoints, props.result.endpointCount)}
        actions={<RowLimit />}
        class={panelClass}
      >
        <DataTable
          mode="nginx"
          label="Endpoints"
          rows={props.result.endpoints}
          columns={endpointColumns()}
          sort={endpointSort}
          rowKey={endpointKey}
          selectedKey={selectedKey("endpoint")}
          onSelect={(row) => select(valueSelection("endpoint", endpointKey(row)))}
          rowHeight={44}
          maxRows={14}
          minWidth={isTimed() ? 1120 : 860}
          empty={NO_REQUESTS}
        />
      </Panel>
      <Show when={props.result.summary.count > 0}>
        <div class={CHART_GRID}>
          <NginxTimeline buckets={props.result} metrics={trafficMetrics()} />
          <ResponsesCard result={props.result} />
        </div>
      </Show>
    </div>
  );
}

/** How requests ended, and how long they took when that was logged. */
function ResponsesCard(props: { result: NginxResult }) {
  const [tab, setTab] = createSignal<"status" | "latency">("status");
  const tabs = () => (
    <ChartTabs
      label="Responses"
      mode="nginx"
      value={tab()}
      onChange={setTab}
      options={[
        { value: "status", label: "Status codes" },
        { value: "latency", label: "Distribution" },
      ]}
    />
  );
  return (
    <Show
      when={isTimed() && tab() === "latency"}
      fallback={<StatusPanel result={props.result} title={isTimed() ? tabs() : undefined} />}
    >
      <LatencyDistribution summary={props.result.summary} title={tabs()} height={280} />
    </Show>
  );
}

function StatusPanel(props: {
  result: NginxResult;
  /** Only these statuses. */
  from?: number;
  title?: ReturnType<typeof ChartTabs> | undefined;
}) {
  const counts = () =>
    props.result.statusCounts.filter(({ status }) => status >= (props.from ?? 0));
  return (
    <section
      data-testid="nginx-status-card"
      class="min-w-0 rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900"
    >
      <header class="flex items-baseline gap-2.5 px-3.5 pt-2.5 pb-1">
        {props.title ?? (
          <h2 class="text-[13px] font-semibold text-slate-900 dark:text-slate-100">Status codes</h2>
        )}
        <span class="text-xs text-slate-500 tabular-nums dark:text-slate-400">
          {formatNum(counts().length)}
        </span>
      </header>
      <StatusList counts={counts()} onSelect={openStatus} />
    </section>
  );
}

// Errors

function ErrorPanel(props: {
  title: string;
  table: SortedRows<NginxErrorGroup>;
  responses: number;
  groups: number;
  maxRows: number;
}) {
  const meta = () => {
    const shown = props.table.rows().length;
    const groups =
      shown < props.groups
        ? `top ${formatNum(shown)} of ${formatNum(props.groups)} distinct`
        : `${formatNum(props.groups)} distinct`;
    return `${formatNum(props.responses)} responses · ${groups}`;
  };
  return (
    <Show when={props.responses > 0}>
      <Panel title={props.title} meta={meta()} class={panelClass}>
        <DataTable
          mode="nginx"
          label={props.title}
          rows={props.table.rows()}
          columns={errorColumns}
          sort={props.table}
          rowKey={(row) => errorSelection(row).key}
          selectedKey={selectedKey("status")}
          onSelect={(row) => select(errorSelection(row))}
          maxRows={props.maxRows}
          minWidth={940}
          empty=""
        />
      </Panel>
    </Show>
  );
}

export function ErrorsView(props: { result: NginxResult }) {
  const summary = () => props.result.summary;
  const metrics = (): TimelineMetric[] => {
    const client = summary().errorCount > summary().serverErrorCount;
    const out: TimelineMetric[] = summary().serverErrorCount > 0 ? ["server"] : [];
    return client ? [...out, "client"] : out;
  };
  return (
    <Show
      when={summary().errorCount > 0}
      fallback={
        <Panel title="Errors" class={panelClass}>
          <EmptyNote>{summary().count > 0 ? "No 4xx or 5xx responses." : NO_REQUESTS}</EmptyNote>
        </Panel>
      }
    >
      <div class="grid items-start gap-3 2xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <div class="flex min-w-0 flex-col gap-3">
          <ErrorPanel
            title="Server errors"
            table={errorTables.server}
            responses={summary().serverErrorCount}
            groups={props.result.errorGroupCounts[1]}
            maxRows={8}
          />
          <ErrorPanel
            title="Client errors"
            table={errorTables.client}
            responses={summary().errorCount - summary().serverErrorCount}
            groups={props.result.errorGroupCounts[0]}
            maxRows={12}
          />
        </div>
        <div class={CHART_GRID}>
          <NginxTimeline buckets={props.result} metrics={metrics()} />
          <StatusPanel result={props.result} from={400} />
        </div>
      </div>
    </Show>
  );
}

// Traffic

function hourName(t: number, withDay: boolean): string {
  const hour = (t % DAY_MS) / HOUR_MS;
  const clock = (value: number) => `${String(value).padStart(2, "0")}:00`;
  const range = `${clock(hour)}–${clock((hour + 1) % 24)}`;
  return withDay ? `${formatWeekdayDay(t)}, ${range}` : range;
}

/** The hours that stand out, each with what it stands out by. */
function peakHours(result: NginxResult): Stat[] {
  const top = (score: (bucket: NginxTimeBucket) => number | null) => {
    let best: NginxTimeBucket | null = null;
    let bestScore = 0;
    for (const bucket of result.hourlyStats) {
      const value = bucket.count > 0 ? score(bucket) : null;
      if (value !== null && value > bestScore) {
        best = bucket;
        bestScore = value;
      }
    }
    return best;
  };
  const name = (bucket: NginxTimeBucket) => hourName(bucket.t, result.dailyStats.length > 1);
  const out: Stat[] = [];
  const busiest = top((bucket) => bucket.count);
  if (busiest)
    out.push({
      label: "Busiest hour",
      value: name(busiest),
      detail: `${formatNum(busiest.count)} requests`,
    });
  const slowest = top((bucket) => chosenTime(bucket).p95Ms);
  if (slowest)
    out.push({
      label: "Slowest hour",
      value: name(slowest),
      detail: `p95 ${formatLatency(chosenTime(slowest).p95Ms)}`,
    });
  const failing = top((bucket) => bucket.errorCount / bucket.count);
  if (failing)
    out.push({
      label: "Highest error rate",
      value: name(failing),
      detail: `${share(failing.errorCount, failing.count)} of ${formatNum(failing.count)}`,
    });
  const heaviest = top((bucket) => bucket.bodyBytes);
  if (heaviest)
    out.push({
      label: "Most data sent",
      value: name(heaviest),
      detail: formatBytes(heaviest.bodyBytes),
    });
  return out;
}

const STAT_COLUMNS = new Map([
  [1, "grid-cols-1 sm:grid-cols-1"],
  [2, "grid-cols-1 sm:grid-cols-2"],
  [3, "grid-cols-1 sm:grid-cols-3"],
  [4, "grid-cols-1 sm:grid-cols-2 xl:grid-cols-4"],
]);

export function TrafficView(props: { result: NginxResult }) {
  const peaks = createMemo(() => peakHours(props.result));
  return (
    <Show
      when={props.result.summary.count > 0}
      fallback={
        <Panel title="Traffic" class={panelClass}>
          <EmptyNote>{NO_REQUESTS}</EmptyNote>
        </Panel>
      }
    >
      <Show when={props.result.hourlyStats.length > 1}>
        <StatGrid items={peaks()} class={STAT_COLUMNS.get(peaks().length) ?? ""} />
      </Show>
      <div class="grid items-start gap-3 xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <NginxTimeline
          testId="nginx-timeline"
          buckets={props.result}
          metrics={trafficMetrics()}
          height={300}
        />
        <StatusPanel result={props.result} />
      </div>
      <Show when={isTimed()}>
        <div class="grid items-start gap-3 lg:grid-cols-2">
          <LatencyDistribution summary={props.result.summary} height={250} />
          <TimingTable summary={props.result.summary} />
        </div>
      </Show>
      <Show when={props.result.dailyStats.length >= 3}>
        <NginxHeatmap result={props.result} timed={isTimed()} />
      </Show>
    </Show>
  );
}

// Referrers and user agents

const siteColumns: Column<SourceRow>[] = [
  nameColumn("Site"),
  membersColumn("Pages"),
  ...countColumns(referrerRows),
];

const pageColumns: Column<SourceRow>[] = [
  nameColumn("Page", (row) => {
    const { host, path } = splitReferrer(row.selection.key);
    return (
      <span class="flex items-baseline gap-1.5" title={row.selection.key}>
        <span class={cn("shrink-0", strong)}>{host}</span>
        <span class="truncate font-mono-data text-[12px] text-slate-500 dark:text-slate-400">
          {path === "/" ? "" : path}
        </span>
      </span>
    );
  }),
  ...countColumns(referrerRows),
];

export function ReferrersView(props: { result: NginxResult }) {
  const bySite = () => referrerGroup() === "site";
  return (
    <Panel
      title={bySite() ? "Sites" : "Pages"}
      meta={coverage(
        referrerRows(),
        bySite() ? props.result.siteCount : props.result.referrerCount,
      )}
      actions={
        <Segmented
          label="Group by"
          size="sm"
          value={referrerGroup()}
          onChange={(group) => {
            select(null);
            setReferrerGroup(group);
          }}
          activeClass={MODE_THEME.nginx.segActive}
          options={[
            { value: "site", label: "Site" },
            { value: "page", label: "Page" },
          ]}
        />
      }
      class={panelClass}
    >
      <DataTable
        mode="nginx"
        label="Referrers"
        testId="nginx-referrers-table"
        rows={referrerRows()}
        columns={bySite() ? siteColumns : pageColumns}
        sort={sourceSort(referrerRows)}
        rowKey={rowKey}
        selectedKey={selectedKey("site", "referrer")}
        onSelect={(row) => select(row.selection)}
        rowHeight={44}
        maxRows={16}
        minWidth={820}
        empty={NO_REQUESTS}
      />
    </Panel>
  );
}

const AGENT_TITLES = {
  client: "Browsers and tools",
  system: "Systems",
  type: "Types",
} satisfies Record<ReturnType<typeof agentGroup>, string>;

const agentMetrics = [membersColumn<AgentRow>("Variants"), ...countColumns(agentRows)];

const agentColumns = {
  client: [
    nameColumn<AgentRow>("User agent", (row) => (
      <span class="flex items-center gap-2">
        <span class="w-23 shrink-0">
          <KindTag kind={row.agent} />
        </span>
        <span class={cn("truncate", strong)}>{row.name}</span>
      </span>
    )),
    ...agentMetrics,
  ],
  system: [nameColumn<AgentRow>("System"), ...agentMetrics],
  type: [nameColumn<AgentRow>("Type", (row) => <KindTag kind={row.agent} />), ...agentMetrics],
} satisfies Record<ReturnType<typeof agentGroup>, Column<AgentRow>[]>;

export function UserAgentsView(props: { result: NginxResult }) {
  const meta = () => {
    const { userAgents, userAgentCount } = props.result;
    const found = formatNum(agentRows().length);
    return userAgents.length < userAgentCount
      ? `${found} in the ${coverage(userAgents, userAgentCount)}`
      : found;
  };
  return (
    <Panel
      title={AGENT_TITLES[agentGroup()]}
      meta={meta()}
      actions={
        <Segmented
          label="Group by"
          size="sm"
          value={agentGroup()}
          onChange={(group) => {
            select(null);
            setAgentGroup(group);
          }}
          activeClass={MODE_THEME.nginx.segActive}
          options={[
            { value: "client", label: "Browser" },
            { value: "system", label: "System" },
            { value: "type", label: "Type" },
          ]}
        />
      }
      class={panelClass}
    >
      <DataTable
        mode="nginx"
        label="User agents"
        testId="nginx-agents-table"
        rows={agentRows()}
        columns={agentColumns[agentGroup()]}
        sort={sourceSort(agentRows)}
        rowKey={rowKey}
        selectedKey={selectedKey("agent")}
        onSelect={(row) => select(row.selection)}
        rowHeight={44}
        maxRows={16}
        minWidth={820}
        empty={NO_REQUESTS}
      />
    </Panel>
  );
}
