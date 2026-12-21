import { createMemo, createSignal, For, isPending, Loading, Show } from "solid-js";
import ChevronRight from "@lucide/solid/icons/chevron-right";
import Filter from "@lucide/solid/icons/funnel";
import { fetchNginxDetail, filterNginx } from "../../hooks/useNginxParserWorker";
import {
  clientErrors,
  endpointKey,
  formatLatency,
  sameFocus,
  statusSelection,
  statusText,
  valueLabel,
  valueSelection,
} from "../../nginx/describe";
import { ipInfoState } from "../../nginx/ipLookup";
import type {
  NginxBreakdown,
  NginxFocus,
  NginxFocusField,
  NginxRequest,
  NginxResult,
} from "../../nginx/types";
import { nginxState, nginxStore, type NginxSelection } from "../../store/nginxStore";
import { cn } from "../../utils/cn";
import { formatClock, formatDay, formatMoment } from "../../utils/dateTime";
import { formatBytes, formatNum } from "../../utils/format";
import { copyText } from "../ApiTable";
import { LatencyHistogram } from "../charts/Histogram";
import { ChartEmpty, chartColors, ChartTabs, share } from "../charts/kit";
import {
  BreakdownList,
  CopyButton,
  Inspector,
  InspectorCard,
  inspectorCardClass,
  InspectorStats,
  PercentileStrip,
  type InspectorPosition,
  type InspectorStat,
} from "../ui/Inspector";
import { Presence } from "../ui/Presence";
import { MethodBadge } from "../ui/Tag";
import { MODE_THEME } from "../ui/theme";
import { metricName, NginxTimeline, StatusList, type TimelineMetric } from "./NginxCharts";
import { EndpointLabel, StatusTag } from "./NginxTags";
import { chosenTime, grouped, isTimed, networkOf, placeName, siblings } from "./tables";

const { select, drill, drawerBack } = nginxStore.getState();

const bar = MODE_THEME.nginx.bar;
/** Rows listed per card. */
const LISTED = 8;

const NOUNS = {
  endpoint: "Endpoint",
  status: "Status",
  client: "Client",
  referrer: "Page",
  site: "Site",
  agent: "User agent",
} satisfies Record<NginxSelection["kind"], string>;

/** The drawer for the row selected in any of the Nginx views. */
export function NginxInspector() {
  return (
    <Presence when={nginxState.drawer.length > 0 && nginxState.drawer}>
      {(stack) => <Drawer selection={stack().at(-1)!} depth={stack().length} />}
    </Presence>
  );
}

function Drawer(props: { selection: NginxSelection; depth: number }) {
  const nested = () => props.depth > 1;
  const position = createMemo((): InspectorPosition | undefined => {
    if (nested()) return undefined;
    const rows = siblings(props.selection);
    const index = rows.findIndex((row) => row.key === props.selection.key);
    if (index < 0) return undefined;
    const open = (row: NginxSelection | undefined) => row && (() => select(row));
    return {
      index,
      total: rows.length,
      prev: open(rows[index - 1]),
      next: open(rows[index + 1]),
    };
  });
  return (
    <Inspector
      noun={(props.selection.status ?? 0) >= 400 ? "Error" : NOUNS[props.selection.kind]}
      position={position()}
      page={String(props.depth)}
      onBack={nested() ? drawerBack : undefined}
      onClose={() => select(null)}
      title={<Title selection={props.selection} />}
    >
      <Body selection={props.selection} />
    </Inspector>
  );
}

function splitKey(key: string): { method: string; path: string } {
  const space = key.indexOf(" ");
  return { method: key.slice(0, space), path: key.slice(space + 1) };
}

function Title(props: { selection: NginxSelection }) {
  const focus = () => props.selection.focus;
  const status = () => props.selection.status;
  const endpoint = () => {
    const f = focus();
    return f?.field === "endpoint" ? splitKey(f.label) : undefined;
  };
  return (
    <div class="flex items-start gap-2">
      <div class="flex min-w-0 flex-1 flex-col gap-1">
        <Show when={status()}>
          {(code) => (
            <h2 class="flex items-center gap-2 text-[15px] leading-6 font-semibold text-slate-900 dark:text-slate-100">
              <StatusTag status={code()} />
              {statusText(code())}
            </h2>
          )}
        </Show>
        <Show when={focus()}>
          {(f) => (
            <Show
              when={endpoint()}
              fallback={
                <span
                  class={cn(
                    "break-words",
                    status()
                      ? "text-[13px] text-slate-600 dark:text-slate-300"
                      : "text-[15px] leading-6 font-semibold text-slate-900 dark:text-slate-100",
                  )}
                >
                  {f().label}
                </span>
              }
            >
              {(e) => (
                <span class="flex items-start gap-2">
                  <span class="mt-0.5">
                    <MethodBadge method={e().method} />
                  </span>
                  <span
                    class={cn(
                      "min-w-0 font-mono-data text-[13px] leading-5.5 break-all",
                      status()
                        ? "text-slate-600 dark:text-slate-300"
                        : "font-medium text-slate-900 dark:text-slate-100",
                    )}
                  >
                    {e().path}
                  </span>
                </span>
              )}
            </Show>
          )}
        </Show>
        <Show when={whereabouts(focus())}>
          {(text) => <span class="text-[13px] text-slate-600 dark:text-slate-300">{text()}</span>}
        </Show>
      </div>
      <Show when={copyable(focus())}>
        {(value) => (
          <CopyButton
            label="Copy"
            onCopy={() => void copyText(value(), `${NOUNS[focus()?.field ?? "client"]} copied`)}
          />
        )}
      </Show>
      <FilterButton selection={props.selection} />
    </div>
  );
}

/** An address's country and network, if the Clients view has looked it up. */
function whereabouts(focus: NginxFocus | undefined): string {
  const address = focus?.field === "client" && focus.values.length === 1 && focus.values[0];
  if (!address) return "";
  const info = ipInfoState.infos[address];
  if (!info) return "";
  const { org } = networkOf(address);
  return org ? `${placeName(info)} · ${org}` : placeName(info);
}

function copyable(focus: NginxFocus | undefined): string {
  if (!focus || focus.values.length !== 1 || focus.values[0] === "-") return "";
  return focus.field === "endpoint" ? splitKey(focus.label).path : focus.values[0]!;
}

/** Narrows the whole dashboard to what is open, or widens it again. */
function FilterButton(props: { selection: NginxSelection }) {
  const filters = () => nginxState.filters;
  const active = () => {
    const { focus, status } = props.selection;
    return (
      (!focus || filters().focus.some((other) => sameFocus(other, focus))) &&
      (status === undefined || filters().statusCode === status)
    );
  };
  const toggle = () => {
    const { focus, status } = props.selection;
    // Two values of one field never occur together, so a new one takes the old one's place.
    const others = filters().focus.filter((other) => other.field !== focus?.field);
    const on = !active();
    filterNginx({
      ...(focus && { focus: on ? [...others, focus] : others }),
      ...(status !== undefined && { statusCode: on ? status : 0, statusFamily: "all" }),
    });
  };
  return (
    <button
      type="button"
      onClick={toggle}
      class="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-slate-200 px-2 text-xs font-medium text-slate-700 transition active:scale-[0.97] hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
    >
      <Filter class="size-3.5" aria-hidden="true" />
      {active() ? "Clear filter" : "Filter"}
    </button>
  );
}

function statsFor({ summary, endpointCount }: NginxResult, selection: NginxSelection) {
  const { focus, status } = selection;
  const all = nginxState.result;
  const group =
    focus?.field === "endpoint" && status !== undefined
      ? all?.errors.find((row) => row.status === status && endpointKey(row) === focus.label)
      : undefined;
  const out: InspectorStat[] = [
    {
      label: "Requests",
      value: formatNum(summary.count),
      sub: group
        ? `${share(summary.count, group.endpointCount)} of endpoint`
        : `${share(summary.count, all?.summary.count ?? 0)} of all`,
    },
  ];
  if (status === undefined)
    out.push(
      {
        label: "4xx",
        value: formatNum(clientErrors(summary)),
        sub: share(clientErrors(summary), summary.count),
      },
      {
        label: "5xx",
        value: formatNum(summary.serverErrorCount),
        sub: share(summary.serverErrorCount, summary.count),
        tone: summary.serverErrorCount > 0 ? "text-rose-600 dark:text-rose-400" : undefined,
      },
    );
  else {
    if (focus?.field !== "client")
      out.push({ label: "Clients", value: formatNum(summary.uniqueClients) });
    if (focus?.field !== "endpoint")
      out.push({ label: "Endpoints", value: formatNum(endpointCount) });
  }
  const time = chosenTime(summary);
  if (time.count > 0)
    out.push({
      label: "p95",
      value: formatLatency(time.p95Ms),
      sub: `p50 ${formatLatency(time.p50Ms)}`,
    });
  if (group)
    out.push(
      (all?.dates.length ?? 0) > 1
        ? { label: "Last seen", value: formatDay(group.last), sub: formatClock(group.last) }
        : {
            label: "Last seen",
            value: formatClock(group.last),
            sub: `first ${formatClock(group.first)}`,
          },
    );
  if (out.length < 4)
    out.push({
      label: "Data sent",
      value: formatBytes(summary.bodyBytes),
      sub: `${formatBytes(Math.round(summary.bodyBytes / Math.max(1, summary.count)))} each`,
    });
  return out;
}

function Note(props: { text: string }) {
  return (
    <div class={inspectorCardClass}>
      <ChartEmpty height={240}>{props.text}</ChartEmpty>
    </div>
  );
}

type RequestOrder = "time" | "duration";

function Body(props: { selection: NginxSelection }) {
  const [order, setOrder] = createSignal<RequestOrder>("time");
  // Asked of the parser for each row; new filters bring a new result, which asks again.
  const detail = createMemo(() => {
    void nginxState.result;
    return fetchNginxDetail(props.selection, order()).catch(() => null);
  });
  const field = () => props.selection.focus?.field;
  const status = () => props.selection.status;
  const metrics = (d: NginxResult): TimelineMetric[] => {
    const code = status() ?? 0;
    const count = code >= 500 ? "server" : code >= 400 ? "client" : "requests";
    return chosenTime(d.summary).count > 0 ? [count, "latency", "bandwidth"] : [count, "bandwidth"];
  };
  const requests = (d: NginxResult) => (
    <RequestsCard
      requests={d.requests}
      count={d.summary.count}
      order={order()}
      onOrder={setOrder}
      withMethod={field() !== "endpoint"}
    />
  );
  /** From a status, rows open that status for the row rather than everything about it. */
  const open = (selection: NginxSelection) => {
    const code = status();
    drill(code === undefined ? selection : statusSelection(code, selection.focus));
  };
  return (
    <Loading
      fallback={
        <div class="animate-late">
          <Note text="Loading…" />
        </div>
      }
    >
      <Show
        when={detail()?.summary.count ? detail() : null}
        fallback={<Note text="No requests match these filters." />}
      >
        {(d) => (
          <div
            class={cn(
              "flex animate-fade flex-col gap-3 transition-opacity",
              isPending(() => detail()) && "opacity-60",
            )}
          >
            <InspectorStats items={statsFor(d(), props.selection)} />
            <NginxTimeline buckets={d()} metrics={metrics(d())} height={160} />
            <Show when={status() !== undefined && field() === "endpoint"}>{requests(d())}</Show>
            <Show when={status() === undefined}>
              <InspectorCard title="Status codes" meta={formatNum(d().statusCounts.length)}>
                <StatusList
                  counts={d().statusCounts}
                  onSelect={(code) => drill(statusSelection(code, props.selection.focus))}
                />
              </InspectorCard>
            </Show>
            <Show when={chosenTime(d().summary).count > 0}>
              <LatencyCard summary={d().summary} />
            </Show>
            <Show when={field() !== "endpoint"}>
              <EndpointsCard detail={d()} onOpen={open} />
            </Show>
            <Show when={props.selection.focus?.field === "client" ? props.selection.focus : null}>
              {(focus) => (
                <Show when={focus().values.length > 1}>
                  <RankCard
                    title="Addresses"
                    field="client"
                    rows={d().clients}
                    count={d().clientCount}
                    total={d().summary.count}
                    onOpen={open}
                  />
                </Show>
              )}
            </Show>
            <Show when={field() !== "client"}>
              <RankCard
                title="Clients"
                field="client"
                rows={d().clients}
                count={d().clientCount}
                total={d().summary.count}
                onOpen={open}
              />
            </Show>
            <Show when={field() !== "referrer"}>
              <RankCard
                title={field() === "site" ? "Pages" : "Referrers"}
                field="referrer"
                rows={d().referrers}
                count={d().referrerCount}
                total={d().summary.count}
                onOpen={open}
              />
            </Show>
            <Show when={field() !== "agent"} fallback={<VariantsCard detail={d()} />}>
              <AgentsCard detail={d()} onOpen={open} />
            </Show>
            <Show when={status() === undefined || field() !== "endpoint"}>{requests(d())}</Show>
          </div>
        )}
      </Show>
    </Loading>
  );
}

const topMeta = (shown: number, count: number) =>
  shown < count ? `top ${formatNum(shown)} of ${formatNum(count)}` : formatNum(count);

function LatencyCard(props: { summary: NginxResult["summary"] }) {
  const c = chartColors;
  const time = () => chosenTime(props.summary);
  return (
    <InspectorCard
      title={metricName(nginxState.filters.metric)}
      meta={
        time().count < props.summary.count
          ? `${share(time().count, props.summary.count)} of requests timed`
          : undefined
      }
    >
      <div class="px-2 pb-2">
        <LatencyHistogram
          bins={
            nginxState.filters.metric === "request"
              ? props.summary.requestBins
              : props.summary.upstreamBins
          }
          color={c().accent.nginx}
          unit="timed requests"
          height={170}
          markers={[
            { label: "p50", ms: time().p50Ms },
            { label: "p95", ms: time().p95Ms },
            { label: "p99", ms: time().p99Ms },
          ]}
        />
      </div>
      <PercentileStrip
        items={[
          { label: "min", value: formatLatency(time().minMs) },
          { label: "p50", value: formatLatency(time().p50Ms) },
          { label: "p95", value: formatLatency(time().p95Ms) },
          { label: "p99", value: formatLatency(time().p99Ms) },
          { label: "max", value: formatLatency(time().maxMs) },
        ]}
        highlight="p95"
        highlightClass={{
          cell: "bg-violet-50/70 dark:bg-violet-950/30",
          value: "text-violet-700 dark:text-violet-300",
        }}
      />
    </InspectorCard>
  );
}

type OpenRow = (selection: NginxSelection) => void;

function EndpointsCard(props: { detail: NginxResult; onOpen: OpenRow }) {
  const rows = () => props.detail.endpoints.slice(0, LISTED);
  const total = () => props.detail.summary.count;
  return (
    <InspectorCard title="Endpoints" meta={topMeta(rows().length, props.detail.endpointCount)}>
      <BreakdownList
        barClass={bar}
        onSelect={(key) => props.onOpen(valueSelection("endpoint", key))}
        rows={rows().map((row) => ({
          key: endpointKey(row),
          label: <EndpointLabel method={row.method} path={row.path} />,
          share: row.count / Math.max(1, total()),
          value: share(row.count, total()),
          detail: formatNum(row.count),
        }))}
      />
    </InspectorCard>
  );
}

function RankCard(props: {
  title: string;
  field: NginxFocusField;
  rows: readonly NginxBreakdown[];
  count: number;
  total: number;
  onOpen: OpenRow;
}) {
  const rows = () => props.rows.slice(0, LISTED);
  return (
    <InspectorCard title={props.title} meta={topMeta(rows().length, props.count)}>
      <BreakdownList
        barClass={bar}
        onSelect={(key) => props.onOpen(valueSelection(props.field, key))}
        rows={rows().map((row) => ({
          key: row.value,
          title: row.value,
          label: (
            <span class={cn("truncate", props.field === "client" && "font-mono-data text-[12px]")}>
              {valueLabel(props.field, row.value)}
            </span>
          ),
          share: row.count / Math.max(1, props.total),
          value: share(row.count, props.total),
          detail: formatNum(row.count),
        }))}
      />
    </InspectorCard>
  );
}

/** Browsers and tools by name, since each comes in many spellings. */
function AgentsCard(props: { detail: NginxResult; onOpen: OpenRow }) {
  const groups = createMemo(() =>
    grouped(props.detail.userAgents, "agent", "client", (row) => valueLabel("agent", row.value)),
  );
  const total = () => props.detail.summary.count;
  return (
    <InspectorCard
      title="User agents"
      meta={topMeta(Math.min(LISTED, groups().length), groups().length)}
    >
      <BreakdownList
        barClass={bar}
        onSelect={(key) => {
          const group = groups().find((row) => row.name === key);
          if (group) props.onOpen(group.selection);
        }}
        rows={groups()
          .slice(0, LISTED)
          .map((row) => ({
            key: row.name,
            label: <span class="truncate">{row.name}</span>,
            share: row.count / Math.max(1, total()),
            value: share(row.count, total()),
            detail: formatNum(row.count),
          }))}
      />
    </InspectorCard>
  );
}

/** The exact strings behind one browser or tool. */
function VariantsCard(props: { detail: NginxResult }) {
  const rows = () => props.detail.userAgents.slice(0, LISTED);
  return (
    <InspectorCard title="Variants" meta={topMeta(rows().length, props.detail.userAgentCount)}>
      <ul class="px-3.5 pb-2">
        <For each={rows()} keyed={(row) => row.value}>
          {(row) => (
            <li class="flex items-start gap-3 border-t border-slate-100 py-2 first:border-t-0 first:pt-1 dark:border-slate-800">
              <span class="min-w-0 flex-1 font-mono-data text-[12px] leading-5 break-words text-slate-700 dark:text-slate-300">
                {row().value === "-" ? "Not logged" : row().value}
              </span>
              <span class="shrink-0 font-mono-data text-[12px] leading-5 font-medium text-slate-900 tabular-nums dark:text-slate-100">
                {formatNum(row().count)}
              </span>
            </li>
          )}
        </For>
      </ul>
    </InspectorCard>
  );
}

function RequestsCard(props: {
  requests: NginxRequest[];
  count: number;
  order: RequestOrder;
  onOrder: (order: RequestOrder) => void;
  withMethod: boolean;
}) {
  return (
    <InspectorCard
      title="Requests"
      meta={
        props.requests.length < props.count
          ? `${formatNum(props.requests.length)} of ${formatNum(props.count)}`
          : formatNum(props.count)
      }
      actions={
        <Show when={isTimed()}>
          <ChartTabs
            label="Order"
            mode="nginx"
            value={props.order}
            onChange={props.onOrder}
            options={[
              { value: "time", label: "Latest" },
              { value: "duration", label: "Slowest" },
            ]}
          />
        </Show>
      }
    >
      <ul class="px-2 pb-2">
        <For each={props.requests} keyed={(row) => Object.values(row).join()}>
          {(row) => <RequestRow row={row()} withMethod={props.withMethod} />}
        </For>
      </ul>
    </InspectorCard>
  );
}

/** One request; opening it shows everything the line says. */
function RequestRow(props: { row: NginxRequest; withMethod: boolean }) {
  const time = () =>
    nginxState.filters.metric === "request" ? props.row.requestMs : props.row.upstreamMs;
  const facts = () =>
    [
      ["Client", valueLabel("client", props.row.client)],
      ["Referrer", props.row.referrer === "-" ? "None" : props.row.referrer],
      ["User agent", props.row.agent === "-" ? "Not logged" : props.row.agent],
      ["Sent", formatBytes(props.row.bodyBytes)],
      ["Request time", props.row.requestMs === null ? "" : formatLatency(props.row.requestMs)],
      ["Upstream time", props.row.upstreamMs === null ? "" : formatLatency(props.row.upstreamMs)],
    ].filter(([, value]) => value);
  return (
    <li>
      <details class="disclosure group">
        <summary class="flex cursor-pointer list-none items-center gap-2 rounded-md px-1.5 py-1.5 text-[13px] tabular-nums transition-colors hover:bg-slate-50 dark:hover:bg-slate-800/60 [&::-webkit-details-marker]:hidden">
          <ChevronRight
            class="size-3.5 shrink-0 text-slate-400 transition-transform group-open:rotate-90"
            aria-hidden="true"
          />
          <span class="shrink-0 text-xs text-slate-500 dark:text-slate-400">
            {formatMoment(props.row.t)}
          </span>
          <StatusTag status={props.row.status} />
          <Show when={props.withMethod}>
            <MethodBadge method={props.row.method} />
          </Show>
          {/* Cut at the start, because the end is where these addresses differ. */}
          <span
            dir="rtl"
            class="min-w-0 flex-1 truncate text-left font-mono-data text-[12px] text-slate-700 dark:text-slate-300"
          >
            <bdi dir="ltr">{props.row.path}</bdi>
          </span>
          <Show when={time() !== null}>
            <span class="shrink-0 font-mono-data text-[12px] font-medium text-slate-900 dark:text-slate-100">
              {formatLatency(time())}
            </span>
          </Show>
        </summary>
        <div class="mb-1.5 ml-7 flex flex-col gap-2 pt-1 pr-1.5">
          <div class="flex items-start gap-1">
            <p class="min-w-0 flex-1 py-1 font-mono-data text-[12px] leading-5 break-all text-slate-800 dark:text-slate-200">
              {props.row.path}
            </p>
            <CopyButton
              label="Copy URL"
              onCopy={() => void copyText(props.row.path, "URL copied")}
            />
          </div>
          <dl class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-xs leading-5">
            <For each={facts()} keyed={false}>
              {(fact) => (
                <>
                  <dt class="text-slate-500 dark:text-slate-400">{fact()[0]}</dt>
                  <dd class="break-words text-slate-800 dark:text-slate-200">{fact()[1]}</dd>
                </>
              )}
            </For>
          </dl>
        </div>
      </details>
    </li>
  );
}
