/** The drawer of one user: when they were active, what they touched, and each step in order. */
import {
  createMemo,
  createSignal,
  For,
  isPending,
  Loading,
  Match,
  Show,
  Switch,
  untrack,
} from "solid-js";
import type { JSX } from "@solidjs/web";
import ArrowDown from "@lucide/solid/icons/arrow-down";
import ChevronRight from "@lucide/solid/icons/chevron-right";
import { fetchMongoDetail, fetchMongoUserLog } from "../../hooks/useMongoParserWorker";
import { clientLabel, collectionLabel, toolLabel, userTools } from "../../mongo/describe";
import type {
  MongoChange,
  MongoDenied,
  MongoDetail,
  MongoLogEntry,
  MongoLogKind,
  MongoOrigin,
  MongoTouched,
  MongoUser,
  MongoUserActivity,
  MongoUserLog,
} from "../../mongo/types";
import { mongoState, mongoStore } from "../../store/mongoStore";
import { preferencesState } from "../../store/preferencesStore";
import { ariaBool } from "../../utils/aria";
import { cn } from "../../utils/cn";
import {
  formatClock,
  formatLongDay,
  formatMoment,
  formatTime,
  formatWeekdayDay,
} from "../../utils/dateTime";
import { formatCompact, formatDuration, formatMs, formatNum, plural } from "../../utils/format";
import { share } from "../charts/kit";
import { DAY_MS } from "../charts/time";
import { ToggleChip } from "../ui/filters";
import {
  BreakdownList,
  InspectorCard,
  inspectorCardClass,
  InspectorStats,
  type InspectorStat,
} from "../ui/Inspector";
import { ghostButtonClass, Meter } from "../ui/primitives";
import { Tag } from "../ui/Tag";
import { MODE_THEME } from "../ui/theme";
import { activityColors, MongoActivityChart, MongoTimeline } from "./MongoCharts";
import {
  DurationCard,
  Note,
  RunsCard,
  ShapesCard,
  statsFor,
  TimeSplit,
  valueClass,
} from "./MongoInspectorCards";
import { OpTag } from "./MongoTags";

const { drill } = mongoStore.getState();

const muted = "text-slate-500 dark:text-slate-400";
const amber = "text-amber-700 dark:text-amber-400";
const rose = "text-rose-600 dark:text-rose-400";
const NO_ACTIVITY = "No activity matches these filters.";

type UserTab = "overview" | "log" | "queries";
// Kept while stepping through users, and on the way back from a run opened in the log.
const [pickedTab, setTab] = createSignal<UserTab>("overview");

export const findUser = (name: string) =>
  mongoState.result?.users.find((user) => user.name === name);

/** The picked tab, or the overview for a user without it. */
export function userTab(name: string): UserTab {
  return pickedTab() === "queries" && !findUser(name)?.count ? "overview" : pickedTab();
}

/** The drawer's pages, under the user's name. */
export function UserTabs(props: { name: string }) {
  const tabs = createMemo(() => {
    const user = findUser(props.name);
    const tab = (value: UserTab, label: string, count?: number) => ({ value, label, count });
    const list = [tab("overview", "Overview")];
    if (!user) return list;
    const { count, logins, failedLogins, denied, changes } = user;
    list.push(tab("log", "Activity log", count + logins + failedLogins + denied + changes));
    if (count > 0) list.push(tab("queries", "Slow queries", count));
    return list;
  });
  return (
    <div
      role="group"
      aria-label="User details"
      class={cn(
        "-mb-3.5 -ml-2 mt-1 flex slide-highlight before:top-auto before:h-0.5",
        MODE_THEME.mongo.tabLine,
      )}
    >
      <For each={tabs()} keyed={(tab) => tab.value}>
        {(tab) => {
          const active = () => userTab(props.name) === tab().value;
          return (
            <button
              type="button"
              data-testid={`mongo-user-${tab().value}`}
              aria-pressed={ariaBool(active())}
              onClick={() => setTab(tab().value)}
              class={cn(
                "flex items-center gap-1.5 px-2 py-2.5 text-[13px] font-medium whitespace-nowrap transition-colors",
                active()
                  ? MODE_THEME.mongo.segActive
                  : "text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200",
              )}
            >
              {tab().label}
              <Show when={tab().count != null}>
                <span class={cn("text-xs font-normal tabular-nums", muted)}>
                  {formatNum(tab().count ?? 0)}
                </span>
              </Show>
            </button>
          );
        }}
      </For>
    </div>
  );
}

/** A waiting answer fades the one it replaces. */
function Pages<T>(props: {
  of: () => T | null;
  empty: string;
  children: (value: () => NonNullable<T>) => JSX.Element;
}) {
  return (
    <Loading
      fallback={
        <div class="animate-late">
          <Note text="Loading…" />
        </div>
      }
    >
      <Show when={props.of()} fallback={<Note text={props.empty} />}>
        {(value) => (
          <div
            class={cn(
              "flex animate-fade flex-col gap-3 transition-opacity",
              isPending(props.of) && "opacity-60",
            )}
          >
            {props.children(value)}
          </div>
        )}
      </Show>
    </Loading>
  );
}

export function UserBody(props: { selection: { key: string } }) {
  const name = () => props.selection.key;
  const detail = createMemo(() => {
    void mongoState.result;
    return fetchMongoDetail("user", name()).catch(() => null);
  });
  return (
    <Switch>
      <Match when={userTab(name()) === "overview"}>
        <Pages of={detail} empty={NO_ACTIVITY}>
          {(d) => (
            <Show when={d().activity}>
              {(activity) => <Overview name={name()} detail={d()} activity={activity()} />}
            </Show>
          )}
        </Pages>
      </Match>
      <Match when={userTab(name()) === "log"}>
        <ActivityLog selection={props.selection} />
      </Match>
      <Match when={userTab(name()) === "queries"}>
        <Pages of={detail} empty={NO_ACTIVITY}>
          {(d) => <Queries detail={d()} />}
        </Pages>
      </Match>
    </Switch>
  );
}

// Overview

/** The day is only worth its space in a log of several. */
function LastAt(props: { t: number; class?: string }) {
  const oneDay = () => {
    const { from, to } = mongoState.result?.span ?? { from: 0, to: 0 };
    return Math.floor(from / DAY_MS) === Math.floor(to / DAY_MS);
  };
  return (
    <span class={cn("shrink-0 text-[11px] tabular-nums", muted, props.class)}>
      <Show when={props.t > 0}>last {oneDay() ? formatClock(props.t) : formatMoment(props.t)}</Show>
    </span>
  );
}

/** What a command was for; the rest of a long list as a number. */
function Targets(props: { names: string[]; count: number; class: string }) {
  const shown = () => props.names.filter(Boolean).slice(0, 3);
  return (
    <span class={cn("flex min-w-0 items-baseline gap-1.5", props.class)}>
      <span class="truncate" title={shown().join("\n")}>
        {shown().map(collectionLabel).join(", ")}
      </span>
      <Show when={shown().length > 0 && props.count > shown().length}>
        <span class={cn("shrink-0 text-[11px] font-normal tabular-nums", muted)}>
          +{formatNum(props.count - shown().length)}
        </span>
      </Show>
    </span>
  );
}

function Overview(props: { name: string; detail: MongoDetail; activity: MongoUserActivity }) {
  const a = () => props.activity;
  const stats = (): InspectorStat[] => {
    const { active, logins, failedLogins, denied, changes, failedChanges } = a();
    const { count, totalMs } = props.detail.summary;
    const all = mongoState.result?.summary;
    const time = (label: string, t: number) => ({
      label,
      value: t > 0 ? formatTime(t) : "—",
      sub: t > 0 ? formatWeekdayDay(t) : undefined,
    });
    return [
      time("First activity", active.from),
      time("Last activity", active.to),
      {
        label: "Slow queries",
        value: formatNum(count),
        sub: `${share(count, all?.count ?? 0)} of all`,
      },
      {
        label: "Query time",
        value: formatDuration(totalMs),
        sub: `${share(totalMs, all?.totalMs ?? 0)} of all`,
      },
      { label: "Logins", value: formatNum(logins) },
      { label: "Failed logins", value: formatNum(failedLogins), tone: failedLogins > 0 && rose },
      { label: "Denied", value: formatNum(denied), tone: denied > 0 && amber },
      {
        label: "Changes",
        value: formatNum(changes),
        sub: failedChanges > 0 ? `${formatNum(failedChanges)} failed` : undefined,
      },
    ].map((stat) => ({ ...stat, tone: ("tone" in stat && stat.tone) || undefined }));
  };
  return (
    <>
      <InspectorStats items={stats()} />
      <MongoActivityChart hourly={a().hourly} />
      <Show when={a().touched.length > 0}>
        <TouchedCard name={props.name} rows={a().touched} totalMs={props.detail.summary.totalMs} />
      </Show>
      <Show when={a().deniedCommands.length > 0}>
        <DeniedCard rows={a().deniedCommands} count={a().denied} />
      </Show>
      <Show when={a().changed.length > 0}>
        <ChangesCard rows={a().changed} count={a().changes} />
      </Show>
      <Show when={a().origins.length > 0}>
        <OriginsCard rows={a().origins} />
      </Show>
    </>
  );
}

const rowClass = "flex w-full flex-col gap-1 rounded-md px-1.5 py-1.5 text-left";
const hoverClass = "transition-colors hover:bg-slate-50 dark:hover:bg-slate-800/60";

/** Collections listed before "Show all". */
const FIRST_ROWS = 8;

function TouchedCard(props: { name: string; rows: MongoTouched[]; totalMs: number }) {
  const [opened, setOpened] = createSignal<string | null>(null);
  const shown = () => (opened() === props.name ? props.rows : props.rows.slice(0, FIRST_ROWS));
  const known = createMemo(
    () => new Set((mongoState.result?.collections ?? []).map(({ ns }) => ns)),
  );
  return (
    <InspectorCard title="Collections" meta={formatNum(props.rows.length)}>
      <ul class="px-2 pb-2" data-testid="mongo-user-touched">
        <For each={shown()} keyed={false}>
          {(row) => {
            const body = () => (
              <>
                <span class="flex items-baseline gap-3">
                  <span class="min-w-0 flex-1 truncate text-[13px] font-medium text-slate-800 dark:text-slate-200">
                    {collectionLabel(row().ns)}
                  </span>
                  <LastAt t={row().lastAt} />
                  <Show when={props.totalMs > 0}>
                    <span class={cn(valueClass, "w-16")}>
                      {row().count > 0 ? formatDuration(row().totalMs) : "—"}
                    </span>
                  </Show>
                </span>
                <span
                  class={cn("flex flex-wrap gap-x-2.5 text-[11px] leading-4 tabular-nums", muted)}
                >
                  <For each={row().ops} keyed={false}>
                    {(op) => (
                      <span>
                        {op().name} {formatNum(op().count)}
                      </span>
                    )}
                  </For>
                  <Show when={row().denied > 0}>
                    <span class={amber}>{formatNum(row().denied)} denied</span>
                  </Show>
                  <Show when={row().changes > 0}>
                    <span class="text-violet-700 dark:text-violet-300">
                      {plural(row().changes, "change")}
                    </span>
                  </Show>
                </span>
                <Show when={row().count > 0}>
                  <Meter
                    value={row().totalMs / Math.max(1, props.totalMs)}
                    class={MODE_THEME.mongo.bar}
                  />
                </Show>
              </>
            );
            return (
              <li>
                <Show
                  when={known().has(row().ns)}
                  fallback={
                    <div title={row().ns} class={rowClass}>
                      {body()}
                    </div>
                  }
                >
                  <button
                    type="button"
                    title={row().ns}
                    onClick={() => drill({ kind: "collection", key: row().ns })}
                    class={cn(rowClass, hoverClass)}
                  >
                    {body()}
                  </button>
                </Show>
              </li>
            );
          }}
        </For>
      </ul>
      <Show when={shown().length < props.rows.length}>
        <MoreButton onClick={() => setOpened(props.name)}>
          Show all {formatNum(props.rows.length)}
        </MoreButton>
      </Show>
    </InspectorCard>
  );
}

function MoreButton(props: { onClick: () => void; children: JSX.Element }) {
  return (
    <div class="border-t border-slate-100 p-1.5 dark:border-slate-800">
      <button
        type="button"
        onClick={() => props.onClick()}
        class={cn(ghostButtonClass, "w-full text-xs")}
      >
        {props.children}
      </button>
    </div>
  );
}

const command =
  "shrink-0 font-mono-data text-[12px] font-medium text-slate-900 dark:text-slate-100";
const target = "flex-1 text-[13px] text-slate-600 dark:text-slate-300";
const times = (count: number) => `×${formatNum(count)}`;

function DeniedLine(props: { row: MongoDenied }) {
  return (
    <>
      <span class={command}>{props.row.name}</span>
      <Targets
        names={props.row.targets.map(({ name }) => name)}
        count={props.row.targets.length}
        class={target}
      />
      <LastAt t={props.row.lastAt} class="max-sm:hidden" />
      <span class={cn(valueClass, "w-12", amber)}>{times(props.row.count)}</span>
    </>
  );
}

/** Commands the user had no right to run, each with what it was for. */
function DeniedCard(props: { rows: MongoDenied[]; count: number }) {
  return (
    <InspectorCard title="Denied commands" meta={formatNum(props.count)}>
      <ul class="px-2 pb-2">
        <For each={props.rows} keyed={(row) => row.name}>
          {(row) => (
            <li>
              <Show
                when={row().targets.length > 1}
                fallback={
                  <div class="flex items-baseline gap-2.5 py-1.5 pr-1.5 pl-6">
                    <DeniedLine row={row()} />
                  </div>
                }
              >
                <details class="disclosure group">
                  <summary
                    class={cn(
                      "flex cursor-pointer list-none items-baseline gap-2.5 rounded-md px-1.5 py-1.5 [&::-webkit-details-marker]:hidden",
                      hoverClass,
                    )}
                  >
                    <ChevronRight
                      class={cn(
                        "-mr-1 size-3 shrink-0 self-center transition-transform group-open:rotate-90",
                        muted,
                      )}
                      aria-hidden="true"
                    />
                    <DeniedLine row={row()} />
                  </summary>
                  <ul class="mb-1.5 ml-6 max-h-60 overflow-y-auto pr-1.5">
                    <For each={row().targets} keyed={false}>
                      {(place) => (
                        <li class="flex items-baseline gap-3 py-0.5">
                          <span
                            class="min-w-0 flex-1 truncate text-[12px] text-slate-600 dark:text-slate-300"
                            title={place().name}
                          >
                            {collectionLabel(place().name)}
                          </span>
                          <span class={cn("text-[11px] tabular-nums", muted)}>
                            {times(place().count)}
                          </span>
                        </li>
                      )}
                    </For>
                  </ul>
                </details>
              </Show>
            </li>
          )}
        </For>
      </ul>
    </InspectorCard>
  );
}

/** Collections and indexes the user made, removed or failed to. */
function ChangesCard(props: { rows: MongoChange[]; count: number }) {
  return (
    <InspectorCard title="Changes" meta={formatNum(props.count)}>
      <ul class="px-2 pb-2">
        <For each={props.rows} keyed={false}>
          {(row) => (
            <li class="px-1.5 py-1.5">
              <div class="flex items-baseline gap-2.5">
                <span class={command}>{row().name}</span>
                <Targets names={[row().target]} count={1} class={target} />
                <LastAt t={row().lastAt} />
                <span class={cn(valueClass, "w-12")}>{times(row().count)}</span>
              </div>
              <Show when={row().detail || row().failed > 0}>
                <p class="mt-0.5 flex items-baseline gap-2.5 text-[11px] leading-4 tabular-nums">
                  <span class={cn("min-w-0 truncate font-mono-data", muted)} title={row().detail}>
                    {row().detail}
                  </span>
                  <Show when={row().failed > 0}>
                    <span class={cn("shrink-0", rose)}>
                      {row().failed === row().count
                        ? "failed"
                        : `${formatNum(row().failed)} failed`}
                      {row().error && `: ${row().error}`}
                    </span>
                  </Show>
                </p>
              </Show>
            </li>
          )}
        </For>
      </ul>
    </InspectorCard>
  );
}

const findDriver = (index: number) => mongoState.result?.drivers[index];

/** The addresses and tools the user connected with. */
function OriginsCard(props: { rows: MongoOrigin[] }) {
  return (
    <InspectorCard title="Connected from" meta={formatNum(props.rows.length)}>
      <ul class="px-2 pb-2">
        <For each={props.rows} keyed={false}>
          {(row) => {
            const driver = () => findDriver(row().driver);
            const system = () => {
              const d = driver();
              return d
                ? [d.version.replaceAll("|", " + "), d.platform.replace(/, [LB]E$/, ""), d.os]
                    .filter(Boolean)
                    .join(" · ")
                : "";
            };
            return (
              <li>
                <button
                  type="button"
                  onClick={() => drill({ kind: "client", key: row().client })}
                  class={cn(rowClass, hoverClass)}
                >
                  <span class="flex items-baseline gap-2.5">
                    <span class="truncate text-[13px] font-medium text-slate-800 dark:text-slate-200">
                      {driver() ? toolLabel(driver()!) : "Unknown driver"}
                    </span>
                    <span class={cn("min-w-0 flex-1 truncate font-mono-data text-[12px]", muted)}>
                      {clientLabel(row().client)}
                    </span>
                    <LastAt t={row().lastAt} />
                  </span>
                  <Show when={system()}>
                    <span class={cn("truncate text-[11px] leading-4", muted)} title={system()}>
                      {system()}
                    </span>
                  </Show>
                  <span
                    class={cn("flex flex-wrap gap-x-2.5 text-[11px] leading-4 tabular-nums", muted)}
                  >
                    <Show when={row().queries > 0}>
                      <span>{plural(row().queries, "slow query", "slow queries")}</span>
                    </Show>
                    <Show when={row().logins > 0}>
                      <span>{plural(row().logins, "login")}</span>
                    </Show>
                    <Show when={row().failedLogins > 0}>
                      <span class={rose}>{plural(row().failedLogins, "failed login")}</span>
                    </Show>
                    <Show when={row().denied > 0}>
                      <span class={amber}>{formatNum(row().denied)} denied</span>
                    </Show>
                    <Show when={row().changes > 0}>
                      <span class="text-violet-700 dark:text-violet-300">
                        {plural(row().changes, "change")}
                      </span>
                    </Show>
                  </span>
                </button>
              </li>
            );
          }}
        </For>
      </ul>
    </InspectorCard>
  );
}

// Slow queries

function Queries(props: { detail: MongoDetail }) {
  const summary = () => props.detail.summary;
  const operations = createMemo(() => {
    const counts = new Map<string, number>();
    for (const { ops } of props.detail.activity?.touched ?? [])
      for (const { name, count } of ops) counts.set(name, (counts.get(name) ?? 0) + count);
    return [...counts].sort((a, b) => b[1] - a[1]);
  });
  return (
    <>
      <InspectorStats items={statsFor(summary())} />
      <MongoTimeline hourly={props.detail.hourly} daily={props.detail.daily} height={160} />
      <ShapesCard
        shapes={props.detail.shapes}
        count={props.detail.shapesCount}
        of={summary()}
        withCollection
      />
      <InspectorCard title="Operations" meta={formatNum(operations().length)}>
        <BreakdownList
          barClass={MODE_THEME.mongo.bar}
          rows={operations().map(([name, count]) => ({
            key: name,
            label: <OpTag op={name} />,
            share: count / Math.max(1, summary().count),
            value: formatNum(count),
            detail: share(count, summary().count),
          }))}
        />
      </InspectorCard>
      <DurationCard detail={props.detail} />
      <TimeSplit metrics={summary()} />
      <RunsCard operations={props.detail.operations} />
    </>
  );
}

// Activity log

const LOG_PAGE = 100;
const [pickedKind, setPickedKind] = createSignal<MongoLogKind>("all");
const [oldestFirst, setOldestFirst] = createSignal(false);
/** How far down the open user's log goes; another user starts at the first page. */
const [logDepth, setLogDepth] = createSignal<{ of: object | null; limit: number }>({
  of: null,
  limit: LOG_PAGE,
});
/** The run opened from the log, which coming back scrolls to. */
let left: { of: object; run: number } | null = null;

/** The kind picked stays from user to user; one who has none of it shows everything. */
function logKindOf(name: string): MongoLogKind {
  const user = findUser(name);
  const kind = pickedKind();
  if (!user || kind === "all") return "all";
  const { count: query, logins, failedLogins, denied, changes: change } = user;
  return { query, login: logins + failedLogins, denied, change }[kind] > 0 ? kind : "all";
}

function ActivityLog(props: { selection: { key: string } }) {
  const logKind = () => logKindOf(props.selection.key);
  const page = (offset: number, limit: number) =>
    fetchMongoUserLog({
      name: props.selection.key,
      kind: logKind(),
      oldestFirst: oldestFirst(),
      offset,
      limit,
    }).catch(() => null);
  const log = createMemo(() => {
    void mongoState.result;
    const depth = untrack(logDepth);
    return page(0, depth.of === props.selection ? depth.limit : LOG_PAGE);
  });
  /** The pages added to a log, so that showing more neither asks for nor draws the others again. */
  const [more, setMore] = createSignal<{ to: MongoUserLog | null; entries: MongoLogEntry[] }>({
    to: null,
    entries: [],
  });
  const entriesOf = (first: MongoUserLog) =>
    more().to === first ? [...first.entries, ...more().entries] : first.entries;
  const showMore = async (first: MongoUserLog) => {
    const { selection } = props;
    const shown = entriesOf(first).length;
    const next = await page(shown, LOG_PAGE);
    // Another answer or a second click may have come first.
    if (!next || entriesOf(first).length !== shown) return;
    setMore({
      to: first,
      entries: [...entriesOf(first).slice(first.entries.length), ...next.entries],
    });
    setLogDepth({ of: selection, limit: shown + LOG_PAGE });
  };
  const pick = (kind: MongoLogKind) => {
    setLogDepth({ of: null, limit: LOG_PAGE });
    setPickedKind(kind);
  };
  const open = (entry: MongoLogEntry & { kind: "query" }) => {
    left = { of: props.selection, run: entry.run.row };
    drill({ kind: "operation", key: String(entry.run.row), operation: entry.run });
  };
  const arrive = (entry: MongoLogEntry, row: HTMLElement) => {
    if (entry.kind !== "query" || left?.of !== props.selection || left.run !== entry.run.row)
      return;
    left = null;
    requestAnimationFrame(() => row.scrollIntoView({ block: "center" }));
  };
  return (
    <Pages of={log} empty={NO_ACTIVITY}>
      {(l) => {
        const chips = () => {
          const { queries, logins, failedLogins, denied, changes } = l();
          const all = queries + logins + failedLogins + denied + changes;
          return (
            [
              { kind: "all", label: "All", count: all },
              { kind: "query", label: "Queries", count: queries },
              { kind: "login", label: "Logins", count: logins + failedLogins },
              { kind: "denied", label: "Denied", count: denied },
              { kind: "change", label: "Changes", count: changes },
            ] satisfies { kind: MongoLogKind; label: string; count: number }[]
          ).filter(({ kind, count }) => count > 0 || kind === logKind());
        };
        const entries = createMemo(() => entriesOf(l()));
        const days = createMemo(() => {
          const groups: { day: number; entries: MongoLogEntry[] }[] = [];
          for (const entry of entries()) {
            const day = Math.floor(entry.at / DAY_MS);
            const group = groups.at(-1);
            if (group?.day === day) group.entries.push(entry);
            else groups.push({ day, entries: [entry] });
          }
          return groups;
        });
        return (
          <>
            <div class="flex flex-wrap items-center gap-1">
              <For each={chips()} keyed={(chip) => chip.kind}>
                {(chip) => (
                  <ToggleChip
                    mode="mongo"
                    label={chip().label}
                    count={chip().count}
                    active={logKind() === chip().kind}
                    onClick={() => pick(logKind() === chip().kind ? "all" : chip().kind)}
                  />
                )}
              </For>
              <button
                type="button"
                title={oldestFirst() ? "Oldest first" : "Newest first"}
                onClick={() => {
                  setLogDepth({ of: null, limit: LOG_PAGE });
                  setOldestFirst((on) => !on);
                }}
                class={cn(ghostButtonClass, "ml-auto h-7 gap-1 px-2 text-xs")}
              >
                <ArrowDown
                  class={cn("size-3.5 transition-transform", oldestFirst() && "rotate-180")}
                  aria-hidden="true"
                />
                {oldestFirst() ? "Oldest" : "Newest"}
              </button>
            </div>
            <Show when={entries().length > 0} fallback={<Note text={NO_ACTIVITY} />}>
              <section class={inspectorCardClass} data-testid="mongo-user-log">
                <For each={days()} keyed={false}>
                  {(group) => (
                    <div class="border-t border-slate-100 first:border-t-0 dark:border-slate-800">
                      <h3 class="px-3.5 pt-2.5 pb-1 text-xs font-semibold text-slate-900 dark:text-slate-100">
                        {group().day > 0 ? formatLongDay(group().day * DAY_MS) : "No time"}
                      </h3>
                      <ol class="px-2 pb-1.5">
                        <For each={group().entries} keyed={false}>
                          {(entry) => (
                            <LogEntry
                              entry={entry()}
                              user={findUser(props.selection.key)}
                              onOpen={open}
                              ref={(row) => arrive(entry(), row)}
                            />
                          )}
                        </For>
                      </ol>
                    </div>
                  )}
                </For>
                <Show when={entries().length < l().total}>
                  <MoreButton onClick={() => void showMore(l())}>
                    Show more
                    <span class={cn("font-normal tabular-nums", muted)}>
                      {formatNum(entries().length)} of {formatNum(l().total)}
                    </span>
                  </MoreButton>
                </Show>
              </section>
            </Show>
          </>
        );
      }}
    </Pages>
  );
}

/** One step: its time, a mark on the rail in its kind's colour, what it was and how it went. */
function LogEntry(props: {
  entry: MongoLogEntry;
  user: MongoUser | undefined;
  onOpen: (entry: MongoLogEntry & { kind: "query" }) => void;
  ref: (row: HTMLElement) => void;
}) {
  const e = () => props.entry;
  const query = () => {
    const entry = props.entry;
    return entry.kind === "query" ? entry : undefined;
  };
  const action = () => {
    const entry = props.entry;
    return entry.kind === "query" ? undefined : entry;
  };
  const body = () => (
    <>
      <span
        class={cn(
          "shrink-0 text-right font-mono-data text-[12px] leading-5",
          preferencesState.clock === "24" ? "w-15" : "w-21",
          muted,
        )}
      >
        {e().at > 0 ? formatClock(e().at) : "—"}
      </span>
      <span class="relative w-2 shrink-0 self-stretch" aria-hidden="true">
        <span class="absolute -top-1.5 -bottom-1.5 left-[3.5px] w-px bg-slate-200 dark:bg-slate-700" />
        <span
          class="absolute top-1.5 size-2 rounded-full ring-2 ring-white dark:ring-slate-900"
          style={{ background: activityColors()[e().kind] }}
        />
      </span>
      <span class="flex min-w-0 flex-1 flex-col">
        <span class="flex min-h-5 items-center gap-2">
          <Show when={query()}>{(entry) => <QueryLine entry={entry()} />}</Show>
          <Show when={action()}>{(entry) => <ActionLine entry={entry()} />}</Show>
        </span>
        <Show when={note(e(), props.user)}>
          {(text) => (
            <span class={cn("truncate text-[11px] leading-4 tabular-nums", muted)}>{text()}</span>
          )}
        </Show>
      </span>
    </>
  );
  const line = "flex w-full gap-2.5 rounded-md px-1.5 py-1.5 text-left";
  return (
    <li ref={(row) => props.ref(row)}>
      <Show when={query()} fallback={<div class={line}>{body()}</div>}>
        {(entry) => (
          <button type="button" onClick={() => props.onOpen(entry())} class={cn(line, hoverClass)}>
            {body()}
          </button>
        )}
      </Show>
    </li>
  );
}

const placeClass = "truncate text-[13px] font-medium text-slate-800 dark:text-slate-200";

function Times(props: { count: number }) {
  return (
    <Show when={props.count > 1}>
      <span class={cn("shrink-0 text-[12px] tabular-nums", muted)}>{times(props.count)}</span>
    </Show>
  );
}

function QueryLine(props: { entry: MongoLogEntry & { kind: "query" } }) {
  return (
    <>
      <OpTag op={props.entry.run.op} />
      <span class={placeClass} title={props.entry.run.ns}>
        {collectionLabel(props.entry.run.ns)}
      </span>
      <Times count={props.entry.count} />
      <span class={cn(valueClass, "ml-auto")}>
        {props.entry.count > 1 && <span class={cn("font-sans font-normal", muted)}>up to </span>}
        {formatMs(props.entry.run.durationMs)}
      </span>
    </>
  );
}

const OUTCOMES = { login: "", failedLogin: "Failed", denied: "Denied", change: "" };

function ActionLine(props: { entry: Exclude<MongoLogEntry, { kind: "query" }> }) {
  const e = () => props.entry;
  const isLogin = () => e().kind === "login" || e().kind === "failedLogin";
  return (
    <>
      <Show
        when={isLogin()}
        fallback={
          <>
            <Tag tone="slate" class="font-mono-data">
              {e().name}
            </Tag>
            <Targets
              names={e().targetCount > 0 ? e().targets : [e().target]}
              count={e().targetCount}
              class={placeClass}
            />
          </>
        }
      >
        <span class={placeClass}>Login</span>
      </Show>
      <Times count={e().count} />
      <span
        class={cn("ml-auto shrink-0 text-[12px] font-medium", e().kind === "denied" ? amber : rose)}
      >
        {e().error ? "Failed" : OUTCOMES[e().kind]}
      </span>
    </>
  );
}

/** The second line of a step: details, how long a burst took, and where it came from. */
function note(entry: MongoLogEntry, user: MongoUser | undefined): string {
  const driver = findDriver(entry.driver);
  const parts: string[] = [];
  if (entry.kind === "query")
    parts.push(
      `${formatCompact(entry.run.docs)} read`,
      `${formatCompact(entry.run.returned)} returned`,
    );
  else parts.push(entry.kind === "failedLogin" ? entry.name : entry.error, entry.detail);
  if (entry.until - entry.at >= 1000) parts.push(`over ${formatDuration(entry.until - entry.at)}`);
  // Only what tells this step from the user's others.
  if (user && userTools(user).length > 1 && driver) parts.push(toolLabel(driver));
  if (user && user.clientCount > 1) parts.push(clientLabel(entry.client));
  return parts.filter(Boolean).join(" · ");
}
