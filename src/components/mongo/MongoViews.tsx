import { createMemo, createSignal, Show } from "solid-js";
import { filterMongo } from "../../hooks/useMongoParserWorker";
import { clientLabel } from "../../mongo/describe";
import type { MongoDriver, MongoOperation, MongoOrder } from "../../mongo/types";
import { mongoState, mongoStore } from "../../store/mongoStore";
import { formatMoment } from "../../utils/dateTime";
import { formatCountAxisTick, formatDuration, formatNum } from "../../utils/format";
import { ChartCard, ChartTabs, chartColors } from "../charts/kit";
import { SyncedTimeline } from "../charts/SyncedTimeline";
import { fillGaps, HOUR_MS } from "../charts/time";
import { DataTable, type Column } from "../ui/DataTable";
import { Panel, Segmented, StatGrid } from "../ui/primitives";
import { MODE_THEME } from "../ui/theme";
import { MongoChartPanel } from "./MongoCharts";
import { QueryLine } from "./MongoTags";
import {
  clientColumns,
  collectionColumns,
  indexColumns,
  indexKey,
  shapeColumns,
  suggestionColumns,
  suggestionKey,
  tables,
  userColumns,
} from "./tables";

const { select } = mongoStore.getState();

/** Rows with two lines of text. */
export const TALL_ROW = 58;
const panelClass = "min-w-0 overflow-hidden";
const NO_QUERIES = "No slow queries match these filters.";

/** The open row of a view's own table. */
export function selectedKey(kind: string): string | undefined {
  const root = mongoState.drawer[0];
  return root?.kind === kind ? root.key : undefined;
}

export function QueriesView() {
  return (
    <div class="grid items-start gap-3 2xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
      <Panel title="Queries" meta={formatNum(tables.shape.rows().length)} class={panelClass}>
        <DataTable
          mode="mongo"
          label="Queries"
          rows={tables.shape.rows()}
          columns={shapeColumns}
          sort={tables.shape}
          rowKey={(row) => row.id}
          selectedKey={selectedKey("shape")}
          onSelect={(row) => select({ kind: "shape", key: row.id })}
          rowHeight={TALL_ROW}
          maxRows={10}
          minWidth={880}
          empty={NO_QUERIES}
        />
      </Panel>
      <MongoChartPanel class="min-w-0" />
    </div>
  );
}

export function IndexesView() {
  // A query can need several indexes, so its time is counted once.
  const affected = createMemo(() => {
    const served = new Set(tables.suggestion.rows().flatMap((row) => row.shapes));
    let time = 0;
    for (const shape of mongoState.result?.shapes ?? [])
      if (served.has(shape.id)) time += shape.totalMs;
    return time;
  });
  return (
    <>
      <Panel
        title="Missing indexes"
        meta={`${formatNum(tables.suggestion.rows().length)} · ${formatDuration(affected())} of slow query time`}
        class={panelClass}
      >
        <DataTable
          mode="mongo"
          label="Missing indexes"
          rows={tables.suggestion.rows()}
          columns={suggestionColumns}
          sort={tables.suggestion}
          rowKey={suggestionKey}
          selectedKey={selectedKey("suggestion")}
          onSelect={(row) =>
            select({ kind: "suggestion", key: suggestionKey(row), suggestion: row })
          }
          rowHeight={TALL_ROW}
          maxRows={7}
          minWidth={900}
          empty="No missing indexes found."
        />
      </Panel>
      <Panel title="Indexes used" meta={formatNum(tables.index.rows().length)} class={panelClass}>
        <DataTable
          mode="mongo"
          label="Indexes used"
          rows={tables.index.rows()}
          columns={indexColumns}
          sort={tables.index}
          rowKey={indexKey}
          selectedKey={selectedKey("index")}
          onSelect={(row) => select({ kind: "index", key: indexKey(row) })}
          rowHeight={TALL_ROW}
          maxRows={9}
          minWidth={780}
          empty={NO_QUERIES}
        />
      </Panel>
    </>
  );
}

export function CollectionsView() {
  return (
    <Panel title="Collections" meta={formatNum(tables.collection.rows().length)} class={panelClass}>
      <DataTable
        mode="mongo"
        label="Collections"
        rows={tables.collection.rows()}
        columns={collectionColumns}
        sort={tables.collection}
        rowKey={(row) => row.ns}
        selectedKey={selectedKey("collection")}
        onSelect={(row) => select({ kind: "collection", key: row.ns })}
        rowHeight={44}
        maxRows={18}
        minWidth={1040}
        empty={NO_QUERIES}
      />
    </Panel>
  );
}

const ORDERS = [
  { value: "duration", label: "Slowest" },
  { value: "docs", label: "Most read" },
  { value: "planning", label: "Longest planning" },
  { value: "time", label: "Latest" },
] satisfies { value: MongoOrder; label: string }[];

const strong = "font-medium text-slate-900 dark:text-slate-100";

const operationColumns: Column<MongoOperation>[] = [
  {
    id: "query",
    label: "Query",
    width: "minmax(0,1fr)",
    render: (row) => <QueryLine op={row.op} ns={row.ns} issues={row.issues} />,
  },
  { id: "at", label: "Time", width: "140px", render: (row) => formatMoment(row.at) },
  {
    id: "duration",
    label: "Duration",
    width: "72px",
    align: "right",
    render: (row) => <span class={strong}>{formatDuration(row.durationMs)}</span>,
  },
  {
    id: "planning",
    label: "Planning",
    width: "72px",
    align: "right",
    render: (row) => (row.planningMs > 0 ? formatDuration(row.planningMs) : "—"),
  },
  {
    id: "docs",
    label: "Docs read",
    width: "92px",
    align: "right",
    render: (row) => formatNum(row.docs),
  },
  {
    id: "returned",
    label: "Returned",
    width: "80px",
    align: "right",
    render: (row) => formatNum(row.returned),
  },
  {
    id: "client",
    label: "Client",
    width: "120px",
    render: (row) => (
      <span class="block truncate font-mono-data text-[12px]">{clientLabel(row.client)}</span>
    ),
  },
];

export function OperationsView() {
  const rows = () => mongoState.result?.operations ?? [];
  const total = () => mongoState.result?.summary.count ?? 0;
  return (
    <Panel
      title="Runs"
      meta={
        rows().length < total()
          ? `top ${formatNum(rows().length)} of ${formatNum(total())}`
          : formatNum(total())
      }
      actions={
        <Segmented
          label="Order"
          size="sm"
          value={mongoState.filters.order}
          onChange={(order) => {
            select(null);
            filterMongo({ order });
          }}
          activeClass={MODE_THEME.mongo.segActive}
          options={ORDERS}
        />
      }
      class={panelClass}
    >
      <DataTable
        mode="mongo"
        label="Slowest runs"
        rows={rows()}
        columns={operationColumns}
        rowKey={(row) => String(row.row)}
        selectedKey={selectedKey("operation")}
        onSelect={(row) => select({ kind: "operation", key: String(row.row), operation: row })}
        maxRows={18}
        minWidth={1000}
        empty={NO_QUERIES}
      />
    </Panel>
  );
}

const plain = (text: string) => <span class="block truncate">{text || "—"}</span>;

const driverColumns: Column<MongoDriver>[] = [
  {
    id: "name",
    label: "Driver",
    width: "minmax(0,1fr)",
    render: (row) => (
      <span class="flex items-baseline gap-2 overflow-hidden">
        <span class={`truncate ${strong}`}>
          {row.name.replaceAll("|", " + ") || "Unknown driver"}
        </span>
        <span class="shrink-0 text-xs text-slate-500 dark:text-slate-400">
          {row.version.replaceAll("|", " + ")}
        </span>
      </span>
    ),
  },
  { id: "app", label: "Application", width: "minmax(0,0.6fr)", render: (row) => plain(row.app) },
  {
    id: "platform",
    label: "Runtime",
    width: "minmax(0,0.8fr)",
    render: (row) => plain(row.platform),
  },
  { id: "os", label: "System", width: "minmax(0,0.8fr)", render: (row) => plain(row.os) },
  {
    id: "connections",
    label: "Connections",
    width: "96px",
    align: "right",
    render: (row) => <span class={strong}>{formatNum(row.connections)}</span>,
  },
];

export function UsersView() {
  const rows = () => tables.user.rows();
  /** The time the activity strips cover. */
  const covers = () => {
    const { from, to } = mongoState.result?.span ?? { from: 0, to: 0 };
    return to > 0 ? ` · ${formatMoment(from)} – ${formatMoment(to)}` : "";
  };
  return (
    <Panel title="Users" meta={formatNum(rows().length) + covers()} class={panelClass}>
      <DataTable
        mode="mongo"
        label="Users"
        rows={rows()}
        columns={userColumns}
        sort={tables.user}
        rowKey={(row) => row.name}
        selectedKey={selectedKey("user")}
        onSelect={(row) => select({ kind: "user", key: row.name })}
        rowHeight={TALL_ROW}
        maxRows={12}
        minWidth={1120}
        empty="No user activity matches these filters."
      />
    </Panel>
  );
}

type ClientGroup = "clients" | "drivers";
const GROUP_TITLES = {
  clients: "Addresses",
  drivers: "Drivers",
} satisfies Record<ClientGroup, string>;

export function ClientsView() {
  const [group, setGroup] = createSignal<ClientGroup>("clients");
  const drivers = createMemo(() =>
    [...(mongoState.result?.drivers ?? [])].sort((a, b) => b.connections - a.connections),
  );
  const count = () =>
    group() === "clients" ? (mongoState.result?.clientCount ?? 0) : drivers().length;
  return (
    <>
      <Panel
        title={GROUP_TITLES[group()]}
        meta={formatNum(count())}
        actions={
          <Segmented
            label="Group by"
            size="sm"
            value={group()}
            onChange={(value) => {
              select(null);
              setGroup(value);
            }}
            activeClass={MODE_THEME.mongo.segActive}
            options={[
              { value: "clients", label: "Address" },
              { value: "drivers", label: "Driver" },
            ]}
          />
        }
        class={panelClass}
      >
        <Show when={group() === "clients"}>
          <DataTable
            mode="mongo"
            label="Addresses"
            rows={tables.client.rows()}
            columns={clientColumns}
            sort={tables.client}
            rowKey={(row) => row.name}
            selectedKey={selectedKey("client")}
            onSelect={(row) => select({ kind: "client", key: row.name })}
            rowHeight={44}
            maxRows={12}
            minWidth={1000}
            empty="No clients in this log."
          />
        </Show>
        <Show when={group() === "drivers"}>
          <DataTable
            mode="mongo"
            label="Drivers"
            rows={drivers()}
            columns={driverColumns}
            rowKey={(row) => Object.values(row).join()}
            maxRows={12}
            minWidth={820}
            empty="No driver details in this log."
          />
        </Show>
      </Panel>
      <Show when={(mongoState.result?.connections.hourly.length ?? 0) > 0}>
        <ConnectionsCard />
      </Show>
    </>
  );
}

function ConnectionsCard() {
  const c = chartColors;
  const [metric, setMetric] = createSignal<"opened" | "peak">("opened");
  const connections = () => mongoState.result?.connections;
  const data = createMemo(() =>
    fillGaps<{ t: number; opened: number; peak: number | null }>(
      (connections()?.hourly ?? []).map(({ t, opened, peak }) => ({
        t,
        opened,
        peak: peak || null,
      })),
      HOUR_MS,
      (t) => ({ t, opened: 0, peak: null }),
    ),
  );
  const panels = createMemo(() => [
    metric() === "opened"
      ? {
          id: "opened",
          label: "Connections opened",
          kind: "stack" as const,
          height: 200,
          format: formatNum,
          tick: formatCountAxisTick,
          totalLabel: "opened",
          series: [{ key: "opened", label: "Opened", color: c().accent.mongo }],
        }
      : {
          id: "peak",
          label: "Connections open at once",
          kind: "area" as const,
          height: 200,
          format: formatNum,
          tick: formatCountAxisTick,
          series: [{ key: "peak", label: "Most open", color: c().accent.mongo }],
        },
  ]);
  const failed = () => connections()?.failedLogins ?? 0;
  return (
    <>
      <StatGrid
        items={[
          { label: "Connections opened", value: formatNum(connections()?.opened ?? 0) },
          { label: "Most open at once", value: formatNum(connections()?.peak ?? 0) },
          { label: "Logins", value: formatNum(connections()?.logins ?? 0) },
          {
            label: "Failed logins",
            value: formatNum(failed()),
            tone: failed() > 0 ? "text-rose-600 dark:text-rose-400" : undefined,
          },
        ]}
      />
      <ChartCard
        testId="mongo-connections-chart"
        title={
          <ChartTabs
            label="Connections"
            mode="mongo"
            value={metric()}
            onChange={setMetric}
            options={[
              { value: "opened", label: "Opened" },
              { value: "peak", label: "Open at once" },
            ]}
          />
        }
        meta="per hour"
      >
        <SyncedTimeline
          data={data()}
          granularity="hour"
          multiDay={(mongoState.result?.dates.length ?? 0) > 1}
          panels={panels()}
        />
      </ChartCard>
    </>
  );
}
