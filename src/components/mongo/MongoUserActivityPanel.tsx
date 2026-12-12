import { createMemo, createSignal, For, Show, type Accessor } from "solid-js";
import AlertTriangle from "@lucide/solid/icons/triangle-exclamation-point";
import ArrowRight from "@lucide/solid/icons/arrow-right";
import CheckCircle2 from "@lucide/solid/icons/circle-check";
import Clock from "@lucide/solid/icons/clock";
import ExternalLink from "@lucide/solid/icons/external-link";
import Flame from "@lucide/solid/icons/flame";
import Globe from "@lucide/solid/icons/globe";
import RotateCcw from "@lucide/solid/icons/rotate-ccw";
import Search from "@lucide/solid/icons/search";
import ShieldAlert from "@lucide/solid/icons/shield-exclamation-point";
import Terminal from "@lucide/solid/icons/terminal";
import User from "@lucide/solid/icons/user";
import X from "@lucide/solid/icons/x";
import { mongoState, mongoStore } from "../../store/mongoStore";
import { reaggregateMongo, resetMongoFilters } from "../../hooks/useMongoParserWorker";
import { countActiveMongoFilters, type MongoUserActivity } from "../../mongo/types";
import { cn } from "../../utils/cn";
import {
  formatCompact,
  formatDateTime,
  formatDuration,
  formatMs,
  formatNum,
  formatRatio,
} from "../../utils/format";

const { setActiveUserDetail, setActiveView, setCollectionFilter, setUserFilter } =
  mongoStore.getState();

const NO_USERS: MongoUserActivity[] = [];

function filterToUser(userName: string) {
  const current = mongoStore.getState().filters.userFilter;
  setUserFilter(current === userName ? "all" : userName);
  void reaggregateMongo();
}

function jumpToUserQueries(userName: string) {
  setUserFilter(userName);
  setActiveView("slow_queries");
  void reaggregateMongo();
}

function filterToCollection(ns: string) {
  setCollectionFilter(ns);
  void reaggregateMongo();
}

export function MongoUserActivityPanel() {
  const users = () => mongoState.result?.users ?? NO_USERS;
  const currentFilterUser = () => mongoState.filters.userFilter;
  const activeFilterCount = () => countActiveMongoFilters(mongoState.filters);
  const [search, setSearch] = createSignal("");

  const filteredUsers = createMemo(() => {
    const q = search().trim().toLowerCase();
    if (!q) return users();
    return users().filter(
      (u) =>
        u.userName.toLowerCase().includes(q) ||
        u.appName.toLowerCase().includes(q) ||
        u.authDb.toLowerCase().includes(q) ||
        u.clientIps.some((ip) => ip.includes(q)),
    );
  });

  const tiles = createMemo(() => {
    const list = users();
    const connections = mongoState.result?.connections;
    const authFail = connections?.authFailed ?? list.reduce((acc, u) => acc + u.authFailCount, 0);
    let topUser: MongoUserActivity | undefined;
    for (const u of list)
      if (u.userName !== "system" && (!topUser || u.slowQueryCount > topUser.slowQueryCount))
        topUser = u;
    return [
      {
        label: "Identified users",
        value: formatNum(list.filter((u) => u.userName !== "system").length),
        detail: `${formatNum(list.length)} total incl. system`,
        tone: "",
      },
      {
        label: "Authenticated sessions",
        value: formatNum(
          connections?.authSuccess ?? list.reduce((acc, u) => acc + u.authSuccessCount, 0),
        ),
        detail: "successful logins",
        tone: "",
      },
      {
        label: "Auth failures",
        value: formatNum(authFail),
        detail: authFail > 0 ? "failed authentication attempts" : "none",
        tone: authFail > 0 ? "text-rose-600 dark:text-rose-400" : "",
      },
      {
        label: "Top querying user",
        value: topUser?.userName ?? "None",
        detail: `${formatNum(topUser?.slowQueryCount ?? 0)} queries`,
        tone: "",
      },
    ];
  });

  return (
    <div class="flex flex-col gap-3">
      <div class="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-slate-200 bg-slate-200 sm:grid-cols-4 dark:border-slate-800 dark:bg-slate-800">
        <For each={tiles()}>
          {(item) => (
            <div class="flex min-w-0 flex-col bg-white px-3.5 py-2.5 dark:bg-slate-900">
              <div class="text-xs font-medium text-slate-500 dark:text-slate-400">{item.label}</div>
              <div
                class={cn(
                  "mt-1 truncate font-mono-data text-lg font-semibold tabular-nums text-slate-900 dark:text-slate-100",
                  item.tone,
                )}
                title={item.value}
              >
                {item.value}
              </div>
              <div class="mt-0.5 truncate text-xs text-slate-500 dark:text-slate-400">
                {item.detail}
              </div>
            </div>
          )}
        </For>
      </div>

      <div class="flex flex-col gap-3 lg:flex-row">
        <div
          class={cn(
            "flex min-w-0 flex-col rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900",
            mongoState.activeUserDetail ? "lg:w-7/12" : "w-full",
          )}
        >
          <div class="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 p-3.5 dark:border-slate-800">
            <div class="flex items-center gap-2">
              <User class="size-4 text-emerald-600 dark:text-emerald-400" />
              <h2 class="text-sm font-semibold text-slate-900 dark:text-slate-100">Users</h2>
              <span class="text-xs text-slate-500 tabular-nums dark:text-slate-400">
                {formatNum(users().length)}
              </span>
              <span class="hidden text-xs text-slate-500 sm:inline dark:text-slate-400">
                · select a user for their collections and auth history
              </span>
            </div>

            <div class="flex flex-wrap items-center gap-2">
              <Show when={currentFilterUser() !== "all"}>
                <div class="flex items-center gap-1.5 rounded-lg border border-emerald-200 bg-emerald-50/80 px-2 py-1 text-xs font-medium text-emerald-800 dark:border-emerald-800/60 dark:bg-emerald-950/40 dark:text-emerald-300">
                  <span>
                    User: <strong>{currentFilterUser()}</strong>
                  </span>
                  <button
                    type="button"
                    onClick={() => filterToUser(currentFilterUser())}
                    title="Remove user filter"
                    class="hover:text-emerald-950 dark:hover:text-emerald-100"
                  >
                    <X class="size-3" />
                  </button>
                </div>
              </Show>

              <Show when={activeFilterCount() > 0}>
                <button
                  type="button"
                  data-testid="mongo-user-reset-filters"
                  onClick={() => void resetMongoFilters()}
                  class="flex items-center gap-1 rounded-lg border border-rose-200 bg-rose-50 px-2 py-1 text-xs font-semibold text-rose-700 hover:bg-rose-100 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-300 dark:hover:bg-rose-900/60"
                  title="Reset all MongoDB filters"
                >
                  <RotateCcw class="size-3" />
                  <span>Reset filters ({activeFilterCount()})</span>
                </button>
              </Show>

              <div class="relative min-w-[200px]">
                <Search class="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-slate-400" />
                <input
                  type="text"
                  value={search()}
                  onInput={(e) => setSearch(e.currentTarget.value)}
                  placeholder="Filter users, IPs, apps..."
                  class="w-full rounded-lg border border-slate-200 bg-slate-50/50 py-1 pl-8 pr-7 text-xs text-slate-900 placeholder:text-slate-400 focus:border-emerald-500 focus:bg-white focus:outline-hidden dark:border-slate-700 dark:bg-slate-800/60 dark:text-slate-100 dark:placeholder:text-slate-500 dark:focus:bg-slate-900"
                />
                <Show when={search()}>
                  <button
                    type="button"
                    onClick={() => setSearch("")}
                    class="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
                  >
                    <X class="size-3" />
                  </button>
                </Show>
              </div>
            </div>
          </div>

          <div class="overflow-x-auto">
            <table class="w-full border-collapse text-left text-xs">
              <thead>
                <tr class="border-b border-slate-100 bg-slate-50/60 font-semibold text-slate-600 dark:border-slate-800 dark:bg-slate-800/50 dark:text-slate-300">
                  <th class="py-2.5 pl-4 pr-3">User &amp; client</th>
                  <th class="px-3 py-2.5 text-right">Queries</th>
                  <th class="px-3 py-2.5 text-right">Collection scans</th>
                  <th class="px-3 py-2.5 text-right">Total time</th>
                  {/* The detail card shows avg and p95, so the column gives way when it is open. */}
                  <th class={cn("px-3 py-2.5 text-right", mongoState.activeUserDetail && "hidden")}>
                    Avg (p95)
                  </th>
                  <th class="px-3 py-2.5 text-right">Auth</th>
                  <th class="py-2.5 pl-3 pr-4 text-right">
                    <span class="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody class="divide-y divide-slate-100 dark:divide-slate-800/60">
                <For
                  each={filteredUsers()}
                  fallback={
                    <tr>
                      <td colspan={7} class="py-8 text-center text-slate-400">
                        <div>No matching user activities found.</div>
                        <Show when={search() || activeFilterCount() > 0}>
                          <button
                            type="button"
                            onClick={() => {
                              setSearch("");
                              void resetMongoFilters();
                            }}
                            class="mt-2 inline-flex items-center gap-1 text-xs font-semibold text-rose-600 hover:underline dark:text-rose-400"
                          >
                            <RotateCcw class="size-3" />
                            <span>Reset all filters</span>
                          </button>
                        </Show>
                      </td>
                    </tr>
                  }
                >
                  {(u) => <UserRow u={u} />}
                </For>
              </tbody>
            </table>
          </div>
        </div>

        <Show when={mongoState.activeUserDetail}>{(user) => <UserDetail user={user} />}</Show>
      </div>
    </div>
  );
}

function UserRow(props: { u: MongoUserActivity }) {
  const u = props.u;
  const isSelected = () => mongoState.activeUserDetail?.userName === u.userName;
  const isFilterActive = () => mongoState.filters.userFilter === u.userName;
  const isSystem = u.userName === "system";
  return (
    <tr
      onClick={() => setActiveUserDetail(u)}
      class={cn(
        "cursor-pointer transition-colors hover:bg-slate-50/80 dark:hover:bg-slate-800/50",
        isSelected() && "bg-emerald-50/40 dark:bg-emerald-950/20",
        isFilterActive() && "ring-1 ring-inset ring-emerald-500/50",
      )}
    >
      <td class="py-2.5 pl-4 pr-3">
        <div class="flex items-start gap-2">
          <div
            class={cn(
              "mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-bold",
              isSystem
                ? "bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400"
                : "bg-emerald-100 text-emerald-800 dark:bg-emerald-900/60 dark:text-emerald-300",
            )}
          >
            {u.userName.charAt(0).toUpperCase()}
          </div>
          <div class="min-w-0">
            <div class="flex items-center gap-1.5">
              <span class="font-semibold text-slate-900 dark:text-slate-100">{u.userName}</span>
              <Show when={isFilterActive()}>
                <span class="rounded bg-emerald-100 px-1 py-0.2 text-[9px] font-bold text-emerald-800 dark:bg-emerald-900/60 dark:text-emerald-300">
                  FILTERED
                </span>
              </Show>
              <Show when={u.authDb}>
                <span class="rounded bg-slate-100 px-1 py-0.2 text-[9px] text-slate-600 dark:bg-slate-800 dark:text-slate-400">
                  @{u.authDb}
                </span>
              </Show>
            </div>
            <div class="flex flex-wrap items-center gap-x-2 text-[11px] text-slate-400">
              <Show when={u.appName}>
                <span class="max-w-[120px] truncate">{u.appName}</span>
              </Show>
              <Show when={u.clientIps.length > 0}>
                <span class="max-w-[130px] truncate font-mono text-[10px]">
                  {u.clientIps.join(", ")}
                </span>
              </Show>
            </div>
          </div>
        </div>
      </td>

      <td class="px-3 py-2.5 text-right font-medium text-slate-900 dark:text-slate-100">
        {formatNum(u.slowQueryCount)}
      </td>

      <td class="px-3 py-2.5 text-right">
        <Show when={u.collscanCount > 0} fallback={<span class="text-slate-400">0</span>}>
          <span class="inline-flex items-center gap-0.5 rounded bg-amber-50 px-1.5 py-0.5 font-semibold text-amber-700 dark:bg-amber-950/50 dark:text-amber-400">
            <Flame class="size-2.5 text-amber-500" />
            {formatNum(u.collscanCount)}
          </span>
        </Show>
      </td>

      <td class="whitespace-nowrap px-3 py-2.5 text-right font-mono-data text-slate-700 dark:text-slate-300">
        {formatDuration(u.totalDurationMs)}
      </td>

      <td
        class={cn(
          "whitespace-nowrap px-3 py-2.5 text-right text-[11px] text-slate-600 dark:text-slate-400",
          mongoState.activeUserDetail && "hidden",
        )}
      >
        <span>{formatMs(u.avgDurationMs)}</span>{" "}
        <span class="text-slate-400">({formatMs(u.p95DurationMs)})</span>
      </td>

      <td class="px-3 py-2.5 text-right">
        <Show
          when={u.authFailCount > 0}
          fallback={
            <Show when={u.authSuccessCount > 0} fallback={<span class="text-slate-400">-</span>}>
              <span class="inline-flex items-center gap-1 rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-400">
                <CheckCircle2 class="size-2.5" />
                {formatNum(u.authSuccessCount)} ok
              </span>
            </Show>
          }
        >
          <span class="inline-flex items-center gap-1 rounded bg-rose-50 px-1.5 py-0.5 text-[10px] font-bold text-rose-700 dark:bg-rose-950/50 dark:text-rose-400">
            <AlertTriangle class="size-2.5" />
            {formatNum(u.authFailCount)} failed
          </span>
        </Show>
      </td>

      <td class="py-2.5 pl-3 pr-4 text-right" onClick={(e) => e.stopPropagation()}>
        <div class="flex items-center justify-end gap-1">
          <button
            type="button"
            onClick={() => filterToUser(u.userName)}
            title={isFilterActive() ? "Clear user filter" : `Filter entire view to ${u.userName}`}
            class={cn(
              "rounded px-2 py-1 text-[11px] font-medium transition-colors",
              isFilterActive()
                ? "bg-emerald-600 text-white dark:bg-emerald-500 dark:text-slate-950"
                : "bg-slate-100 text-slate-600 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700",
            )}
          >
            {isFilterActive() ? "Active" : "Filter"}
          </button>
          <button
            type="button"
            onClick={() => setActiveUserDetail(u)}
            title="Inspect details"
            class="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
          >
            <ArrowRight class="size-3.5" />
          </button>
        </div>
      </td>
    </tr>
  );
}

function UserDetail(props: { user: Accessor<MongoUserActivity> }) {
  const d = props.user;
  const isFiltered = () => mongoState.filters.userFilter === d().userName;
  const operations = createMemo(() => {
    const total = d().slowQueryCount;
    return Object.entries(d().operations).map(([name, count]) => ({
      name,
      count,
      pct: total > 0 ? Math.round((count / total) * 100) : 0,
    }));
  });
  return (
    <div class="flex min-w-0 flex-col self-start rounded-xl border border-slate-200 bg-white p-3 lg:sticky lg:top-40 lg:w-5/12 dark:border-slate-800 dark:bg-slate-900">
      <div class="flex items-start justify-between border-b border-slate-100 pb-3 dark:border-slate-800">
        <div class="flex items-center gap-2.5">
          <div class="flex size-9 items-center justify-center rounded-xl bg-emerald-600 text-sm font-bold text-white shadow-xs">
            {d().userName.charAt(0).toUpperCase()}
          </div>
          <div>
            <h3 class="text-base font-bold text-slate-900 dark:text-slate-100">{d().userName}</h3>
            <div class="flex flex-wrap items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400">
              <Show when={d().authDb}>
                <span class="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium dark:bg-slate-800">
                  DB: {d().authDb}
                </span>
              </Show>
              <Show when={d().appName}>
                <span class="flex items-center gap-1 text-[11px]">
                  <Terminal class="size-3" />
                  {d().appName}
                </span>
              </Show>
            </div>
          </div>
        </div>

        <div class="flex items-center gap-1">
          <button
            type="button"
            onClick={() => filterToUser(d().userName)}
            class={cn(
              "flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-semibold transition-colors",
              isFiltered()
                ? "bg-emerald-600 text-white"
                : "bg-emerald-50 text-emerald-700 hover:bg-emerald-100 dark:bg-emerald-950/60 dark:text-emerald-300",
            )}
          >
            {isFiltered() ? "Filtered" : "Filter to user"}
          </button>
          <button
            type="button"
            onClick={() => setActiveUserDetail(null)}
            aria-label="Close user details"
            class="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600 dark:hover:bg-slate-800"
          >
            <X class="size-4" />
          </button>
        </div>
      </div>

      <div class="grid grid-cols-2 gap-2.5 py-3 text-xs sm:grid-cols-4">
        <div class="rounded-lg bg-slate-50 p-2.5 dark:bg-slate-800/50">
          <div class="text-[11px] text-slate-500 dark:text-slate-400">Time in database</div>
          <div class="text-sm font-bold text-slate-900 dark:text-slate-100">
            {formatDuration(d().totalDurationMs)}
          </div>
          <div class="text-[10px] text-slate-400">Avg {formatMs(d().avgDurationMs)}</div>
        </div>

        <div class="rounded-lg bg-slate-50 p-2.5 dark:bg-slate-800/50">
          <div class="text-[11px] text-slate-500 dark:text-slate-400">Slow queries</div>
          <div class="text-sm font-bold text-slate-900 dark:text-slate-100">
            {formatNum(d().slowQueryCount)}
          </div>
          <div class="text-[10px] text-slate-400">p95 {formatMs(d().p95DurationMs)}</div>
        </div>

        <div class="rounded-lg bg-slate-50 p-2.5 dark:bg-slate-800/50">
          <div class="text-[11px] text-slate-500 dark:text-slate-400">Collection scans</div>
          <div class="text-sm font-bold text-amber-600 dark:text-amber-400">
            {formatNum(d().collscanCount)}
          </div>
          <div class="text-[10px] text-slate-400">
            {d().slowQueryCount > 0
              ? `${Math.round((d().collscanCount / d().slowQueryCount) * 100)}% unindexed`
              : "0%"}
          </div>
        </div>

        <div class="rounded-lg bg-slate-50 p-2.5 dark:bg-slate-800/50">
          <div class="text-[11px] text-slate-500 dark:text-slate-400">Scan ratio</div>
          <div class="text-sm font-bold text-slate-900 dark:text-slate-100">
            {formatRatio(d().scanRatio)}
          </div>
          <div class="text-[10px] text-slate-400">
            {formatCompact(d().totalDocsExamined)} docs examined
          </div>
        </div>
      </div>

      <div class="space-y-1.5 rounded-lg border border-slate-100 bg-slate-50/50 p-3 text-xs dark:border-slate-800 dark:bg-slate-800/30">
        <div class="flex items-center justify-between">
          <span class="flex items-center gap-1 text-slate-500 dark:text-slate-400">
            <Globe class="size-3" /> Client IPs
          </span>
          <span class="font-mono text-slate-800 dark:text-slate-200">
            {d().clientIps.join(", ") || "Unknown"}
          </span>
        </div>

        <Show when={d().firstActive}>
          <div class="flex items-center justify-between">
            <span class="flex items-center gap-1 text-slate-500 dark:text-slate-400">
              <Clock class="size-3" /> First seen
            </span>
            <span class="font-mono text-slate-800 dark:text-slate-200" title={d().firstActive}>
              {formatDateTime(d().firstActive)}
            </span>
          </div>
        </Show>

        <Show when={d().lastActive}>
          <div class="flex items-center justify-between">
            <span class="flex items-center gap-1 text-slate-500 dark:text-slate-400">
              <Clock class="size-3" /> Last seen
            </span>
            <span class="font-mono text-slate-800 dark:text-slate-200" title={d().lastActive}>
              {formatDateTime(d().lastActive)}
            </span>
          </div>
        </Show>

        <div class="flex items-center justify-between">
          <span class="flex items-center gap-1 text-slate-500 dark:text-slate-400">
            <ShieldAlert class="size-3" /> Authentication
          </span>
          <span class="text-slate-800 dark:text-slate-200">
            <span class="font-semibold text-emerald-600">
              {formatNum(d().authSuccessCount)} succeeded
            </span>
            <Show when={d().authFailCount > 0}>
              <span class="ml-2 font-bold text-rose-600">
                · {formatNum(d().authFailCount)} failed
              </span>
            </Show>
          </span>
        </div>
      </div>

      <div class="mt-3">
        <h4 class="mb-2 text-xs font-medium text-slate-500 dark:text-slate-400">Operations</h4>
        <div class="grid grid-cols-2 gap-2 text-xs">
          <For each={operations()}>
            {(op) => (
              <div class="flex items-center justify-between rounded-lg border border-slate-100 bg-white p-2 dark:border-slate-800 dark:bg-slate-800/40">
                <span class="font-semibold text-slate-800 dark:text-slate-200">{op.name}</span>
                <span class="text-slate-500 dark:text-slate-400">
                  {formatNum(op.count)} <span class="text-[10px]">({op.pct}%)</span>
                </span>
              </div>
            )}
          </For>
        </div>
      </div>

      <div class="mt-3 flex-1 overflow-hidden">
        <div class="mb-2 flex items-center justify-between">
          <h4 class="text-xs font-medium text-slate-500 dark:text-slate-400">
            Collections ({d().topCollections.length})
          </h4>
        </div>

        <div class="max-h-[220px] overflow-y-auto rounded-lg border border-slate-100 dark:border-slate-800">
          <table class="w-full text-left text-xs">
            <thead class="bg-slate-50/70 text-[10px] font-semibold text-slate-500 dark:bg-slate-800/60">
              <tr>
                <th class="py-1.5 pl-2.5 pr-2">Collection</th>
                <th class="px-2 py-1.5 text-right">Queries</th>
                <th class="px-2 py-1.5 text-right">Time</th>
                <th class="px-2 py-1.5 text-right">Scans</th>
                <th class="py-1.5 pl-2 pr-2.5 text-right">
                  <span class="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody class="divide-y divide-slate-100 dark:divide-slate-800/40">
              <For each={d().topCollections}>
                {(c) => (
                  <tr class="hover:bg-slate-50/60 dark:hover:bg-slate-800/40">
                    <td class="py-1.5 pl-2.5 pr-2 font-mono text-[11px] text-slate-800 dark:text-slate-200">
                      {c.ns}
                    </td>
                    <td class="px-2 py-1.5 text-right font-medium text-slate-900 dark:text-slate-100">
                      {c.count}
                    </td>
                    <td class="px-2 py-1.5 text-right text-slate-600 dark:text-slate-400">
                      {formatDuration(c.totalDurationMs)}
                    </td>
                    <td class="px-2 py-1.5 text-right">
                      <Show
                        when={c.collscanCount > 0}
                        fallback={<span class="text-slate-400">0</span>}
                      >
                        <span class="font-semibold text-amber-600 dark:text-amber-400">
                          {c.collscanCount}
                        </span>
                      </Show>
                    </td>
                    <td class="py-1.5 pl-2 pr-2.5 text-right">
                      <button
                        type="button"
                        onClick={() => filterToCollection(c.ns)}
                        class="text-[10px] text-emerald-600 hover:underline dark:text-emerald-400"
                      >
                        Filter
                      </button>
                    </td>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
        </div>
      </div>

      <div class="mt-3 flex items-center justify-between border-t border-slate-100 pt-3 dark:border-slate-800">
        <button
          type="button"
          onClick={() => jumpToUserQueries(d().userName)}
          class="flex items-center gap-1.5 text-xs font-semibold text-emerald-600 hover:text-emerald-700 dark:text-emerald-400 dark:hover:text-emerald-300"
        >
          <span>Show their {formatNum(d().slowQueryCount)} queries in the slow query log</span>
          <ExternalLink class="size-3.5" />
        </button>
      </div>
    </div>
  );
}
