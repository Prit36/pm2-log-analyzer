/** The rows behind each view's table, shared with the drawer that steps through them. */
import {
  formatShare,
  formatBytes,
  formatDuration,
  formatMs,
  formatNum,
  formatRatio,
} from "../../preferences/numbers";
import { createRoot, Show } from "solid-js";
import {
  clientLabel,
  formatReads,
  indexLabel,
  planText,
  readsPerResult,
  shapeIssues,
  shapeText,
  userLabel,
} from "../../mongo/describe";
import type {
  MongoClient,
  MongoCollection,
  MongoIndexUsage,
  MongoMetrics,
  MongoShape,
  MongoSuggestion,
  MongoUser,
} from "../../mongo/types";
import { mongoState, collectionLabel, userTools } from "../../store/mongoStore";
import { formatClock, formatDay } from "../../preferences/dates";
import { BarCell, createSortedRows, shared, type Column } from "../ui/DataTable";
import { copyText } from "../ui/copyText";
import { CopyButton } from "../ui/Inspector";
import { QueryLine } from "./MongoTags";

const EMPTY: never[] = [];
const muted = "text-slate-500 dark:text-slate-400";
const strong = "font-medium text-slate-900 dark:text-slate-100";
const mono = "truncate font-mono-data text-[12px]";

const totalMs = () => mongoState.result?.summary.totalMs ?? 0;

function timeColumn<T extends { totalMs: number }>(rows: () => readonly T[]): Column<T> {
  const largest = shared(() => largestTime(rows()));
  return {
    id: "totalMs",
    label: "Total time",
    width: "150px",
    sort: (row) => row.totalMs,
    render: (row) => (
      <BarCell
        kind="mongo"
        value={formatDuration(row.totalMs)}
        detail={formatShare(row.totalMs, totalMs())}
        share={row.totalMs / Math.max(1, largest())}
      />
    ),
  };
}

function largestTime(rows: readonly { totalMs: number }[]): number {
  let largest = 0;
  for (const row of rows) if (row.totalMs > largest) largest = row.totalMs;
  return largest;
}

function runsColumn<T extends { count: number }>(label: string, width = "80px"): Column<T> {
  return {
    id: "count",
    label,
    width,
    align: "right",
    sort: (row) => row.count,
    render: (row) => formatNum(row.count),
  };
}

function msColumn<T extends MongoMetrics>(
  id: "p50Ms" | "p95Ms" | "maxMs",
  label: string,
): Column<T> {
  return {
    id,
    label,
    width: "72px",
    align: "right",
    sort: (row) => row[id],
    render: (row) => (
      <span class={id === "p95Ms" ? strong : undefined}>
        {row.count > 0 ? formatMs(row[id]) : "—"}
      </span>
    ),
  };
}

function readsColumn<T extends { docs: number; returned: number }>(): Column<T> {
  return {
    id: "reads",
    label: "Read / result",
    width: "96px",
    align: "right",
    sort: readsPerResult,
    render: (row) => (
      <span
        title={`${formatNum(row.docs)} documents read, ${formatNum(row.returned)} returned`}
        class={readsPerResult(row) >= 100 ? "text-amber-700 dark:text-amber-400" : undefined}
      >
        {formatReads(row)}
      </span>
    ),
  };
}

// Queries

const shapeSource = () => mongoState.result?.shapes ?? EMPTY;

export const shapeColumns: Column<MongoShape>[] = [
  {
    id: "query",
    label: "Query",
    width: "minmax(0,1fr)",
    sort: (shape) => `${shape.ns} ${shape.op}`,
    render: (shape) => (
      <span class="flex flex-col gap-1">
        <QueryLine
          op={shape.op}
          ns={shape.ns}
          issues={shapeIssues(shape).map(({ issue }) => issue)}
        />
        <span class={`${mono} ${muted}`} title={shape.text}>
          {shapeText(shape)}
        </span>
      </span>
    ),
  },
  runsColumn("Runs"),
  timeColumn(shapeSource),
  msColumn("p50Ms", "p50"),
  msColumn("p95Ms", "p95"),
  msColumn("maxMs", "Max"),
  readsColumn(),
];

// Indexes

const suggestionSource = () => mongoState.result?.suggestions ?? EMPTY;
export const suggestionKey = (row: MongoSuggestion) => `${row.ns}|${row.keys}`;

export const suggestionColumns: Column<MongoSuggestion>[] = [
  {
    id: "keys",
    label: "Index",
    width: "minmax(0,1fr)",
    sort: (row) => `${row.ns} ${row.keys}`,
    render: (row) => (
      <span class="flex items-center gap-2">
        <span class="flex min-w-0 flex-1 flex-col gap-1">
          <span class={`truncate ${strong}`}>{collectionLabel(row.ns)}</span>
          <span class={`${mono} text-emerald-700 dark:text-emerald-400`} title={row.keys}>
            {row.keys}
          </span>
        </span>
        <CopyButton
          label="Copy createIndex command"
          onCopy={() => void copyText(row.command, "Index command copied")}
        />
      </span>
    ),
  },
  {
    id: "plan",
    label: "Plan now",
    width: "minmax(0,0.45fr)",
    sort: (row) => row.plan,
    render: (row) => (
      <span class={`block ${mono} ${muted}`} title={row.plan}>
        {planText(row.plan)}
      </span>
    ),
  },
  {
    id: "shapes",
    label: "Queries",
    width: "72px",
    align: "right",
    sort: (row) => row.shapes.length,
    render: (row) => formatNum(row.shapes.length),
  },
  runsColumn("Runs"),
  { ...timeColumn<MongoSuggestion>(suggestionSource), label: "Time affected" },
  readsColumn(),
];

const indexSource = () => mongoState.result?.indexes ?? EMPTY;
const keysPerResult = (row: MongoIndexUsage) => row.keysRead / Math.max(1, row.returned);
export const indexKey = (row: MongoIndexUsage) => `${row.ns}|${row.keys}`;

export const indexColumns: Column<MongoIndexUsage>[] = [
  {
    id: "keys",
    label: "Index",
    width: "minmax(0,1fr)",
    sort: (row) => `${row.ns} ${row.keys}`,
    render: (row) => (
      <span class="flex flex-col gap-1">
        <span class={`truncate ${strong}`}>{collectionLabel(row.ns)}</span>
        <span
          class={`${mono} ${row.keys === "COLLSCAN" ? "text-amber-700 dark:text-amber-400" : muted}`}
          title={row.keys}
        >
          {indexLabel(row.keys)}
        </span>
      </span>
    ),
  },
  {
    id: "shapes",
    label: "Queries",
    width: "72px",
    align: "right",
    sort: (row) => row.shapes,
    render: (row) => formatNum(row.shapes),
  },
  runsColumn("Runs"),
  timeColumn(indexSource),
  msColumn("p95Ms", "p95"),
  {
    id: "entries",
    label: "Keys / result",
    title: "Index keys examined per document returned",
    width: "96px",
    align: "right",
    sort: keysPerResult,
    render: (row) => (
      <span
        class={keysPerResult(row) >= 100 ? "text-amber-700 dark:text-amber-400" : undefined}
        title={`${formatNum(row.keysRead)} keys examined, ${formatNum(row.returned)} returned`}
      >
        {formatRatio(keysPerResult(row))}
      </span>
    ),
  },
];

// Collections

const collectionSource = () => mongoState.result?.collections ?? EMPTY;

export const collectionColumns: Column<MongoCollection>[] = [
  {
    id: "ns",
    label: "Collection",
    width: "minmax(0,1fr)",
    sort: (row) => row.ns,
    render: (row) => (
      <span class={`block truncate ${strong}`} title={row.ns}>
        {collectionLabel(row.ns)}
      </span>
    ),
  },
  {
    id: "shapes",
    label: "Queries",
    width: "72px",
    align: "right",
    sort: (row) => row.shapes,
    render: (row) => formatNum(row.shapes),
  },
  runsColumn("Runs"),
  timeColumn(collectionSource),
  msColumn("p50Ms", "p50"),
  msColumn("p95Ms", "p95"),
  msColumn("maxMs", "Max"),
  {
    id: "collscans",
    label: "Unindexed",
    width: "84px",
    align: "right",
    sort: (row) => row.collscans / row.count,
    render: (row) => (
      <span
        title={`${formatNum(row.collscans)} collection scans`}
        class={row.collscans >= row.count / 10 ? "text-amber-700 dark:text-amber-400" : undefined}
      >
        {formatShare(row.collscans, row.count)}
      </span>
    ),
  },
  {
    id: "readKb",
    label: "Storage read",
    width: "96px",
    align: "right",
    sort: (row) => row.readKb,
    render: (row) => formatBytes(row.readKb * 1024),
  },
  readsColumn(),
];

// Clients

const clientSource = () => mongoState.result?.clients ?? EMPTY;

export const clientColumns: Column<MongoClient>[] = [
  {
    id: "name",
    label: "Address",
    width: "minmax(0,1fr)",
    sort: (row) => row.name,
    render: (row) => (
      <span class={`block truncate font-mono-data ${strong}`}>{clientLabel(row.name)}</span>
    ),
  },
  {
    id: "users",
    label: "Users",
    width: "minmax(0,1fr)",
    render: (row) => (
      <span class={`block truncate ${muted}`} title={row.users.join(", ")}>
        {row.users.join(", ") || "—"}
      </span>
    ),
  },
  runsColumn("Slow queries", "92px"),
  timeColumn(clientSource),
  msColumn("p95Ms", "p95"),
  {
    id: "opened",
    label: "Connections",
    width: "88px",
    align: "right",
    sort: (row) => row.opened,
    render: (row) => formatNum(row.opened),
  },
  {
    id: "logins",
    label: "Logins",
    width: "72px",
    align: "right",
    sort: (row) => row.logins,
    render: (row) => formatNum(row.logins),
  },
  {
    id: "failedLogins",
    label: "Failed logins",
    width: "96px",
    align: "right",
    sort: (row) => row.failedLogins,
    render: (row) => (
      <span class={row.failedLogins > 0 ? "text-rose-600 dark:text-rose-400" : muted}>
        {formatNum(row.failedLogins)}
      </span>
    ),
  },
];

// Users

const userSource = () => mongoState.result?.users ?? EMPTY;

/** A time of day over its date. */
function momentColumn(id: "from" | "to", label: string): Column<MongoUser> {
  return {
    id,
    label,
    width: "96px",
    sort: (row) => row.active[id],
    render: (row) => (
      <Show when={row.active[id] > 0} fallback="—">
        <span class="flex flex-col gap-0.5">
          <span class={strong}>{formatClock(row.active[id])}</span>
          <span class={`text-xs ${muted}`}>{formatDay(row.active[id])}</span>
        </span>
      </Show>
    ),
  };
}

/** When a user was active, on the time axis all rows share; square roots keep quiet times seen. */
function ActivityStrip(props: { values: number[] }) {
  const path = () => {
    const largest = Math.sqrt(Math.max(1, ...props.values));
    return props.values
      .map((value, i) => {
        const height = value > 0 ? Math.max(2, (Math.sqrt(value) / largest) * 24) : 0;
        return height > 0 ? `M${i + 0.1} 24v${-height.toFixed(1)}h0.8v${height.toFixed(1)}z` : "";
      })
      .join("");
  };
  return (
    <svg
      viewBox={`0 0 ${props.values.length} 25`}
      preserveAspectRatio="none"
      class="h-[25px] w-full"
      aria-hidden="true"
    >
      <path d={`M0 24h${props.values.length}v1H0z`} class="fill-slate-200 dark:fill-slate-700/80" />
      <path d={path()} class="fill-emerald-500 dark:fill-emerald-400/90" />
    </svg>
  );
}

export const userColumns: Column<MongoUser>[] = [
  {
    id: "name",
    label: "User",
    width: "minmax(0,1fr)",
    sort: (row) => row.name,
    render: (row) => (
      <span class="flex flex-col gap-1">
        <span class="flex items-baseline gap-2">
          <span class={`truncate ${row.name ? strong : muted}`}>{userLabel(row.name)}</span>
          <span class={`text-[11px] ${muted}`}>{row.db}</span>
        </span>
        <span
          class={`truncate text-xs ${muted}`}
          title={[...row.clients, ...userTools(row)].join("\n")}
        >
          {[
            row.clientCount > 1 ? `${formatNum(row.clientCount)} addresses` : row.clients[0],
            userTools(row).join(", "),
          ]
            .filter(Boolean)
            .join(" · ")}
        </span>
      </span>
    ),
  },
  {
    id: "trend",
    label: "Activity",
    width: "minmax(0,0.5fr)",
    render: (row) => <ActivityStrip values={row.trend} />,
  },
  momentColumn("from", "First activity"),
  momentColumn("to", "Last activity"),
  runsColumn("Slow queries", "88px"),
  { ...timeColumn(userSource), width: "130px" },
  {
    id: "changes",
    label: "Changes",
    width: "64px",
    align: "right",
    sort: (row) => row.changes,
    render: (row) => (
      <span class={row.changes > 0 ? undefined : muted}>{formatNum(row.changes)}</span>
    ),
  },
  {
    id: "denied",
    label: "Denied",
    width: "64px",
    align: "right",
    sort: (row) => row.denied,
    render: (row) => (
      <span class={row.denied > 0 ? "text-amber-700 dark:text-amber-400" : muted}>
        {formatNum(row.denied)}
      </span>
    ),
  },
  {
    id: "logins",
    label: "Logins",
    width: "72px",
    align: "right",
    sort: (row) => row.logins,
    render: (row) => (
      <span class="flex flex-col gap-0.5">
        <span>{formatNum(row.logins)}</span>
        <Show when={row.failedLogins > 0}>
          <span class="text-xs text-rose-600 dark:text-rose-400">
            {formatNum(row.failedLogins)} failed
          </span>
        </Show>
      </span>
    ),
  },
];

export const tables = createRoot(() => {
  const byTime = { id: "totalMs", dir: "desc" } as const;
  return {
    shape: createSortedRows(shapeSource, shapeColumns, byTime),
    suggestion: createSortedRows(suggestionSource, suggestionColumns, byTime),
    index: createSortedRows(indexSource, indexColumns, byTime),
    collection: createSortedRows(collectionSource, collectionColumns, byTime),
    client: createSortedRows(clientSource, clientColumns, byTime),
    user: createSortedRows(userSource, userColumns, byTime),
  };
});
