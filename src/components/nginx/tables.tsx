/** The rows behind each view's table, shared with the drawer that steps through them. */
import { createRoot, createSignal, Show } from "solid-js";
import { filterNginx } from "../../hooks/useNginxParserWorker";
import {
  addCounts,
  agentLabel,
  clientErrors,
  endpointKey,
  formatLatency,
  groupSelection,
  noCounts,
  statusSelection,
  valueSelection,
} from "../../nginx/describe";
import { countryName, ipInfoState, type IpInfo } from "../../nginx/ipLookup";
import {
  NGINX_SORT_KEYS,
  NGINX_SOURCE_SORTS,
  type NginxBreakdown,
  type NginxCounts,
  type NginxEndpoint,
  type NginxErrorGroup,
  type NginxFocusField,
  type NginxLatency,
} from "../../nginx/types";
import { agentKindLabel, parseUserAgent, type AgentKind } from "../../nginx/userAgent";
import { nginxState, type NginxSelection } from "../../store/nginxStore";
import { preferencesState } from "../../store/preferencesStore";
import { cn } from "../../utils/cn";
import { formatMoment } from "../../utils/dateTime";
import { formatBytes, formatDuration, formatNum } from "../../utils/format";
import { share } from "../charts/kit";
import { BarCell, createSortedRows, shared, type Column, type SortedRows } from "../ui/DataTable";
import { EndpointLabel, StatusTag } from "./NginxTags";

const EMPTY: never[] = [];
export const strong = "font-medium text-slate-900 dark:text-slate-100";
const faint = "text-slate-400 dark:text-slate-600";

const result = () => nginxState.result;
const total = () => result()?.summary.count ?? 0;

/** The timing the dashboard shows: the whole request, or the upstream's part. */
export function chosenTime(row: { requestTime: NginxLatency; upstreamTime: NginxLatency }) {
  return nginxState.filters.metric === "request" ? row.requestTime : row.upstreamTime;
}

/** Whether the chosen timing is in the log at all. */
export const isTimed = () => {
  const summary = result()?.summary;
  return summary !== undefined && chosenTime(summary).count > 0;
};

// Columns shared by every table of request counts

function largestCount(rows: readonly NginxCounts[]): number {
  let largest = 1;
  for (const row of rows) if (row.count > largest) largest = row.count;
  return largest;
}

function ErrorCell(props: { errors: number; count: number; tone?: string }) {
  return (
    <Show when={props.errors > 0} fallback={<span class={faint}>0</span>}>
      <span class="inline-flex items-baseline gap-1.5">
        <span class="text-[11px] text-slate-500 dark:text-slate-400">
          {share(props.errors, props.count)}
        </span>
        <span class={props.tone}>{formatNum(props.errors)}</span>
      </span>
    </Show>
  );
}

const SERVER_ERROR = "font-medium text-rose-600 dark:text-rose-400";

/** Requests, errors and bytes; the ids are what the parser can rank by. */
export function countColumns<T extends NginxCounts>(rows: () => readonly T[]): Column<T>[] {
  const largest = shared(() => largestCount(rows()));
  return [
    {
      id: "count",
      label: "Requests",
      width: "150px",
      sort: (row) => row.count,
      render: (row) => (
        <BarCell
          mode="nginx"
          value={formatNum(row.count)}
          detail={share(row.count, total())}
          share={row.count / largest()}
        />
      ),
    },
    {
      id: "clientErrors",
      label: "4xx",
      width: "96px",
      align: "right",
      sort: clientErrors,
      render: (row) => <ErrorCell errors={clientErrors(row)} count={row.count} />,
    },
    {
      id: "serverErrors",
      label: "5xx",
      width: "88px",
      align: "right",
      sort: (row) => row.serverErrorCount,
      render: (row) => (
        <ErrorCell errors={row.serverErrorCount} count={row.count} tone={SERVER_ERROR} />
      ),
    },
    {
      id: "bytes",
      label: "Data",
      width: "76px",
      align: "right",
      sort: (row) => row.bodyBytes,
      render: (row) => formatBytes(row.bodyBytes),
    },
  ];
}

// Endpoints: the parser sorts all of them and sends the first ones

const endpointRows = () => result()?.endpoints ?? EMPTY;

export const endpointSort: SortedRows<NginxEndpoint> = {
  rows: endpointRows,
  state: () => ({ id: nginxState.filters.sortKey, dir: nginxState.filters.sortDir }),
  toggle: ({ id }) => {
    const sortKey = NGINX_SORT_KEYS.find((key) => key === id);
    if (!sortKey) return;
    const { filters } = nginxState;
    const first = sortKey === "path" ? "asc" : "desc";
    const flipped = filters.sortDir === "desc" ? "asc" : "desc";
    filterNginx({ sortKey, sortDir: filters.sortKey === sortKey ? flipped : first });
  },
};

function latencyColumn(id: "avgMs" | "p95Ms" | "p99Ms", label: string): Column<NginxEndpoint> {
  return {
    id,
    label,
    width: "68px",
    align: "right",
    sort: (row) => chosenTime(row)[id] ?? -1,
    render: (row) => (
      <span class={id === "p95Ms" ? strong : undefined}>{formatLatency(chosenTime(row)[id])}</span>
    ),
  };
}

const endpointColumn: Column<NginxEndpoint> = {
  id: "path",
  label: "Endpoint",
  width: "minmax(0,1fr)",
  sort: (row) => row.path,
  render: (row) => <EndpointLabel method={row.method} path={row.path} />,
};

const endpointCounts = countColumns(endpointRows);

const timedColumns: Column<NginxEndpoint>[] = [
  endpointColumn,
  ...endpointCounts.slice(0, 3),
  latencyColumn("avgMs", "Avg"),
  latencyColumn("p95Ms", "p95"),
  latencyColumn("p99Ms", "p99"),
  {
    id: "totalMs",
    label: "Total time",
    width: "84px",
    align: "right",
    sort: (row) => chosenTime(row).totalMs,
    render: (row) => formatDuration(chosenTime(row).totalMs),
  },
  endpointCounts[3]!,
];

const untimedColumns: Column<NginxEndpoint>[] = [
  endpointColumn,
  ...endpointCounts,
  {
    id: "size",
    label: "Per request",
    width: "84px",
    align: "right",
    render: (row) => formatBytes(Math.round(row.bodyBytes / Math.max(1, row.count))),
  },
];

export const endpointColumns = () => (isTimed() ? timedColumns : untimedColumns);

// Errors

const serverSource = () => (result()?.errors ?? EMPTY).filter((row) => row.status >= 500);
const clientSource = () => (result()?.errors ?? EMPTY).filter((row) => row.status < 500);

export const errorSelection = (row: NginxErrorGroup) =>
  statusSelection(row.status, valueSelection("endpoint", endpointKey(row)).focus);

export const errorColumns: Column<NginxErrorGroup>[] = [
  {
    id: "status",
    label: "Status",
    // Phones show the code alone.
    width: "clamp(52px, 100vw - 450px, 190px)",
    sort: (row) => row.status,
    render: (row) => (
      <span class="flex items-center gap-2 max-sm:*:last:not-first:hidden">
        <StatusTag status={row.status} withText />
      </span>
    ),
  },
  {
    id: "path",
    label: "Endpoint",
    width: "minmax(0,1fr)",
    sort: (row) => row.path,
    render: (row) => <EndpointLabel method={row.method} path={row.path} />,
  },
  {
    id: "count",
    label: "Responses",
    width: "84px",
    align: "right",
    sort: (row) => row.count,
    render: (row) => <span class={strong}>{formatNum(row.count)}</span>,
  },
  {
    id: "rate",
    label: "Of endpoint",
    width: "92px",
    align: "right",
    sort: (row) => row.count / Math.max(1, row.endpointCount),
    render: (row) => (
      <span title={`${formatNum(row.endpointCount)} requests to this endpoint`}>
        {share(row.count, row.endpointCount)}
      </span>
    ),
  },
  {
    id: "clients",
    label: "Clients",
    width: "64px",
    align: "right",
    sort: (row) => row.clients,
    render: (row) => formatNum(row.clients),
  },
  {
    id: "last",
    label: "Last seen",
    width: "140px",
    align: "right",
    sort: (row) => row.last,
    render: (row) => formatMoment(row.last),
  },
];

export const errorTables = createRoot(() => ({
  server: createSortedRows(serverSource, errorColumns, { id: "count", dir: "desc" }),
  client: createSortedRows(clientSource, errorColumns, { id: "count", dir: "desc" }),
}));

// Clients, referrers and user agents: the parser's top rows, as they are or in groups

/** A value, or several under one name, with how many it stands for. */
export type SourceRow = NginxCounts & {
  selection: NginxSelection;
  name: string;
  members: number;
};

export type ClientRow = SourceRow & { place: string; asn: number | null; org: string };
export type AgentRow = SourceRow & { agent: AgentKind };

export const rowKey = (row: SourceRow) => row.selection.key;

export const [clientGroup, setClientGroup] = createSignal<"address" | "country" | "network">(
  "address",
);
export const [referrerGroup, setReferrerGroup] = createSignal<"site" | "page">("site");
export const [agentGroup, setAgentGroup] = createSignal<"client" | "system" | "type">("client");

function rankValue(row: NginxCounts): number {
  switch (nginxState.filters.sourceSort) {
    case "count":
      return row.count;
    case "clientErrors":
      return clientErrors(row);
    case "serverErrors":
      return row.serverErrorCount;
    case "bytes":
      return row.bodyBytes;
  }
}

/** The headers of these tables have the parser rank every value again, largest first. */
export function sourceSort<T extends SourceRow>(rows: () => readonly T[]): SortedRows<T> {
  return {
    rows,
    state: () => ({ id: nginxState.filters.sourceSort, dir: "desc" }),
    toggle: ({ id }) => {
      const picked = NGINX_SOURCE_SORTS.find((key) => key === id);
      if (picked && picked !== nginxState.filters.sourceSort) filterNginx({ sourceSort: picked });
    },
  };
}

type Group<T> = { total: NginxCounts; values: string[]; first: T };

/** Adds up the rows with the same name, highest ranked first; rows without one are left out. */
export function grouped<T extends NginxBreakdown>(
  rows: readonly T[],
  field: NginxFocusField,
  nameOf: (row: T) => string | null,
): (SourceRow & { first: T })[] {
  const groups = new Map<string, Group<T>>();
  for (const row of rows) {
    const name = nameOf(row);
    if (name === null) continue;
    let group = groups.get(name);
    if (!group) groups.set(name, (group = { total: noCounts(), values: [], first: row }));
    addCounts(group.total, row);
    group.values.push(row.value);
  }
  return [...groups]
    .map(([name, { total, values, first }]) => ({
      ...total,
      name,
      members: values.length,
      first,
      selection: groupSelection(field, name, values),
    }))
    .sort((a, b) => rankValue(b) - rankValue(a) || b.count - a.count);
}

const PLACES = { private: "Private network", invalid: "Not an address" };

/** Where an address is, once it has been looked up. */
export function placeName(info: IpInfo | undefined): string {
  if (!info) {
    if (!preferencesState.ipLookup) return "Lookup off";
    return ipInfoState.loading > 0 ? "Looking up…" : "Unknown";
  }
  if (info.kind !== "public") return PLACES[info.kind];
  return info.country ? countryName(info.country) : "Unknown";
}

export const countryCode = (value: string): string | null => {
  const info = ipInfoState.infos[value];
  return info?.kind === "public" ? info.country : null;
};

export function networkOf(value: string): { org: string; asn: number | null } {
  const info = ipInfoState.infos[value];
  return info?.kind === "public" ? { org: info.org ?? "", asn: info.asn } : { org: "", asn: null };
}

export const clientRows = shared((): ClientRow[] => {
  const rows = result()?.clients ?? EMPTY;
  const placeOf = (row: NginxBreakdown) => placeName(ipInfoState.infos[row.value]);
  const group = clientGroup();
  if (group === "address")
    return rows.map((row) => {
      const selection = valueSelection("client", row.value);
      const name = selection.focus?.label ?? row.value;
      return {
        ...row,
        ...networkOf(row.value),
        selection,
        name,
        members: 1,
        place: placeOf(row),
      };
    });
  const named = grouped(rows, "client", (row) =>
    group === "country" ? placeOf(row) : networkOf(row.value).org || null,
  );
  return named.map(({ first, ...row }) => ({
    ...row,
    ...networkOf(first.value),
    place: placeOf(first),
  }));
});

export const referrerRows = shared((): SourceRow[] => {
  if (referrerGroup() === "site")
    return (result()?.sites ?? EMPTY).map(({ pages, ...row }) => {
      const selection = valueSelection("site", row.value);
      return { ...row, selection, name: selection.focus?.label ?? "", members: pages };
    });
  return (result()?.referrers ?? EMPTY).map((row) => {
    const selection = valueSelection("referrer", row.value);
    return { ...row, selection, name: selection.focus?.label ?? "", members: 1 };
  });
});

export const agentRows = shared((): AgentRow[] => {
  const group = agentGroup();
  const named = grouped(result()?.userAgents ?? EMPTY, "agent", ({ value }) => {
    const agent = parseUserAgent(value);
    if (group === "client") return agentLabel(agent);
    return group === "system" ? agent.os : agentKindLabel[agent.kind];
  });
  return named.map(({ first, ...row }) => ({ ...row, agent: parseUserAgent(first.value).kind }));
});

/** "top 100 of 3,387 · 71% of requests", when the parser sent only part of them. */
export function coverage(rows: readonly NginxCounts[], count: number): string {
  if (rows.length >= count) return formatNum(count);
  let covered = 0;
  for (const row of rows) covered += row.count;
  return `top ${formatNum(rows.length)} of ${formatNum(count)} · ${share(covered, total())} of requests`;
}

export function nameColumn<T extends SourceRow>(
  label: string,
  render?: Column<T>["render"],
): Column<T> {
  return {
    id: "name",
    label,
    width: "minmax(0,1fr)",
    render:
      render ??
      ((row) => (
        <span class={cn("block truncate", strong)} title={row.name}>
          {row.name}
        </span>
      )),
  };
}

export function membersColumn<T extends SourceRow>(label: string): Column<T> {
  return {
    id: "members",
    label,
    width: "84px",
    align: "right",
    render: (row) => formatNum(row.members),
  };
}

/** The rows of the table a selection comes from, in table order. */
export function siblings({ kind, focus }: NginxSelection): NginxSelection[] {
  switch (kind) {
    case "endpoint":
      return endpointRows().map((row) => valueSelection("endpoint", endpointKey(row)));
    case "status":
      if (!focus)
        return (result()?.statusCounts ?? EMPTY).map((row) => statusSelection(row.status));
      return [...errorTables.server.rows(), ...errorTables.client.rows()].map(errorSelection);
    case "client":
      return clientRows().map((row) => row.selection);
    case "site":
    case "referrer":
      return referrerRows().map((row) => row.selection);
    case "agent":
      return agentRows().map((row) => row.selection);
  }
}
