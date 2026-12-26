/** The cards the MongoDB drawer is built from. */
import {
  formatShare,
  formatBytes,
  formatCompact,
  formatCountAxisTick,
  formatDuration,
  formatMs,
  formatNum,
} from "../../preferences/numbers";
import { createMemo, createSignal, For, Loading, Show } from "solid-js";
import { fetchMongoLine } from "../../session/details";
import { prettyLine, readCommand } from "../../mongo/command";
import {
  clientLabel,
  formatReads,
  formatRuns,
  ISSUE_LABELS,
  planStages,
  readsPerResult,
  shapeIssues,
  shapeText,
  userLabel,
} from "../../mongo/describe";
import type {
  MongoDetail,
  MongoEvent,
  MongoMetrics,
  MongoNamed,
  MongoOperation,
  MongoShape,
  MongoSuggestion,
  MongoSelection,
} from "../../mongo/types";
import { mongoState, mongoStore, collectionLabel } from "../../store/mongoStore";
import { cn } from "../../utils/cn";
import { formatClock, formatDay, formatMoment } from "../../preferences/dates";
import { copyText } from "../ui/copyText";
import { LatencyHistogram } from "../charts/Histogram";
import { ChartEmpty, chartColors } from "../charts/kit";
import { SyncedTimeline } from "../charts/SyncedTimeline";
import { fillGaps, HOUR_MS } from "../../preferences/timeBuckets";
import {
  BreakdownList,
  CopyButton,
  InspectorCard,
  inspectorCardClass,
  InspectorStats,
  PercentileStrip,
  type InspectorStat,
} from "../ui/Inspector";
import { DetailRow } from "../ui/primitives";
import { Tag } from "../ui/Tag";
import { KIND_THEME } from "../ui/theme";
import { IssueTags, OpTag } from "./MongoTags";

const { drill } = mongoStore.getState();

const bar = KIND_THEME.mongo.bar;
const codeClass =
  "overflow-auto px-3.5 pb-3 font-mono-data text-[12px] leading-5 text-slate-700 dark:text-slate-300";
export const valueClass =
  "shrink-0 text-right font-mono-data text-[12px] font-medium text-slate-900 tabular-nums dark:text-slate-100";

export const findShape = (id: string) => mongoState.result?.shapes.find((shape) => shape.id === id);

/** The numbers every row of queries has. */
export function statsFor(m: MongoMetrics): InspectorStat[] {
  const total = mongoState.result?.summary;
  return [
    {
      label: "Runs",
      value: formatNum(m.count),
      sub: `${formatShare(m.count, total?.count ?? 0)} of all`,
    },
    {
      label: "Total time",
      value: formatDuration(m.totalMs),
      sub: `${formatShare(m.totalMs, total?.totalMs ?? 0)} of all`,
    },
    { label: "p95", value: formatMs(m.p95Ms), sub: `p50 ${formatMs(m.p50Ms)}` },
    {
      label: "Read per result",
      value: formatReads(m),
      sub: `${formatCompact(m.docs)} documents`,
      tone: readsPerResult(m) >= 100 ? "text-amber-600 dark:text-amber-400" : undefined,
    },
  ];
}

export function Note(props: { text: string }) {
  return (
    <div class={inspectorCardClass}>
      <ChartEmpty height={240}>{props.text}</ChartEmpty>
    </div>
  );
}

const topMeta = (shown: number, count: number) =>
  shown < count ? `top ${formatNum(shown)} of ${formatNum(count)}` : formatNum(count);

/** What the query asks for, what is wrong with it, and the indexes that would serve it. */
export function ShapeCard(props: { shape: MongoShape }) {
  return (
    <section class={inspectorCardClass}>
      <div class="flex items-start gap-2 py-2 pr-2 pl-3.5">
        <p class="min-w-0 flex-1 py-1 font-mono-data text-[12.5px] leading-5 break-words text-slate-800 dark:text-slate-200">
          {shapeText(props.shape)}
        </p>
        <CopyButton
          label="Copy query shape"
          onCopy={() => void copyText(props.shape.text, "Query shape copied")}
        />
      </div>
      <Show when={shapeIssues(props.shape).length > 0}>
        <ul class="border-t border-slate-100 px-3.5 py-1.5 dark:border-slate-800">
          <For each={shapeIssues(props.shape)} keyed={(row) => row.issue}>
            {(row) => (
              <li class="flex items-baseline gap-3 py-1 text-[13px]">
                <IssueTags issues={[row().issue]} />
                <span class="min-w-0 flex-1 font-mono-data text-[12px] leading-5 break-words text-slate-500 dark:text-slate-400">
                  {row().issue === "regex" ? props.shape.regex : ""}
                </span>
                <span class="shrink-0 text-slate-600 tabular-nums dark:text-slate-300">
                  {row().count === props.shape.count
                    ? "every run"
                    : `${formatNum(row().count)} of ${formatNum(props.shape.count)} runs`}
                </span>
              </li>
            )}
          </For>
        </ul>
      </Show>
      <For each={props.shape.indexCommands}>
        {(command) => (
          <div class="flex items-start gap-2 border-t border-slate-100 py-2 pr-2 pl-3.5 dark:border-slate-800">
            <Tag tone="emerald" class="mt-1">
              Missing index
            </Tag>
            <code class="min-w-0 flex-1 py-1 font-mono-data text-[12px] leading-5 break-words text-slate-800 dark:text-slate-200">
              {command}
            </code>
            <CopyButton
              label="Copy createIndex command"
              onCopy={() => void copyText(command, "Index command copied")}
            />
          </div>
        )}
      </For>
    </section>
  );
}

export function DurationCard(props: { detail: MongoDetail }) {
  const c = chartColors;
  const s = () => props.detail.summary;
  return (
    <InspectorCard title="Duration distribution">
      <div class="px-2 pb-2">
        <LatencyHistogram
          bins={props.detail.durationBins}
          color={c().accent.mongo}
          unit="slow queries"
          height={170}
          markers={[
            { label: "p50", ms: s().p50Ms },
            { label: "p95", ms: s().p95Ms },
            { label: "p99", ms: s().p99Ms },
          ]}
        />
      </div>
      <PercentileStrip
        items={[
          { label: "min", value: formatMs(s().minMs) },
          { label: "p50", value: formatMs(s().p50Ms) },
          { label: "p95", value: formatMs(s().p95Ms) },
          { label: "p99", value: formatMs(s().p99Ms) },
          { label: "max", value: formatMs(s().maxMs) },
        ]}
        highlight="p95"
        highlightClass={{
          cell: "bg-emerald-50/70 dark:bg-emerald-950/30",
          value: "text-emerald-700 dark:text-emerald-300",
        }}
      />
    </InspectorCard>
  );
}

/** How much of the time went to each part; the parts overlap, so they do not add up to it. */
export function TimeSplit(props: {
  metrics: Pick<MongoMetrics, "totalMs" | "planningMs" | "readMs" | "readKb" | "cpuMs">;
}) {
  const rows = () => {
    const { cpuMs, planningMs, readMs, readKb } = props.metrics;
    return [
      { key: "On the CPU", ms: cpuMs, detail: "" },
      { key: "Choosing a plan", ms: planningMs, detail: "" },
      {
        key: "Waiting on storage",
        ms: readMs,
        detail: readKb > 0 ? `${formatBytes(readKb * 1024)} · ` : "",
      },
    ].filter(({ ms }) => ms > 0);
  };
  return (
    <Show when={rows().length > 0}>
      <InspectorCard title="Where the time goes" meta={formatDuration(props.metrics.totalMs)}>
        <BreakdownList
          barClass={bar}
          rows={rows().map(({ key, ms, detail }) => ({
            key,
            label: key,
            share: ms / Math.max(1, props.metrics.totalMs),
            value: formatShare(ms, props.metrics.totalMs),
            detail: detail + formatDuration(ms),
          }))}
        />
      </InspectorCard>
    </Show>
  );
}

export function RankedCard(props: {
  title: string;
  rows: MongoNamed[];
  count: number;
  of: MongoMetrics;
  label: (name: string) => string;
  kind: "collection" | "client" | "user";
}) {
  return (
    <InspectorCard title={props.title} meta={topMeta(props.rows.length, props.count)}>
      <BreakdownList
        barClass={bar}
        onSelect={(key) => drill({ kind: props.kind, key })}
        rows={props.rows.map((row) => ({
          key: row.name,
          label: <span class="truncate">{props.label(row.name)}</span>,
          share: row.totalMs / Math.max(1, props.of.totalMs),
          value: formatShare(row.totalMs, props.of.totalMs),
          detail: `${formatRuns(row.count)} · p95 ${formatMs(row.p95Ms)}`,
        }))}
      />
    </InspectorCard>
  );
}

/** Queries as ranked rows; `value` is each one's number at the end of its row. */
function ShapeRows(props: {
  shapes: MongoShape[];
  totalMs: number;
  value: (shape: MongoShape) => string;
  withCollection?: boolean;
}) {
  return (
    <BreakdownList
      barClass={bar}
      onSelect={(key) => drill({ kind: "shape", key })}
      rows={props.shapes.map((shape) => ({
        key: shape.id,
        title: shape.text,
        label: (
          <>
            <OpTag op={shape.op} />
            <Show when={props.withCollection}>
              <span class="max-w-[50%] shrink-0 truncate">{collectionLabel(shape.ns)}</span>
            </Show>
            <span class="truncate font-mono-data text-[12px] text-slate-500 dark:text-slate-400">
              {shapeText(shape)}
            </span>
          </>
        ),
        share: shape.totalMs / Math.max(1, props.totalMs),
        value: props.value(shape),
        detail: formatRuns(shape.count),
      }))}
    />
  );
}

export function ShapesCard(props: {
  shapes: MongoShape[];
  count: number;
  of: MongoMetrics;
  /** Names each query's collection, where the card spans several. */
  withCollection: boolean;
}) {
  return (
    <InspectorCard title="Queries" meta={topMeta(props.shapes.length, props.count)}>
      <ShapeRows
        shapes={props.shapes}
        withCollection={props.withCollection}
        totalMs={props.of.totalMs}
        value={(shape) => formatShare(shape.totalMs, props.of.totalMs)}
      />
    </InspectorCard>
  );
}

export function PlansCard(props: { plans: MongoNamed[]; count: number; of: MongoMetrics }) {
  const several = () => props.count > 1;
  return (
    <InspectorCard
      title={several() ? "Plans" : "Plan"}
      meta={several() ? topMeta(props.plans.length, props.count) : undefined}
    >
      <ul class="px-3.5 pb-2">
        <For each={props.plans} keyed={(plan) => plan.name}>
          {(plan) => (
            <li class="border-t border-slate-100 py-2 first:border-t-0 first:pt-1 dark:border-slate-800">
              <div class="flex items-start gap-3">
                <PlanStages plan={plan().name} />
                <Show when={several()}>
                  <span class={cn(valueClass, "w-16 leading-5")}>
                    {formatShare(plan().totalMs, props.of.totalMs)}
                  </span>
                </Show>
              </div>
              <Show when={several()}>
                <p class="mt-1 text-[11px] text-slate-500 tabular-nums dark:text-slate-400">
                  {`${formatRuns(plan().count)} · p95 ${formatMs(plan().p95Ms)} · ${formatReads(plan())} read per result`}
                </p>
              </Show>
            </li>
          )}
        </For>
      </ul>
    </InspectorCard>
  );
}

function PlanStages(props: { plan: string }) {
  return (
    <ul class="flex min-w-0 flex-1 flex-col gap-1">
      <For
        each={planStages(props.plan)}
        keyed={false}
        fallback={<li class="text-[13px] text-slate-500 dark:text-slate-400">No plan logged</li>}
      >
        {(stage) => (
          <li class="flex items-baseline gap-2 font-mono-data text-[12px] leading-5">
            <span
              class={cn(
                "shrink-0 font-medium",
                stage().name === "COLLSCAN"
                  ? "text-amber-700 dark:text-amber-400"
                  : "text-slate-900 dark:text-slate-100",
              )}
            >
              {stage().name}
            </span>
            <span class="min-w-0 break-words text-slate-600 dark:text-slate-300">
              {stage().keys}
            </span>
            <Show when={stage().times > 1}>
              <span class="shrink-0 text-slate-500 dark:text-slate-400">
                ×{formatNum(stage().times)}
              </span>
            </Show>
          </li>
        )}
      </For>
    </ul>
  );
}

export function RunsCard(props: { operations: MongoOperation[] }) {
  return (
    <InspectorCard title="Slowest runs">
      <ul class="px-2 pb-2">
        <For each={props.operations} keyed={(row) => row.row}>
          {(row) => (
            <li>
              <button
                type="button"
                onClick={() =>
                  drill({ kind: "operation", key: String(row().row), operation: row() })
                }
                class="flex w-full items-baseline gap-3 rounded-md px-1.5 py-1.5 text-left text-[13px] tabular-nums hover:bg-slate-50 dark:hover:bg-slate-800/60"
              >
                <span class="shrink-0 text-slate-700 dark:text-slate-300">
                  {formatMoment(row().at)}
                </span>
                <span class="min-w-0 flex-1 truncate text-right text-[11px] text-slate-500 dark:text-slate-400">
                  {formatNum(row().docs)} read · {formatNum(row().returned)} returned
                </span>
                <span class={cn(valueClass, "w-16")}>{formatMs(row().durationMs)}</span>
              </button>
            </li>
          )}
        </For>
      </ul>
    </InspectorCard>
  );
}

/** A query's command as the shell prints it, or an event's line; the raw line on request. */
export function CommandCard(props: { kind: "query" | "event"; index: number; title: string }) {
  const [raw, setRaw] = createSignal(false);
  const line = createMemo(() => fetchMongoLine(props.kind, props.index).catch(() => null));
  const command = createMemo(() =>
    props.kind === "query" ? readCommand(line()?.line ?? "") : null,
  );
  const asCommand = () => !raw() && command() !== null;
  const shown = () => (asCommand() ? (command()?.short ?? "") : prettyLine(line()?.line ?? ""));
  return (
    <Loading
      fallback={
        <div class={inspectorCardClass}>
          <ChartEmpty height={120}>Loading…</ChartEmpty>
        </div>
      }
    >
      <Show when={line()}>
        {(l) => (
          <InspectorCard
            title={l().exact ? props.title : "Slowest run of this query"}
            actions={
              <>
                <Show when={command()}>
                  <button
                    type="button"
                    onClick={() => setRaw((on) => !on)}
                    class="rounded-md px-1.5 py-1 text-xs font-medium text-slate-600 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white"
                  >
                    {raw() ? "Show command" : "Show log line"}
                  </button>
                </Show>
                <CopyButton
                  label={asCommand() ? "Copy command" : "Copy log line"}
                  onCopy={() =>
                    void (asCommand()
                      ? copyText(command()?.command ?? "", "Command copied")
                      : copyText(l().line, "Log line copied"))
                  }
                />
              </>
            }
          >
            <Show when={command()?.error}>
              {(error) => (
                <p class="mx-3.5 mb-2 rounded-lg bg-rose-50 px-2.5 py-1.5 text-[13px] text-rose-700 dark:bg-rose-950/50 dark:text-rose-300">
                  {error()}
                </p>
              )}
            </Show>
            <pre tabindex="0" class={cn(codeClass, "max-h-80")}>
              {shown()}
            </pre>
          </InspectorCard>
        )}
      </Show>
    </Loading>
  );
}

function LinkButton(props: { text: string; to: MongoSelection }) {
  return (
    <button
      type="button"
      onClick={() => drill(props.to)}
      class={cn("font-medium hover:underline", KIND_THEME.mongo.text)}
    >
      {props.text}
    </button>
  );
}

/** One logged run of a query. */
export function OperationBody(props: { operation: MongoOperation }) {
  const row = () => props.operation;
  return (
    <>
      <InspectorStats
        items={[
          { label: "Duration", value: formatMs(row().durationMs), sub: formatMoment(row().at) },
          {
            label: "Docs read",
            value: formatCompact(row().docs),
            sub: `${formatCompact(row().keysRead)} keys`,
          },
          {
            label: "Returned",
            value: formatCompact(row().returned),
            sub: formatBytes(row().responseBytes),
          },
          { label: "Read per result", value: formatReads(row()) },
        ]}
      />
      <CommandCard kind="query" index={row().row} title="Command" />
      <TimeSplit metrics={{ ...row(), totalMs: row().durationMs }} />
      <InspectorCard title="Plan">
        <div class="px-3.5 pb-3">
          <PlanStages plan={row().plan} />
        </div>
      </InspectorCard>
      <dl class={cn(inspectorCardClass, "px-3.5 py-1 [&>div:last-child]:border-b-0")}>
        <Show when={row().issues.length > 0}>
          <DetailRow label="Problems">
            {row()
              .issues.map((issue) => ISSUE_LABELS[issue])
              .join(", ")}
          </DetailRow>
        </Show>
        <Show when={findShape(row().shape)}>
          {(shape) => (
            <DetailRow label="Query">
              <LinkButton
                text={`${formatRuns(shape().count)}, p95 ${formatMs(shape().p95Ms)}`}
                to={{ kind: "shape", key: shape().id }}
              />
            </DetailRow>
          )}
        </Show>
        <DetailRow label="Client">
          <LinkButton text={clientLabel(row().client)} to={{ kind: "client", key: row().client }} />
        </DetailRow>
        <DetailRow label="User">
          <LinkButton text={userLabel(row().user)} to={{ kind: "user", key: row().user }} />
        </DetailRow>
      </dl>
    </>
  );
}

/** A missing index: how to create it, and the queries it would serve. */
export function SuggestionBody(props: { suggestion: MongoSuggestion }) {
  const s = () => props.suggestion;
  const total = () => mongoState.result?.summary;
  const shapes = createMemo(() => {
    const ids = new Set(s().shapes);
    return (mongoState.result?.shapes ?? []).filter((shape) => ids.has(shape.id));
  });
  return (
    <>
      <InspectorStats
        items={[
          {
            label: "Time affected",
            value: formatDuration(s().totalMs),
            sub: `${formatShare(s().totalMs, total()?.totalMs ?? 0)} of all`,
          },
          {
            label: "Runs",
            value: formatNum(s().count),
            sub: `${formatShare(s().count, total()?.count ?? 0)} of all`,
          },
          { label: "Queries", value: formatNum(s().shapes.length) },
          {
            label: "Read per result",
            value: formatReads(s()),
            sub: `${formatCompact(s().docs)} documents`,
            tone: readsPerResult(s()) >= 100 ? "text-amber-600 dark:text-amber-400" : undefined,
          },
        ]}
      />
      <InspectorCard
        title="Command"
        actions={
          <CopyButton
            label="Copy createIndex command"
            onCopy={() => void copyText(s().command, "Index command copied")}
          />
        }
      >
        <pre class={cn(codeClass, "break-words whitespace-pre-wrap")}>{s().command}</pre>
      </InspectorCard>
      <InspectorCard title="Plan now">
        <div class="px-3.5 pb-3">
          <PlanStages plan={s().plan} />
        </div>
      </InspectorCard>
      <InspectorCard title="Queries it serves" meta={formatNum(shapes().length)}>
        <ShapeRows
          shapes={shapes()}
          totalMs={s().totalMs}
          value={(shape) => formatDuration(shape.totalMs)}
        />
      </InspectorCard>
    </>
  );
}

const day = (t: number) => (t > 0 ? formatDay(t) : "—");
const clock = (t: number) => (t > 0 ? formatClock(t) : "—");

function eventDetailMeta({ details, detailCount, detailsCut }: MongoEvent): string | undefined {
  if (detailCount < 2) return undefined;
  if (details.length === detailCount) return `${formatNum(detailCount)} different`;
  return `top ${formatNum(details.length)} of ${formatNum(detailCount)}${detailsCut ? "+" : ""} different`;
}

export function EventBody(props: { event: MongoEvent }) {
  const c = chartColors;
  const event = () => props.event;
  const data = createMemo(() =>
    fillGaps(
      event().hourly.map(({ t, count }) => ({ t, count })),
      HOUR_MS,
      (t) => ({ t, count: 0 }),
    ),
  );
  return (
    <>
      <InspectorStats
        items={[
          { label: "Times", value: formatNum(event().count) },
          { label: "First seen", value: clock(event().firstAt), sub: day(event().firstAt) },
          { label: "Last seen", value: clock(event().lastAt), sub: day(event().lastAt) },
          { label: "Component", value: event().component, sub: `ID ${event().id}` },
        ]}
      />
      <Show when={event().users.some((user) => user.name)}>
        <InspectorCard title="Users" meta={formatNum(event().users.length)}>
          <BreakdownList
            barClass={bar}
            onSelect={(key) => drill({ kind: "user", key })}
            rows={event().users.map(({ name, count }) => ({
              key: name,
              label: <span class="truncate">{userLabel(name)}</span>,
              share: count / event().count,
              value: formatNum(count),
              detail: formatShare(count, event().count),
            }))}
          />
        </InspectorCard>
      </Show>
      <Show when={event().details.length > 0}>
        <InspectorCard title={event().code || "Details"} meta={eventDetailMeta(event())}>
          <ul class="max-h-80 overflow-y-auto px-3.5 pb-2">
            <For each={event().details} keyed={false}>
              {(detail) => (
                <li class="flex items-baseline gap-3 border-t border-slate-100 py-2 text-[13px] leading-5 first:border-t-0 first:pt-1 dark:border-slate-800">
                  <span class="min-w-0 flex-1 break-words text-slate-700 dark:text-slate-300">
                    {detail().text}
                  </span>
                  <span class={valueClass}>{formatNum(detail().count)}</span>
                </li>
              )}
            </For>
          </ul>
        </InspectorCard>
      </Show>
      <Show when={data().length > 1}>
        <InspectorCard title="Over time" meta="per hour">
          <div class="px-2 pb-2">
            <SyncedTimeline
              data={data()}
              granularity="hour"
              multiDay={(mongoState.result?.dates.length ?? 0) > 1}
              panels={[
                {
                  id: "events",
                  label: "Events",
                  kind: "stack",
                  height: 150,
                  format: formatNum,
                  tick: formatCountAxisTick,
                  totalLabel: "events",
                  series: [{ key: "count", label: "Logged", color: c().accent.mongo }],
                },
              ]}
            />
          </div>
        </InspectorCard>
      </Show>
      <CommandCard kind="event" index={event().index} title="First log line" />
    </>
  );
}
