import { createMemo, createSignal, For, Show } from "solid-js";
import type { JSX } from "@solidjs/web";
import { filterNginx } from "../../hooks/useNginxParserWorker";
import { endpointKey, formatLatency, splitReferrer, valueSelection } from "../../nginx/describe";
import { statusSelection } from "../../nginx/describe";
import type {
  NginxBreakdown,
  NginxErrorGroup,
  NginxResult,
  NginxTimeBucket,
} from "../../nginx/types";
import { nginxState, nginxStore, type NginxSelection } from "../../store/nginxStore";
import { cn } from "../../utils/cn";
import { formatTimeRange, formatWeekdayDay } from "../../utils/dateTime";
import { formatBytes, formatNum, plural } from "../../utils/format";
import { ChartCard, ChartTabs, share, TabbedCard } from "../charts/kit";
import { HOUR_MS } from "../charts/time";
import { DataTable, type Column, type SortedRows } from "../ui/DataTable";
import { EmptyNote, inputClass, Panel, StatGrid, type Stat } from "../ui/primitives";
import { MODE_THEME } from "../ui/theme";
import {
  LatencyDistribution,
  NginxHeatmap,
  NginxTimeline,
  NginxTimelines,
  StatusList,
  TimingTable,
  type TimelineMetric,
} from "./NginxCharts";
import { KindIcon, SourceName } from "./NginxTags";
import {
  agentRows,
  chosenTime,
  coverage,
  endpointColumns,
  endpointSort,
  errorColumns,
  errorSelection,
  errorTables,
  isTimed,
  referrerRows,
  rowKey,
  sourceColumns,
  sourceSort,
  type AgentRow,
  type SourceRow,
} from "./tables";

const { select } = nginxStore.getState();

export const panelClass = "min-w-0 overflow-hidden";
export const NO_REQUESTS = "No requests match these filters.";
const CHART_GRID = "grid min-w-0 items-start gap-3 lg:grid-cols-2 2xl:grid-cols-1";

/** The open row of a view's own table. */
export function selectedKey(kind: NginxSelection["kind"]): string | undefined {
  const root = nginxState.drawer[0];
  return root?.kind === kind ? root.key : undefined;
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
  return (
    <Show when={isTimed()} fallback={<StatusPanel result={props.result} />}>
      <TabbedCard
        tabs={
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
        }
      >
        <Show when={tab() === "latency"} fallback={<StatusPanel result={props.result} />}>
          <LatencyDistribution summary={props.result.summary} height={280} />
        </Show>
      </TabbedCard>
    </Show>
  );
}

function StatusPanel(props: {
  result: NginxResult;
  /** Only these statuses. */
  from?: number;
  /** Rows listed before "Show all". */
  rows?: number;
}) {
  const counts = () =>
    props.result.statusCounts.filter(({ status }) => status >= (props.from ?? 0));
  return (
    <ChartCard testId="nginx-status-card" title="Status codes" meta={formatNum(counts().length)}>
      {/* The list brings its own padding. */}
      <div class="-mx-2 -mb-2">
        <StatusList counts={counts()} onSelect={openStatus} limit={props.rows} />
      </div>
    </ChartCard>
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
          <div class="flex min-w-0 flex-col gap-3">
            <NginxTimelines buckets={props.result} metrics={metrics()} height={200} />
          </div>
          <StatusPanel result={props.result} from={400} />
        </div>
      </div>
    </Show>
  );
}

// Traffic

function hourName(t: number, withDay: boolean): string {
  const range = formatTimeRange(t, HOUR_MS);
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
        <div class="flex min-w-0 flex-col gap-3">
          <NginxTimelines buckets={props.result} metrics={trafficMetrics()} />
        </div>
        {/* As tall as the charts beside it, with the latency or without. */}
        <div class="flex min-w-0 flex-col gap-3">
          <StatusPanel result={props.result} rows={14} />
          <Show when={isTimed()}>
            <LatencyDistribution summary={props.result.summary} height={250} />
          </Show>
        </div>
      </div>
      <Show when={isTimed()}>
        <TimingTable summary={props.result.summary} />
      </Show>
      <Show when={props.result.dailyStats.length >= 3}>
        <NginxHeatmap result={props.result} timed={isTimed()} />
      </Show>
    </Show>
  );
}

// Referrers and user agents

/**
 * A source view: its main table, with the same requests in broader groups beside it. Alone, the
 * main table takes the whole width.
 */
export const SOURCE_GRID =
  "grid items-start gap-3 min-[87.5rem]:has-[>:nth-child(2)]:grid-cols-[minmax(0,5fr)_minmax(500px,3fr)]";
export const SOURCE_SIDE =
  "grid min-w-0 items-start gap-3 xl:grid-cols-2 min-[87.5rem]:grid-cols-1";

/** One table of a source view; all of them are ranked by the header picked in any. */
export function SourceTable<T extends SourceRow>(props: {
  kind: NginxSelection["kind"];
  title: string;
  meta: string;
  rows: () => readonly T[];
  columns: Column<T>[];
  maxRows: number;
  testId: string;
  empty?: string;
  children?: JSX.Element;
}) {
  return (
    <Panel title={props.title} meta={props.meta} class={panelClass}>
      <DataTable
        mode="nginx"
        label={props.title}
        testId={props.testId}
        rows={props.rows()}
        columns={props.columns}
        sort={sourceSort(props.rows)}
        rowKey={rowKey}
        selectedKey={selectedKey(props.kind)}
        onSelect={(row) => select(row.selection)}
        rowHeight={44}
        maxRows={props.maxRows}
        minWidth={props.columns.length > 4 ? 600 : 460}
        empty={props.empty ?? NO_REQUESTS}
      />
      {props.children}
    </Panel>
  );
}

/** How many groups there are, and how much of the log they were made from. */
export function groupMeta(
  rows: readonly SourceRow[],
  sources: readonly NginxBreakdown[],
  count: number,
): string {
  const found = formatNum(rows.length);
  return sources.length < count ? `${found} in the ${coverage(sources, count)}` : found;
}

const pageColumns = sourceColumns("Page", referrerRows.page, (row) => {
  const { host, path } = splitReferrer(row.selection.key);
  return path ? <SourceName name={path} detail={host} mono /> : <SourceName name={host} />;
});

const siteColumns = sourceColumns(
  "Site",
  referrerRows.site,
  (row) => (
    <SourceName
      name={row.name}
      detail={row.selection.key === "-" ? "" : plural(row.members, "page")}
    />
  ),
  true,
);

export function ReferrersView(props: { result: NginxResult }) {
  return (
    <div class={SOURCE_GRID}>
      <SourceTable
        kind="referrer"
        title="Pages"
        meta={coverage(referrerRows.page(), props.result.referrerCount)}
        rows={referrerRows.page}
        columns={pageColumns}
        maxRows={16}
        testId="nginx-pages-table"
      />
      <Show when={referrerRows.site().length > 0}>
        <SourceTable
          kind="site"
          title="Sites"
          meta={coverage(referrerRows.site(), props.result.siteCount)}
          rows={referrerRows.site}
          columns={siteColumns}
          maxRows={16}
          testId="nginx-sites-table"
        />
      </Show>
    </div>
  );
}

const variants = (row: AgentRow) => plural(row.members, "variant");

const agentColumns = {
  client: sourceColumns("User agent", agentRows.client, (row) => (
    <SourceName icon={<KindIcon kind={row.agent} />} name={row.name} detail={variants(row)} />
  )),
  system: sourceColumns(
    "System",
    agentRows.system,
    (row) => <SourceName name={row.name} detail={variants(row)} />,
    true,
  ),
  type: sourceColumns(
    "Type",
    agentRows.type,
    (row) => (
      <SourceName icon={<KindIcon kind={row.agent} />} name={row.name} detail={variants(row)} />
    ),
    true,
  ),
};

export function UserAgentsView(props: { result: NginxResult }) {
  const meta = (rows: readonly AgentRow[]) =>
    groupMeta(rows, props.result.userAgents, props.result.userAgentCount);
  return (
    <div class={SOURCE_GRID}>
      <SourceTable
        kind="agent"
        title="Browsers and tools"
        meta={meta(agentRows.client())}
        rows={agentRows.client}
        columns={agentColumns.client}
        maxRows={16}
        testId="nginx-agents-table"
      />
      <Show when={agentRows.type().length > 0}>
        <div class={SOURCE_SIDE}>
          <Show when={agentRows.system().length > 0}>
            <SourceTable
              kind="agent"
              title="Systems"
              meta={meta(agentRows.system())}
              rows={agentRows.system}
              columns={agentColumns.system}
              maxRows={8}
              testId="nginx-systems-table"
            />
          </Show>
          <SourceTable
            kind="agent"
            title="Types"
            meta={meta(agentRows.type())}
            rows={agentRows.type}
            columns={agentColumns.type}
            maxRows={8}
            testId="nginx-types-table"
          />
        </div>
      </Show>
    </div>
  );
}
