import { createMemo, Match, Show, Switch } from "solid-js";
import House from "@lucide/solid/icons/house";
import Loader from "@lucide/solid/icons/loader-circle";
import RotateCcw from "@lucide/solid/icons/rotate-ccw";
import { ipInfoState, retryIpLookup } from "../../nginx/ipLookup";
import type { NginxResult } from "../../nginx/types";
import { nginxStore } from "../../store/nginxStore";
import { preferencesState } from "../../store/preferencesStore";
import { cn } from "../../utils/cn";
import { formatNum } from "../../utils/format";
import { openPreferences } from "../shell/Preferences";
import { DataTable, type Column } from "../ui/DataTable";
import { Panel, Segmented } from "../ui/primitives";
import { MODE_THEME } from "../ui/theme";
import { NO_REQUESTS, panelClass, selectedKey } from "./NginxViews";
import {
  clientGroup,
  clientRows,
  countColumns,
  countryCode,
  coverage,
  membersColumn,
  nameColumn,
  rowKey,
  setClientGroup,
  sourceSort,
  strong,
  type ClientRow,
} from "./tables";

const { select } = nginxStore.getState();

// Windows does not render emoji flags, so the flag-icons SVGs come with this lazy view.
const flagUrls = import.meta.glob<string>("/node_modules/flag-icons/flags/4x3/*.svg", {
  query: "?url",
  import: "default",
  eager: true,
});
const flags = new Map(
  Object.entries(flagUrls).map(([path, url]) => [
    path.slice(path.lastIndexOf("/") + 1, -4).toUpperCase(),
    url,
  ]),
);

const firstAddress = (row: ClientRow) => row.selection.focus?.values[0] ?? "";

function Place(props: { row: ClientRow; class?: string }) {
  const kind = () => ipInfoState.infos[firstAddress(props.row)]?.kind;
  return (
    <span class="flex min-w-0 items-center gap-2" title={props.row.place}>
      <Switch
        fallback={<span class="h-3 w-4 shrink-0 rounded-[2px] bg-slate-200 dark:bg-slate-700" />}
      >
        <Match when={flags.get(countryCode(firstAddress(props.row)) ?? "")}>
          {(url) => (
            <img
              src={url()}
              alt=""
              width={16}
              height={12}
              class="h-3 w-4 shrink-0 rounded-[2px] object-cover ring-1 ring-black/10 dark:ring-white/10"
            />
          )}
        </Match>
        <Match when={kind() === "private"}>
          <House class="size-3.5 w-4 shrink-0 text-slate-400" aria-hidden="true" />
        </Match>
      </Switch>
      <span class={cn("truncate", props.class)}>{props.row.place}</span>
    </span>
  );
}

function Network(props: { row: ClientRow; class?: string }) {
  return (
    <Show when={props.row.org} fallback="—">
      <span class="flex items-baseline gap-2" title={props.row.org}>
        <span class={cn("truncate", props.class)}>{props.row.org}</span>
        <Show when={props.row.asn}>
          {(asn) => (
            <span class="shrink-0 text-[11px] text-slate-500 dark:text-slate-400">AS{asn()}</span>
          )}
        </Show>
      </span>
    </Show>
  );
}

const columns = {
  address: [
    {
      ...nameColumn<ClientRow>("Address", (row) => (
        <span class={cn("block truncate font-mono-data text-[12px]", strong)} title={row.name}>
          {row.name}
        </span>
      )),
      width: "minmax(0,0.8fr)",
    },
    {
      id: "place",
      label: "Country",
      width: "minmax(0,0.9fr)",
      render: (row) => <Place row={row} />,
    },
    {
      id: "network",
      label: "Network",
      width: "minmax(0,1.3fr)",
      render: (row) => <Network row={row} />,
    },
    ...countColumns(clientRows),
  ],
  country: [
    nameColumn<ClientRow>("Country", (row) => <Place row={row} class={strong} />),
    membersColumn("Addresses"),
    ...countColumns(clientRows),
  ],
  network: [
    nameColumn<ClientRow>("Network", (row) => <Network row={row} class={strong} />),
    membersColumn("Addresses"),
    ...countColumns(clientRows),
  ],
} satisfies Record<ReturnType<typeof clientGroup>, Column<ClientRow>[]>;

const TITLES = {
  address: "Addresses",
  country: "Countries",
  network: "Networks",
} satisfies Record<ReturnType<typeof clientGroup>, string>;

export default function ClientsView(props: { result: NginxResult }) {
  const meta = () => {
    const { clients, clientCount } = props.result;
    if (clientGroup() === "address") return coverage(clients, clientCount);
    const found = formatNum(clientRows().length);
    return clients.length < clientCount
      ? `${found} in the ${coverage(clients, clientCount)}`
      : found;
  };
  return (
    <Panel
      title={TITLES[clientGroup()]}
      meta={meta()}
      actions={
        <Segmented
          label="Group by"
          size="sm"
          value={clientGroup()}
          onChange={(group) => {
            select(null);
            setClientGroup(group);
          }}
          activeClass={MODE_THEME.nginx.segActive}
          options={[
            { value: "address", label: "Address" },
            { value: "country", label: "Country" },
            { value: "network", label: "Network" },
          ]}
        />
      }
      class={panelClass}
    >
      <DataTable
        mode="nginx"
        label="Clients"
        testId="nginx-clients-table"
        rows={clientRows()}
        columns={columns[clientGroup()]}
        sort={sourceSort(clientRows)}
        rowKey={rowKey}
        selectedKey={selectedKey("client")}
        onSelect={(row) => select(row.selection)}
        rowHeight={44}
        maxRows={16}
        minWidth={1000}
        empty={NO_REQUESTS}
      />
      <LookupStatus result={props.result} />
    </Panel>
  );
}

/** How many addresses the lookup service could place, and its errors. */
function LookupStatus(props: { result: NginxResult }) {
  const counts = createMemo(() => {
    let located = 0;
    let open = 0;
    for (const { value } of props.result.clients) {
      const info = ipInfoState.infos[value];
      if (info?.kind === "public" && info.country) located++;
      if (!info || info.kind === "public") open++;
    }
    return { located, open };
  });
  return (
    <footer class="flex min-h-9 flex-wrap items-center gap-x-3 gap-y-1 border-t border-slate-200 px-4 py-1.5 text-xs text-slate-500 tabular-nums dark:border-slate-800 dark:text-slate-400">
      <Switch
        fallback={
          <span>
            {formatNum(counts().located)} of {formatNum(counts().open)} public addresses located
          </span>
        }
      >
        <Match when={!preferencesState.ipLookup}>
          <span class="flex items-center gap-2">
            Location lookup is off
            <button
              type="button"
              onClick={openPreferences}
              class={cn("font-medium hover:underline", MODE_THEME.nginx.text)}
            >
              Preferences
            </button>
          </span>
        </Match>
        <Match when={ipInfoState.error}>
          {(error) => (
            <span class="flex flex-wrap items-center gap-x-2 text-amber-700 dark:text-amber-400">
              {error()}
              <button
                type="button"
                onClick={retryIpLookup}
                class={cn(
                  "inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-medium hover:bg-slate-100 dark:hover:bg-slate-800",
                  MODE_THEME.nginx.text,
                )}
              >
                <RotateCcw class="size-3" aria-hidden="true" />
                Retry
              </button>
            </span>
          )}
        </Match>
        <Match when={ipInfoState.loading > 0}>
          <span class="flex items-center gap-1.5">
            <Loader class="size-3.5 animate-spin" aria-hidden="true" />
            Looking up {formatNum(ipInfoState.loading)} addresses…
          </span>
        </Match>
      </Switch>
      <span class="ml-auto">country.is (GeoLite2)</span>
    </footer>
  );
}
