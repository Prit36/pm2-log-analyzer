import { createMemo, Match, Show, Switch } from "solid-js";
import House from "@lucide/solid/icons/house";
import Loader from "@lucide/solid/icons/loader-circle";
import RotateCcw from "@lucide/solid/icons/rotate-ccw";
import { ipInfoState, retryIpLookup } from "../../nginx/ipLookup";
import type { NginxResult } from "../../nginx/types";
import { preferencesState } from "../../store/preferencesStore";
import { cn } from "../../utils/cn";
import { formatNum, plural } from "../../utils/format";
import { openPreferences } from "../shell/Preferences";
import { MODE_THEME } from "../ui/theme";
import { SourceName } from "./NginxTags";
import { groupMeta, SOURCE_GRID, SOURCE_SIDE, SourceTable } from "./NginxViews";
import { clientRows, countryCode, coverage, sourceColumns, type ClientRow } from "./tables";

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

function Flag(props: { row: ClientRow }) {
  const kind = () => ipInfoState.infos[firstAddress(props.row)]?.kind;
  return (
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
  );
}

const addresses = (row: ClientRow) => plural(row.members, "address", "addresses");
const joined = (...parts: string[]) => parts.filter(Boolean).join(" · ");
const asNumber = (row: ClientRow) => (row.asn ? `AS${row.asn}` : "");

const columns = {
  address: sourceColumns("Address", clientRows.address, (row) => (
    <SourceName
      icon={<Flag row={row} />}
      name={row.name}
      detail={joined(row.place, row.org, asNumber(row))}
      mono
    />
  )),
  country: sourceColumns(
    "Country",
    clientRows.country,
    (row) => <SourceName icon={<Flag row={row} />} name={row.place} detail={addresses(row)} />,
    true,
  ),
  network: sourceColumns(
    "Network",
    clientRows.network,
    (row) => <SourceName name={row.org} detail={joined(asNumber(row), addresses(row))} />,
    true,
  ),
};

export default function ClientsView(props: { result: NginxResult }) {
  const meta = (rows: readonly ClientRow[]) =>
    groupMeta(rows, props.result.clients, props.result.clientCount);
  /** Without the lookup there is nothing to group by. */
  const located = () => preferencesState.ipLookup || clientRows.network().length > 0;
  return (
    <div class={SOURCE_GRID}>
      <SourceTable
        kind="client"
        title="Addresses"
        meta={coverage(props.result.clients, props.result.clientCount)}
        rows={clientRows.address}
        columns={columns.address}
        maxRows={16}
        testId="nginx-clients-table"
      >
        <LookupStatus result={props.result} />
      </SourceTable>
      <Show when={clientRows.address().length > 0 && located()}>
        <div class={SOURCE_SIDE}>
          <SourceTable
            kind="client"
            title="Countries"
            meta={meta(clientRows.country())}
            rows={clientRows.country}
            columns={columns.country}
            maxRows={7}
            testId="nginx-countries-table"
          />
          <SourceTable
            kind="client"
            title="Networks"
            meta={meta(clientRows.network())}
            rows={clientRows.network}
            columns={columns.network}
            maxRows={7}
            testId="nginx-networks-table"
            empty={ipInfoState.loading > 0 ? "Looking up…" : "No networks found."}
          />
        </div>
      </Show>
    </div>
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
