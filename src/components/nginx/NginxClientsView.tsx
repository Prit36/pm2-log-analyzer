import { createMemo, createSignal, Match, Show, Switch } from "solid-js";
import AlertTriangle from "@lucide/solid/icons/triangle-exclamation-point";
import ArrowRight from "@lucide/solid/icons/arrow-right";
import House from "@lucide/solid/icons/house";
import Loader2 from "@lucide/solid/icons/loader-circle";
import RotateCcw from "@lucide/solid/icons/rotate-ccw";
import type { NginxBreakdown, NginxResult } from "../../nginx/types";
import { countryName, retryIpLookup, ipInfoState, type IpInfo } from "../../nginx/ipLookup";
import { formatNum } from "../../utils/format";
import { percent } from "./nginxUi";
import {
  CopyButton,
  RankPanel,
  SelectionChip,
  coverageNote,
  metricColumns,
  showNginxClientEndpoints,
} from "./NginxBreakdowns";
import { NginxTable, type NginxColumn } from "./NginxTable";

// Windows does not render emoji flags, so bundle the flag-icons SVGs with this lazy view.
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

const PRIVATE = "private";
const UNKNOWN = "unknown";
const PENDING = "pending";

function Flag(props: { code: string }) {
  const url = flags.get(props.code);
  return url ? (
    <img
      src={url}
      alt=""
      width={16}
      height={12}
      class="h-3 w-4 shrink-0 rounded-[2px] object-cover ring-1 ring-black/10 dark:ring-white/10"
    />
  ) : (
    <span class="inline-block h-3 w-4 shrink-0 rounded-[2px] bg-slate-200 dark:bg-slate-700" />
  );
}

function locationKey(info: IpInfo | undefined, loading: boolean): string {
  if (!info) return loading ? PENDING : UNKNOWN;
  if (info.kind === "private") return PRIVATE;
  if (info.kind === "invalid" || !info.country) return UNKNOWN;
  return info.country;
}

function LocationLabel(props: { code: string }) {
  return (
    <Switch
      fallback={
        <span
          class="flex min-w-0 items-center gap-1.5"
          title={`${countryName(props.code)} (${props.code})`}
        >
          <Flag code={props.code} />
          <span class="truncate">{countryName(props.code)}</span>
        </span>
      }
    >
      <Match when={props.code === PRIVATE}>
        <span class="flex min-w-0 items-center gap-1.5 text-slate-500 dark:text-slate-400">
          <House class="size-3 shrink-0" aria-hidden="true" />
          <span class="truncate">Private network</span>
        </span>
      </Match>
      <Match when={props.code === PENDING}>
        <span class="flex items-center gap-1.5 text-slate-400">
          <Loader2 class="size-3 shrink-0 animate-spin" aria-hidden="true" />
          Looking up…
        </span>
      </Match>
      <Match when={props.code === UNKNOWN}>
        <span class="text-slate-400">Unknown</span>
      </Match>
    </Switch>
  );
}

type ClientRow = NginxBreakdown & {
  location: string;
  org: string | null;
  asn: number | null;
};

function LookupStatus(props: { rows: ClientRow[] }) {
  const counts = createMemo(() => {
    let located = 0;
    let privateCount = 0;
    for (const row of props.rows) {
      if (row.location.length === 2) located++;
      else if (row.location === PRIVATE) privateCount++;
    }
    return { located, privateCount, publicCount: props.rows.length - privateCount };
  });
  return (
    <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-500 dark:text-slate-400">
      <Switch
        fallback={
          <span>
            {formatNum(counts().located)} of {formatNum(counts().publicCount)} public IPs located
            {counts().privateCount > 0 ? ` · ${formatNum(counts().privateCount)} private` : ""}
          </span>
        }
      >
        <Match when={ipInfoState.error}>
          {(error) => (
            <span class="flex items-center gap-1.5 text-amber-700 dark:text-amber-400">
              <AlertTriangle class="size-3.5" aria-hidden="true" />
              {error()}
              <button
                type="button"
                onClick={retryIpLookup}
                class="inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-medium text-violet-700 hover:bg-violet-50 dark:text-violet-300 dark:hover:bg-violet-950/50"
              >
                <RotateCcw class="size-3" aria-hidden="true" />
                Retry
              </button>
            </span>
          )}
        </Match>
        <Match when={ipInfoState.loading > 0}>
          <span class="flex items-center gap-1.5">
            <Loader2 class="size-3.5 animate-spin" aria-hidden="true" />
            Looking up {formatNum(ipInfoState.loading)} public IPs…
          </span>
        </Match>
      </Switch>
      <span class="text-slate-400 dark:text-slate-500">
        Locations via country.is (GeoLite2) · approximate network location
      </span>
    </div>
  );
}

type Selection = { panel: "country" | "network"; key: string } | null;

export default function NginxClientsView(props: { result: NginxResult }) {
  const total = () => props.result.summary.count;
  const [selection, setSelection] = createSignal<Selection>(null);
  const rows = createMemo((): ClientRow[] => {
    const infos = ipInfoState.infos;
    const loading = ipInfoState.loading > 0;
    return props.result.clients.map((row) => {
      const info = infos[row.value];
      const network = info?.kind === "public" ? info : null;
      return {
        ...row,
        location: locationKey(info, loading),
        org: network?.org ?? null,
        asn: network?.asn ?? null,
      };
    });
  });
  const countries = createMemo(() => {
    const map = new Map<string, { count: number; errors: number; clients: number }>();
    for (const row of rows()) {
      const entry = map.get(row.location) ?? { count: 0, errors: 0, clients: 0 };
      entry.count += row.count;
      entry.errors += row.errorCount;
      entry.clients += 1;
      map.set(row.location, entry);
    }
    return [...map.entries()].sort((a, b) => b[1].count - a[1].count);
  });
  const networks = createMemo(() => {
    const map = new Map<string, { count: number; clients: number; asn: number | null }>();
    for (const row of rows()) {
      if (!row.org) continue;
      const entry = map.get(row.org) ?? { count: 0, clients: 0, asn: row.asn };
      entry.count += row.count;
      entry.clients += 1;
      map.set(row.org, entry);
    }
    return [...map.entries()].sort((a, b) => b[1].count - a[1].count);
  });
  const filtered = createMemo(() => {
    const selected = selection();
    if (!selected) return rows();
    return rows().filter((row) =>
      selected.panel === "country" ? row.location === selected.key : row.org === selected.key,
    );
  });
  const columns = createMemo((): NginxColumn<ClientRow>[] => [
    {
      id: "ip",
      label: "Client IP",
      width: "minmax(150px,1.1fr)",
      sort: (row) => row.value,
      render: (row) => (
        <span class="group/row flex min-w-0 items-center gap-1">
          <button
            type="button"
            onClick={() => showNginxClientEndpoints(row.value)}
            title={`Show endpoints requested by ${row.value}`}
            class="truncate font-mono-data text-[11px] text-violet-700 hover:underline dark:text-violet-300"
          >
            {row.value === "-" ? "— (not logged)" : row.value}
          </button>
          <CopyButton value={row.value} label="IP copied" />
        </span>
      ),
    },
    {
      id: "country",
      label: "Country",
      width: "minmax(130px,0.9fr)",
      sort: (row) => (row.location.length === 2 ? countryName(row.location) : `~${row.location}`),
      render: (row) => <LocationLabel code={row.location} />,
    },
    {
      id: "network",
      label: "Network",
      width: "minmax(140px,1fr)",
      title: "Autonomous system (ISP, hosting, or cloud provider)",
      sort: (row) => row.org ?? "~",
      render: (row) =>
        row.org ? (
          <span class="block truncate text-slate-600 dark:text-slate-300" title={row.org}>
            {row.org}
            {row.asn != null && <span class="ml-1 text-[10px] text-slate-400">AS{row.asn}</span>}
          </span>
        ) : (
          <span class="text-slate-300 dark:text-slate-600">—</span>
        ),
    },
    ...metricColumns(filtered(), total()),
    {
      id: "open",
      label: "",
      width: "28px",
      render: (row) => (
        <button
          type="button"
          aria-label={`Show endpoints requested by ${row.value}`}
          title="Show this client's endpoints"
          onClick={() => showNginxClientEndpoints(row.value)}
          class="rounded p-1 text-slate-400 hover:bg-violet-50 hover:text-violet-700 dark:hover:bg-violet-950/50 dark:hover:text-violet-300"
        >
          <ArrowRight class="size-3.5" aria-hidden="true" />
        </button>
      ),
    },
  ]);
  return (
    <div class="flex flex-col gap-3">
      <LookupStatus rows={rows()} />
      <div class="grid items-start gap-3 md:grid-cols-2">
        <RankPanel
          title="Countries"
          subtitle={coverageNote(props.result.clients, props.result.clientCount, total())}
          total={total()}
          active={selection()?.panel === "country" ? (selection()?.key ?? null) : null}
          onSelect={(key) => setSelection(key ? { panel: "country", key } : null)}
          items={countries().map(([code, entry]) => ({
            key: code,
            count: entry.count,
            detail: `${formatNum(entry.clients)} clients · ${percent(entry.errors, entry.count)} errors`,
            label: (
              <>
                <LocationLabel code={code} />
                <span class="shrink-0 text-[10px] text-slate-400">
                  {formatNum(entry.clients)} IPs
                </span>
              </>
            ),
          }))}
        />
        <RankPanel
          title="Networks"
          subtitle="ISP / hosting provider"
          total={total()}
          active={selection()?.panel === "network" ? (selection()?.key ?? null) : null}
          onSelect={(key) => setSelection(key ? { panel: "network", key } : null)}
          items={networks().map(([org, entry]) => ({
            key: org,
            count: entry.count,
            detail: `${entry.asn != null ? `AS${entry.asn} · ` : ""}${formatNum(entry.clients)} clients`,
            label: (
              <>
                <span class="truncate">{org}</span>
                <span class="shrink-0 text-[10px] text-slate-400">
                  {formatNum(entry.clients)} IPs
                </span>
              </>
            ),
          }))}
        />
      </div>
      <NginxTable
        title="Clients"
        testId="nginx-clients-table"
        total={props.result.clientCount}
        rows={filtered()}
        columns={columns()}
        minWidth={980}
        defaultSort={{ id: "count", dir: "desc" }}
        searchText={(row) =>
          `${row.value} ${row.location.length === 2 ? countryName(row.location) : ""} ${row.org ?? ""} ${row.asn ?? ""}`
        }
        searchPlaceholder="Filter IP, country, network…"
        toolbar={
          <Show when={selection()}>
            {(selected) => (
              <SelectionChip
                label={
                  selected().panel === "country" ? (
                    <LocationLabel code={selected().key} />
                  ) : (
                    selected().key
                  )
                }
                onClear={() => setSelection(null)}
              />
            )}
          </Show>
        }
      />
    </div>
  );
}
