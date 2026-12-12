import { createMemo, createSignal, For, Show } from "solid-js";
import { Dynamic, type JSX } from "@solidjs/web";
import Bot from "@lucide/solid/icons/bot";
import Copy from "@lucide/solid/icons/copy";
import Globe from "@lucide/solid/icons/globe";
import Link2 from "@lucide/solid/icons/link-horizontal";
import Monitor from "@lucide/solid/icons/monitor";
import Terminal from "@lucide/solid/icons/terminal";
import X from "@lucide/solid/icons/x";
import { nginxStore } from "../../store/nginxStore";
import type { NginxBreakdown, NginxResult } from "../../nginx/types";
import { agentKindLabel, parseUserAgent, type AgentKind } from "../../nginx/userAgent";
import { formatBytes, formatNum } from "../../utils/format";
import { cn } from "../../utils/cn";
import { ariaBool } from "../../utils/aria";
import { errorTone, panelClass, panelTitleClass, percent } from "./nginxUi";
import { updateNginxFilters } from "./NginxFilterBar";
import { NginxTable, type NginxColumn } from "./NginxTable";

const { setActiveView, showToast } = nginxStore.getState();

export function showNginxClientEndpoints(client: string): void {
  const query = nginxStore.getState().filters.query;
  const pathQuery = query
    .split(/\s+/)
    .filter((part) => !part.toLowerCase().startsWith("ip:") && part !== client)
    .join(" ")
    .trim();
  setActiveView("endpoints");
  updateNginxFilters({ query: `ip:${client}${pathQuery ? ` ${pathQuery}` : ""}` });
}

export async function copyNginxValue(value: string, label = "Copied"): Promise<void> {
  try {
    await navigator.clipboard.writeText(value);
    showToast(label);
  } catch {
    showToast("Clipboard access is unavailable");
  }
}

export function CopyButton(props: { value: string; label: string }) {
  return (
    <button
      type="button"
      title={`Copy ${props.value}`}
      aria-label={`Copy ${props.value}`}
      onClick={() => void copyNginxValue(props.value, props.label)}
      class="shrink-0 rounded p-0.5 text-slate-400 opacity-0 group-hover/row:opacity-100 hover:bg-slate-100 hover:text-slate-700 focus:opacity-100 dark:hover:bg-slate-800 dark:hover:text-slate-200"
    >
      <Copy class="size-3" aria-hidden="true" />
    </button>
  );
}

/** Bar scaled to the largest row with the share of all requests beside it. */
export function ShareCell(props: { count: number; max: number; total: number }) {
  return (
    <span class="flex items-center gap-2">
      <span class="block h-1.5 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
        <span
          class="block h-full rounded-full bg-violet-500"
          style={{
            width: `${props.max > 0 ? Math.max(2, (props.count * 100) / props.max) : 0}%`,
          }}
        />
      </span>
      <span class="w-10 shrink-0 text-right text-[10px] text-slate-500 dark:text-slate-400">
        {percent(props.count, props.total)}
      </span>
    </span>
  );
}

/** Common trailing metric columns for breakdown tables. */
export function metricColumns<T extends NginxBreakdown>(
  rows: T[],
  total: number,
): NginxColumn<T>[] {
  const max = rows.reduce((value, row) => Math.max(value, row.count), 0);
  return [
    {
      id: "share",
      label: "Share",
      width: "minmax(110px,180px)",
      title: "Share of all matching requests",
      render: (row) => <ShareCell count={row.count} max={max} total={total} />,
    },
    {
      id: "count",
      label: "Requests",
      width: "84px",
      align: "right",
      sort: (row) => row.count,
      render: (row) => formatNum(row.count),
    },
    {
      id: "errors",
      label: "Errors",
      width: "96px",
      align: "right",
      title: "4xx + 5xx responses",
      sort: (row) => row.errorCount,
      render: (row) =>
        row.errorCount === 0 ? (
          <span class="text-slate-300 dark:text-slate-600">0</span>
        ) : (
          formatNum(row.errorCount)
        ),
    },
    {
      id: "errorRate",
      label: "Error %",
      width: "64px",
      align: "right",
      sort: (row) => (row.count > 0 ? row.errorCount / row.count : 0),
      render: (row) => (
        <span class={errorTone(row.errorCount, row.count)}>
          {percent(row.errorCount, row.count)}
        </span>
      ),
    },
    {
      id: "bytes",
      label: "Body",
      width: "80px",
      align: "right",
      title: "body_bytes_sent",
      sort: (row) => row.bodyBytes,
      render: (row) => (
        <span class="text-slate-500 dark:text-slate-400">{formatBytes(row.bodyBytes)}</span>
      ),
    },
  ];
}

export type RankItem = {
  key: string;
  label: JSX.Element;
  count: number;
  errors?: number;
  detail?: string;
};

/** Ranked share list; selecting an item narrows the table below it. */
export function RankPanel(props: {
  title: string;
  subtitle?: string;
  items: RankItem[];
  total: number;
  active?: string | null;
  onSelect?: (key: string | null) => void;
  limit?: number;
  footer?: JSX.Element;
}) {
  const [expanded, setExpanded] = createSignal(false);
  const limit = () => props.limit ?? 8;
  const shown = () => (expanded() ? props.items : props.items.slice(0, limit()));
  const max = () => props.items[0]?.count ?? 0;
  return (
    <section class={cn(panelClass, "flex flex-col")}>
      <div class="flex items-center justify-between gap-2 border-b border-slate-100 px-3.5 py-2.5 dark:border-slate-800">
        <h2 class={panelTitleClass}>{props.title}</h2>
        <Show when={props.subtitle}>
          <span class="truncate text-[11px] text-slate-400 dark:text-slate-500">
            {props.subtitle}
          </span>
        </Show>
      </div>
      <Show
        when={props.items.length > 0}
        fallback={<p class="px-3 py-6 text-center text-xs text-slate-500">No data.</p>}
      >
        <ul class="flex flex-col py-1">
          <For each={shown()}>
            {(item) => {
              const selected = () => props.active === item.key;
              const body = () => (
                <>
                  <span
                    aria-hidden="true"
                    class="absolute inset-y-0.5 left-1.5 rounded-md bg-violet-100/80 dark:bg-violet-500/15"
                    style={{
                      width: `calc((100% - 0.75rem) * ${max() > 0 ? Math.max(0.005, item.count / max()) : 0})`,
                    }}
                  />
                  <span class="relative flex min-w-0 flex-1 items-center gap-2 text-slate-700 dark:text-slate-200">
                    {item.label}
                  </span>
                  <span class="relative shrink-0 font-mono-data text-[11px] font-semibold tabular-nums text-slate-800 dark:text-slate-100">
                    {formatNum(item.count)}
                  </span>
                  <span class="relative w-10 shrink-0 text-right text-[10px] tabular-nums text-slate-500 dark:text-slate-400">
                    {percent(item.count, props.total)}
                  </span>
                </>
              );
              const rowClass = () =>
                cn(
                  "relative flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs",
                  selected() && "bg-violet-50 dark:bg-violet-950/40",
                );
              return (
                <li title={item.detail}>
                  <Show when={props.onSelect} fallback={<div class={rowClass()}>{body()}</div>}>
                    {(onSelect) => (
                      <button
                        type="button"
                        aria-pressed={ariaBool(selected())}
                        onClick={() => onSelect()(selected() ? null : item.key)}
                        class={cn(rowClass(), "hover:bg-slate-50 dark:hover:bg-slate-800/60")}
                      >
                        {body()}
                      </button>
                    )}
                  </Show>
                </li>
              );
            }}
          </For>
        </ul>
      </Show>
      <Show when={props.items.length > limit()}>
        <button
          type="button"
          onClick={() => setExpanded(!expanded())}
          class="mt-auto border-t border-slate-100 px-3 py-1.5 text-left text-[11px] font-medium text-violet-700 hover:bg-slate-50 dark:border-slate-800 dark:text-violet-300 dark:hover:bg-slate-800/60"
        >
          {expanded() ? "Show less" : `Show all ${formatNum(props.items.length)}`}
        </button>
      </Show>
      {props.footer}
    </section>
  );
}

/** Chip shown in a table toolbar while a summary panel narrows the rows. */
export function SelectionChip(props: { label: JSX.Element; onClear: () => void }) {
  return (
    <span class="inline-flex items-center gap-1 rounded-full bg-violet-100 py-0.5 pr-1 pl-2 text-[11px] font-medium text-violet-700 dark:bg-violet-950 dark:text-violet-300">
      {props.label}
      <button
        type="button"
        aria-label="Clear selection"
        onClick={() => props.onClear()}
        class="rounded-full p-0.5 hover:bg-violet-200 dark:hover:bg-violet-900"
      >
        <X class="size-3" aria-hidden="true" />
      </button>
    </span>
  );
}

/** Coverage note: summary panels aggregate only the core's top-N rows. */
export function coverageNote(rows: NginxBreakdown[], distinct: number, total: number): string {
  if (distinct <= rows.length) return "";
  const covered = rows.reduce((sum, row) => sum + row.count, 0);
  return `top ${formatNum(rows.length)} · ${percent(covered, total)} of requests`;
}

function aggregate<T extends NginxBreakdown>(
  rows: T[],
  keyOf: (row: T) => string,
): { key: string; count: number; errors: number; values: number }[] {
  const map = new Map<string, { key: string; count: number; errors: number; values: number }>();
  for (const row of rows) {
    const key = keyOf(row);
    const entry = map.get(key) ?? { key, count: 0, errors: 0, values: 0 };
    entry.count += row.count;
    entry.errors += row.errorCount;
    entry.values += 1;
    map.set(key, entry);
  }
  return [...map.values()].sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
}

// ---- Referrers --------------------------------------------------------------

type ReferrerParts = { host: string; rest: string };
type ReferrerRow = NginxBreakdown & ReferrerParts;

function splitReferrer(value: string): ReferrerParts {
  if (value === "-" || value === "") return { host: "Direct / none", rest: "" };
  try {
    const url = new URL(value);
    return { host: url.host || url.protocol, rest: `${url.pathname}${url.search}` };
  } catch {
    return { host: value, rest: "" };
  }
}

export function NginxReferrersView(props: { result: NginxResult }) {
  const total = () => props.result.summary.count;
  const [host, setHost] = createSignal<string | null>(null);
  const rows = createMemo((): ReferrerRow[] =>
    props.result.referrers.map((row) => ({ ...row, ...splitReferrer(row.value) })),
  );
  const hosts = createMemo(() => aggregate(rows(), (row) => row.host));
  const filtered = createMemo(() => {
    const selected = host();
    return selected ? rows().filter((row) => row.host === selected) : rows();
  });
  const columns = createMemo((): NginxColumn<ReferrerRow>[] => [
    {
      id: "value",
      label: "Referrer",
      width: "minmax(260px,1fr)",
      sort: (row) => row.value,
      render: (row) => (
        <span class="group/row flex min-w-0 items-center gap-1.5" title={row.value}>
          {row.value === "-" ? (
            <Link2 class="size-3.5 shrink-0 text-slate-400" aria-hidden="true" />
          ) : (
            <Globe class="size-3.5 shrink-0 text-slate-400" aria-hidden="true" />
          )}
          <span class="shrink-0 font-medium text-slate-800 dark:text-slate-100">{row.host}</span>
          <span class="truncate font-mono-data text-[11px] text-slate-500 dark:text-slate-400">
            {row.rest}
          </span>
          {row.value !== "-" && <CopyButton value={row.value} label="Referrer copied" />}
        </span>
      ),
    },
    ...metricColumns(filtered(), total()),
  ]);
  return (
    <div class="grid items-start gap-3 lg:grid-cols-[minmax(0,1fr)_minmax(0,2.4fr)]">
      <RankPanel
        title="Referring sites"
        subtitle={coverageNote(props.result.referrers, props.result.referrerCount, total())}
        total={total()}
        active={host()}
        onSelect={setHost}
        items={hosts().map((entry) => ({
          key: entry.key,
          count: entry.count,
          detail: `${formatNum(entry.values)} referrer URLs · ${percent(entry.errors, entry.count)} errors`,
          label: <span class="truncate">{entry.key}</span>,
        }))}
      />
      <NginxTable
        title="Referrers"
        testId="nginx-referrers-table"
        total={props.result.referrerCount}
        rows={filtered()}
        columns={columns()}
        minWidth={760}
        defaultSort={{ id: "count", dir: "desc" }}
        searchText={(row) => row.value}
        searchPlaceholder="Filter referrers…"
        toolbar={
          <Show when={host()}>
            {(selected) => <SelectionChip label={selected()} onClear={() => setHost(null)} />}
          </Show>
        }
      />
    </div>
  );
}

// ---- User agents ------------------------------------------------------------

type AgentRow = NginxBreakdown & ReturnType<typeof parseUserAgent>;

const kindIcon = {
  browser: Monitor,
  bot: Bot,
  tool: Terminal,
  unknown: Globe,
} satisfies Record<AgentKind, typeof Monitor>;

const kindClass = {
  browser: "bg-sky-50 text-sky-700 dark:bg-sky-950/50 dark:text-sky-300",
  bot: "bg-amber-50 text-amber-700 dark:bg-amber-950/50 dark:text-amber-300",
  tool: "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300",
  unknown: "bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300",
} satisfies Record<AgentKind, string>;

function KindBadge(props: { kind: AgentKind }) {
  return (
    <span
      class={cn(
        "inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-semibold",
        kindClass[props.kind],
      )}
    >
      <Dynamic component={kindIcon[props.kind]} class="size-3" aria-hidden="true" />
      {agentKindLabel[props.kind]}
    </span>
  );
}

function isAgentKind(value: string): value is AgentKind {
  return value in kindClass;
}

type Selection = { panel: "kind" | "name" | "os"; key: string } | null;

function selectionLabel(selection: NonNullable<Selection>): string {
  const key = selection.key;
  return selection.panel === "kind" && isAgentKind(key) ? agentKindLabel[key] : key;
}

export function NginxUserAgentsView(props: { result: NginxResult }) {
  const total = () => props.result.summary.count;
  const [selection, setSelection] = createSignal<Selection>(null);
  const rows = createMemo((): AgentRow[] =>
    props.result.userAgents.map((row) => ({ ...row, ...parseUserAgent(row.value) })),
  );
  const kinds = createMemo(() => aggregate(rows(), (row) => row.kind));
  const names = createMemo(() => aggregate(rows(), (row) => row.name.replace(/ \d+$/, "")));
  const systems = createMemo(() =>
    aggregate(
      rows().filter((row) => row.os),
      (row) => row.os ?? "",
    ),
  );
  const filtered = createMemo(() => {
    const selected = selection();
    if (!selected) return rows();
    return rows().filter((row) =>
      selected.panel === "kind"
        ? row.kind === selected.key
        : selected.panel === "os"
          ? row.os === selected.key
          : row.name.replace(/ \d+$/, "") === selected.key,
    );
  });
  const columns = createMemo((): NginxColumn<AgentRow>[] => [
    {
      id: "name",
      label: "Client",
      width: "minmax(300px,1fr)",
      sort: (row) => row.name,
      render: (row) => (
        <span class="group/row flex min-w-0 items-center gap-2" title={row.value}>
          <KindBadge kind={row.kind} />
          <span class="shrink-0 font-medium text-slate-800 dark:text-slate-100">
            {row.name}
            {row.os && (
              <span class="font-normal text-slate-500 dark:text-slate-400">
                {" "}
                · {row.os}
                {row.mobile ? " mobile" : ""}
              </span>
            )}
          </span>
          <span class="truncate font-mono-data text-[10px] text-slate-400 dark:text-slate-500">
            {row.value === "-" ? "" : row.value}
          </span>
          {row.value !== "-" && <CopyButton value={row.value} label="User agent copied" />}
        </span>
      ),
    },
    ...metricColumns(filtered(), total()),
  ]);
  const subtitle = () =>
    coverageNote(props.result.userAgents, props.result.userAgentCount, total());
  const select = (panel: "kind" | "name" | "os") => (key: string | null) =>
    setSelection(key ? { panel, key } : null);
  const activeFor = (panel: "kind" | "name" | "os") => {
    const selected = selection();
    return selected?.panel === panel ? selected.key : null;
  };
  const items = (entries: ReturnType<typeof aggregate>) =>
    entries.map((entry) => ({
      key: entry.key,
      count: entry.count,
      detail: `${formatNum(entry.values)} user agents · ${percent(entry.errors, entry.count)} errors`,
      label: <span class="truncate">{entry.key}</span>,
    }));
  return (
    <div class="flex flex-col gap-3">
      <div class="grid gap-3 md:grid-cols-3">
        <RankPanel
          title="Client type"
          subtitle={subtitle()}
          total={total()}
          active={activeFor("kind")}
          onSelect={select("kind")}
          items={kinds().map((entry) => ({
            key: entry.key,
            count: entry.count,
            detail: `${percent(entry.errors, entry.count)} errors`,
            label: isAgentKind(entry.key) ? <KindBadge kind={entry.key} /> : entry.key,
          }))}
        />
        <RankPanel
          title="Browsers & clients"
          total={total()}
          active={activeFor("name")}
          onSelect={select("name")}
          items={items(names())}
        />
        <RankPanel
          title="Operating systems"
          total={total()}
          active={activeFor("os")}
          onSelect={select("os")}
          items={items(systems())}
        />
      </div>
      <NginxTable
        title="User agents"
        testId="nginx-agents-table"
        total={props.result.userAgentCount}
        rows={filtered()}
        columns={columns()}
        minWidth={820}
        defaultSort={{ id: "count", dir: "desc" }}
        searchText={(row) => `${row.name} ${row.os ?? ""} ${row.value}`}
        searchPlaceholder="Filter user agents…"
        toolbar={
          <Show when={selection()}>
            {(selected) => (
              <SelectionChip
                label={selectionLabel(selected())}
                onClear={() => setSelection(null)}
              />
            )}
          </Show>
        }
      />
    </div>
  );
}
