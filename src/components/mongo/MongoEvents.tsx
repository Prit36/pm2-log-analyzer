import { createMemo, createRoot, createSignal, Show } from "solid-js";
import type { MongoEvent } from "../../mongo/types";
import { mongoState, mongoStore } from "../../store/mongoStore";
import { formatMoment } from "../../utils/dateTime";
import { formatNum } from "../../utils/format";
import { HOUR_MS } from "../charts/time";
import { DataTable, type Column } from "../ui/DataTable";
import { Panel, Segmented, Sparkline } from "../ui/primitives";
import { Tag, type TagTone } from "../ui/Tag";
import { MODE_THEME } from "../ui/theme";
import { selectedKey, TALL_ROW } from "./MongoViews";

const { select } = mongoStore.getState();

type EventFilter = "all" | "problems" | "info";

/** Levels that rank above information, most severe last. */
const LEVELS = new Map<string, { rank: number; label: string; tone: TagTone }>([
  ["W", { rank: 1, label: "Warning", tone: "amber" }],
  ["E", { rank: 2, label: "Error", tone: "rose" }],
  ["F", { rank: 3, label: "Fatal", tone: "rose" }],
]);

const rank = (event: MongoEvent) => LEVELS.get(event.severity)?.rank ?? 0;

export function SeverityTag(props: { severity: string }) {
  const level = () => LEVELS.get(props.severity);
  return <Tag tone={level()?.tone ?? "slate"}>{level()?.label ?? "Info"}</Tag>;
}

const [filter, setFilter] = createSignal<EventFilter>("all");

/** Warnings and errors, then failures logged as information; the most frequent first. */
export const eventRows = createRoot(() =>
  createMemo(() =>
    (mongoState.result?.events ?? [])
      .filter((event) => filter() === "all" || rank(event) > 0 === (filter() === "problems"))
      .sort((a, b) => rank(b) - rank(a) || b.count - a.count),
  ),
);

/** The hours all events fall in, so every row's trend shares one time axis. */
const eventSpan = createRoot(() =>
  createMemo(() => {
    let first = Infinity;
    let last = 0;
    for (const { firstAt, lastAt } of mongoState.result?.events ?? []) {
      first = Math.min(first, firstAt);
      last = Math.max(last, lastAt);
    }
    const from = Math.floor(first / HOUR_MS);
    return { from, hours: Math.max(2, Math.floor(last / HOUR_MS) - from + 1) };
  }),
);

/** Points in a row's trend; longer logs put several hours in each. */
const TREND_POINTS = 72;

function trend(event: MongoEvent): number[] {
  const { from, hours } = eventSpan();
  const step = Math.ceil(hours / TREND_POINTS);
  const values = Array.from({ length: Math.ceil(hours / step) }, () => 0);
  for (const { t, count } of event.hourly) {
    const index = Math.floor((t / HOUR_MS - from) / step);
    if (index in values) values[index]! += count;
  }
  return values;
}

const columns: Column<MongoEvent>[] = [
  {
    id: "severity",
    label: "Level",
    width: "64px",
    render: (row) => <SeverityTag severity={row.severity} />,
  },
  {
    id: "message",
    label: "Event",
    width: "minmax(0,1fr)",
    render: (row) => (
      <span class="flex flex-col gap-1">
        <span class="flex items-center gap-2 overflow-hidden">
          <span class="truncate font-medium text-slate-900 dark:text-slate-100" title={row.message}>
            {row.message}
          </span>
          <Show when={row.code}>
            <Tag tone="slate">{row.code}</Tag>
          </Show>
        </span>
        <span
          class="truncate text-xs text-slate-500 dark:text-slate-400"
          title={row.details[0]?.text}
        >
          {row.details[0]?.text ?? (row.component === "-" ? "" : row.component)}
        </span>
      </span>
    ),
  },
  {
    id: "trend",
    label: "Over time",
    width: "140px",
    render: (row) => (
      <Sparkline
        values={trend(row)}
        strokeClass={rank(row) > 0 ? "stroke-amber-500" : "stroke-slate-400"}
        fillClass={rank(row) > 0 ? "fill-amber-500/15" : "fill-slate-400/15"}
      />
    ),
  },
  { id: "lastAt", label: "Last seen", width: "140px", render: (row) => formatMoment(row.lastAt) },
  {
    id: "count",
    label: "Times",
    width: "64px",
    align: "right",
    render: (row) => (
      <span class="font-medium text-slate-900 dark:text-slate-100">{formatNum(row.count)}</span>
    ),
  },
];

export function EventsView() {
  const events = () => mongoState.result?.events ?? [];
  const problems = () => events().filter((event) => rank(event) > 0).length;
  return (
    <Panel
      title="Events"
      meta={formatNum(eventRows().length)}
      actions={
        <Segmented
          label="Level"
          size="sm"
          value={filter()}
          onChange={(value) => {
            select(null);
            setFilter(value);
          }}
          activeClass={MODE_THEME.mongo.segActive}
          options={[
            { value: "all", label: "All" },
            { value: "problems", label: `Warnings and errors ${formatNum(problems())}` },
            { value: "info", label: `Info ${formatNum(events().length - problems())}` },
          ]}
        />
      }
      class="min-w-0 overflow-hidden"
    >
      <DataTable
        mode="mongo"
        label="Server events"
        rows={eventRows()}
        columns={columns}
        rowKey={(row) => String(row.index)}
        selectedKey={selectedKey("event")}
        onSelect={(row) => select({ kind: "event", key: String(row.index) })}
        rowHeight={TALL_ROW}
        maxRows={12}
        minWidth={860}
        empty="No warnings, errors or failures in this log."
      />
    </Panel>
  );
}
