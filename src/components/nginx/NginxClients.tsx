import { createEffect, createMemo, Match, Show, Switch } from "solid-js";
import { House, Loader, RotateCcw } from "../ui/icons";
import { ipInfoState, resolveIps, retryIpLookup } from "../../nginx/ipLookup";
import type { NginxResult } from "../../nginx/types";
import { nginxState } from "../../store/nginxStore";
import { preferencesState, preferencesStore } from "../../preferences/preferences";
import { cn } from "../../utils/cn";
import { formatNum, plural } from "../../preferences/numbers";
import { KIND_THEME } from "../ui/theme";
import { SourceName } from "./NginxTags";
import { groupMeta, SOURCE_GRID, SOURCE_SIDE, SourceTable } from "./NginxViews";
import flagSheet from "./flags.webp";
import { clientRows, countryCode, coverage, sourceColumns, type ClientRow } from "./tables";

// Windows does not render emoji flags, so this lazy view brings pictures of them: a sheet with
// 16 in a row, each 48 by 36 and in the order of these codes. They are drawn from the SVGs of
// flag-icons 7.8.0, whose licence is in `public/licenses.txt`.
const FLAG_CODES =
  "ADAEAFAGAIALAMAOAQARASATAUAWAXAZBABBBDBEBFBGBHBIBJBLBMBNBOBQBRBSBTBVBWBYBZCACCCDCFCGCHCICKCLCMCNCOCPCRCUCVCWCXCYCZDEDGDJDKDMDODZECEEEGEHERESETEUFIFJFKFMFOFRGAGBGDGEGFGGGHGIGLGMGNGPGQGRGSGTGUGWGYHKHMHNHRHTHUICIDIEILIMINIOIQIRISITJEJMJOJPKEKGKHKIKMKNKPKRKWKYKZLALBLCLILKLRLSLTLULVLYMAMCMDMEMFMGMHMKMLMMMNMOMPMQMRMSMTMUMVMWMXMYMZNANCNENFNGNINLNONPNRNUNZOMPAPCPEPFPGPHPKPLPMPNPRPSPTPWPYQARERORSRURWSASBSCSDSESGSHSISJSKSLSMSNSOSRSSSTSVSXSYSZTCTDTFTGTHTJTKTLTMTNTOTRTTTVTWTZUAUGUMUNUSUYUZVAVCVEVGVIVNVUWFWSXKXXYEYTZAZMZW";
const flags = new Map(FLAG_CODES.match(/../g)?.map((code, index) => [code, index]));
const LAST_ROW = Math.floor((flags.size - 1) / 16);
/** Percentages of a background count from the first flag of a row or column to the last. */
const flagPosition = (index: number) =>
  `${((index % 16) / 15) * 100}% ${(Math.floor(index / 16) / LAST_ROW) * 100}%`;

const firstAddress = (row: ClientRow) => row.selection.focus?.values[0] ?? "";

function Flag(props: { row: ClientRow }) {
  const kind = () => ipInfoState.infos[firstAddress(props.row)]?.kind;
  const country = () => countryCode(firstAddress(props.row)) ?? "";
  return (
    <Switch
      fallback={<span class="h-3 w-4 shrink-0 rounded-[2px] bg-slate-200 dark:bg-slate-700" />}
    >
      <Match when={flags.has(country())}>
        <span
          class="h-3 w-4 shrink-0 rounded-[2px] bg-size-[1600%_auto] ring-1 ring-black/10 dark:ring-white/10"
          style={{
            "background-image": `url(${flagSheet})`,
            "background-position": flagPosition(flags.get(country()) ?? 0),
          }}
        />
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
  createEffect(
    // The made-up log of the warm-up has no addresses to ask about.
    () => (nginxState.hasData ? props.result.clients.map(({ value }) => value) : undefined),
    (values) => void (values && resolveIps(values)),
  );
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
              onClick={() => preferencesStore.getState().setOpen(true)}
              class={cn("font-medium hover:underline", KIND_THEME.nginx.text)}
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
                  KIND_THEME.nginx.text,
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
