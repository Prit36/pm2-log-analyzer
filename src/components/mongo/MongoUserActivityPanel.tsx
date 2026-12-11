import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Clock,
  ExternalLink,
  Flame,
  Globe,
  RotateCcw,
  Search,
  ShieldAlert,
  Terminal,
  User,
  X,
} from "lucide-react";
import { useMemo, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { useMongoStore } from "../../store/mongoStore";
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
  useMongoStore.getState();

export function MongoUserActivityPanel() {
  const { users, activeUserDetail, currentFilterUser, connections, filters } = useMongoStore(
    useShallow((s) => ({
      users: s.result?.users ?? [],
      activeUserDetail: s.activeUserDetail,
      currentFilterUser: s.filters.userFilter,
      connections: s.result?.connections,
      filters: s.filters,
    })),
  );

  const [search, setSearch] = useState("");
  const activeFilterCount = countActiveMongoFilters(filters);

  const filteredUsers = useMemo(() => {
    if (!search.trim()) return users;
    const q = search.toLowerCase();
    return users.filter(
      (u) =>
        u.userName.toLowerCase().includes(q) ||
        u.appName.toLowerCase().includes(q) ||
        u.authDb.toLowerCase().includes(q) ||
        u.clientIps.some((ip) => ip.includes(q)),
    );
  }, [users, search]);

  const kpis = useMemo(() => {
    const totalUsers = users.length;
    const namedUsers = users.filter((u) => u.userName !== "system").length;
    const totalAuthSuccess =
      connections?.authSuccess ?? users.reduce((acc, u) => acc + u.authSuccessCount, 0);
    const totalAuthFail =
      connections?.authFailed ?? users.reduce((acc, u) => acc + u.authFailCount, 0);
    const totalUserQueries = users.reduce((acc, u) => acc + u.slowQueryCount, 0);
    const topUser = [...users]
      .filter((u) => u.userName !== "system")
      .sort((a, b) => b.slowQueryCount - a.slowQueryCount)[0];

    return {
      totalUsers,
      namedUsers,
      totalAuthSuccess,
      totalAuthFail,
      totalUserQueries,
      topUserName: topUser?.userName ?? "None",
      topUserQueries: topUser?.slowQueryCount ?? 0,
    };
  }, [users, connections]);

  const handleSelectUser = (user: MongoUserActivity) => {
    setActiveUserDetail(user);
  };

  const handleFilterToUser = (userName: string) => {
    const nextUser = currentFilterUser === userName ? "all" : userName;
    setUserFilter(nextUser);
    void reaggregateMongo();
  };

  const handleJumpToUserQueries = (userName: string) => {
    setUserFilter(userName);
    setActiveView("slow_queries");
    void reaggregateMongo();
  };

  const handleFilterToCollection = (collNs: string) => {
    setCollectionFilter(collNs);
    void reaggregateMongo();
  };

  return (
    <div className="flex flex-col gap-3">
      {/* Top Stats */}
      <div className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-slate-200 bg-slate-200 sm:grid-cols-4 dark:border-slate-800 dark:bg-slate-800">
        {[
          {
            label: "Identified users",
            value: formatNum(kpis.namedUsers),
            detail: `${formatNum(kpis.totalUsers)} total incl. system`,
          },
          {
            label: "Authenticated sessions",
            value: formatNum(kpis.totalAuthSuccess),
            detail: "successful logins",
          },
          {
            label: "Auth failures",
            value: formatNum(kpis.totalAuthFail),
            detail: kpis.totalAuthFail > 0 ? "failed authentication attempts" : "none",
            tone: kpis.totalAuthFail > 0 ? "text-rose-600 dark:text-rose-400" : "",
          },
          {
            label: "Top querying user",
            value: kpis.topUserName,
            detail: `${formatNum(kpis.topUserQueries)} queries`,
          },
        ].map((item) => (
          <div
            key={item.label}
            className="flex min-w-0 flex-col bg-white px-3.5 py-2.5 dark:bg-slate-900"
          >
            <div className="text-xs font-medium text-slate-500 dark:text-slate-400">
              {item.label}
            </div>
            <div
              className={cn(
                "mt-1 truncate font-mono-data text-lg font-semibold tabular-nums text-slate-900 dark:text-slate-100",
                item.tone,
              )}
              title={item.value}
            >
              {item.value}
            </div>
            <div className="mt-0.5 truncate text-xs text-slate-500 dark:text-slate-400">
              {item.detail}
            </div>
          </div>
        ))}
      </div>

      {/* Main Master-Detail Split or Table View */}
      <div className="flex flex-col gap-3 lg:flex-row">
        {/* Users Table / List */}
        <div
          className={cn(
            "flex min-w-0 flex-col rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900",
            activeUserDetail ? "lg:w-7/12" : "w-full",
          )}
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 p-3.5 dark:border-slate-800">
            <div className="flex items-center gap-2">
              <User className="size-4 text-emerald-600 dark:text-emerald-400" />
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Users</h2>
              <span className="text-xs text-slate-500 tabular-nums dark:text-slate-400">
                {formatNum(users.length)}
              </span>
              <span className="hidden text-xs text-slate-500 sm:inline dark:text-slate-400">
                · select a user for their collections and auth history
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {currentFilterUser !== "all" && (
                <div className="flex items-center gap-1.5 rounded-lg border border-emerald-200 bg-emerald-50/80 px-2 py-1 text-xs font-medium text-emerald-800 dark:border-emerald-800/60 dark:bg-emerald-950/40 dark:text-emerald-300">
                  <span>
                    User: <strong>{currentFilterUser}</strong>
                  </span>
                  <button
                    type="button"
                    onClick={() => handleFilterToUser(currentFilterUser)}
                    title="Remove user filter"
                    className="hover:text-emerald-950 dark:hover:text-emerald-100"
                  >
                    <X className="size-3" />
                  </button>
                </div>
              )}

              {activeFilterCount > 0 && (
                <button
                  type="button"
                  data-testid="mongo-user-reset-filters"
                  onClick={() => void resetMongoFilters()}
                  className="flex items-center gap-1 rounded-lg border border-rose-200 bg-rose-50 px-2 py-1 text-xs font-semibold text-rose-700 hover:bg-rose-100 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-300 dark:hover:bg-rose-900/60"
                  title="Reset all MongoDB filters"
                >
                  <RotateCcw className="size-3" />
                  <span>Reset filters ({activeFilterCount})</span>
                </button>
              )}

              <div className="relative min-w-[200px]">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-slate-400" />
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Filter users, IPs, apps..."
                  className="w-full rounded-lg border border-slate-200 bg-slate-50/50 py-1 pl-8 pr-7 text-xs text-slate-900 placeholder:text-slate-400 focus:border-emerald-500 focus:bg-white focus:outline-hidden dark:border-slate-700 dark:bg-slate-800/60 dark:text-slate-100 dark:placeholder:text-slate-500 dark:focus:bg-slate-900"
                />
                {search && (
                  <button
                    type="button"
                    onClick={() => setSearch("")}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
                  >
                    <X className="size-3" />
                  </button>
                )}
              </div>
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-slate-100 bg-slate-50/60 font-semibold text-slate-600 dark:border-slate-800 dark:bg-slate-800/50 dark:text-slate-300">
                  <th className="py-2.5 pl-4 pr-3">User &amp; client</th>
                  <th className="px-3 py-2.5 text-right">Queries</th>
                  <th className="px-3 py-2.5 text-right">Collection scans</th>
                  <th className="px-3 py-2.5 text-right">Total time</th>
                  {/* The detail card shows avg and p95, so the column gives way when it is open. */}
                  <th className={cn("px-3 py-2.5 text-right", activeUserDetail && "hidden")}>
                    Avg (p95)
                  </th>
                  <th className="px-3 py-2.5 text-right">Auth</th>
                  <th className="py-2.5 pl-3 pr-4 text-right">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/60">
                {filteredUsers.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="py-8 text-center text-slate-400">
                      <div>No matching user activities found.</div>
                      {(search || activeFilterCount > 0) && (
                        <button
                          type="button"
                          onClick={() => {
                            setSearch("");
                            void resetMongoFilters();
                          }}
                          className="mt-2 inline-flex items-center gap-1 text-xs font-semibold text-rose-600 hover:underline dark:text-rose-400"
                        >
                          <RotateCcw className="size-3" />
                          <span>Reset all filters</span>
                        </button>
                      )}
                    </td>
                  </tr>
                ) : (
                  filteredUsers.map((u) => {
                    const isSelected = activeUserDetail?.userName === u.userName;
                    const isFilterActive = currentFilterUser === u.userName;
                    const isSystem = u.userName === "system";

                    return (
                      <tr
                        key={u.userName}
                        onClick={() => handleSelectUser(u)}
                        className={cn(
                          "cursor-pointer transition-colors hover:bg-slate-50/80 dark:hover:bg-slate-800/50",
                          isSelected && "bg-emerald-50/40 dark:bg-emerald-950/20",
                          isFilterActive && "ring-1 ring-inset ring-emerald-500/50",
                        )}
                      >
                        <td className="py-2.5 pl-4 pr-3">
                          <div className="flex items-start gap-2">
                            <div
                              className={cn(
                                "mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-bold",
                                isSystem
                                  ? "bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400"
                                  : "bg-emerald-100 text-emerald-800 dark:bg-emerald-900/60 dark:text-emerald-300",
                              )}
                            >
                              {u.userName.charAt(0).toUpperCase()}
                            </div>
                            <div className="min-w-0">
                              <div className="flex items-center gap-1.5">
                                <span className="font-semibold text-slate-900 dark:text-slate-100">
                                  {u.userName}
                                </span>
                                {isFilterActive && (
                                  <span className="rounded bg-emerald-100 px-1 py-0.2 text-[9px] font-bold text-emerald-800 dark:bg-emerald-900/60 dark:text-emerald-300">
                                    FILTERED
                                  </span>
                                )}
                                {u.authDb && (
                                  <span className="rounded bg-slate-100 px-1 py-0.2 text-[9px] text-slate-600 dark:bg-slate-800 dark:text-slate-400">
                                    @{u.authDb}
                                  </span>
                                )}
                              </div>
                              <div className="flex flex-wrap items-center gap-x-2 text-[11px] text-slate-400">
                                {u.appName && (
                                  <span className="truncate max-w-[120px]">{u.appName}</span>
                                )}
                                {u.clientIps.length > 0 && (
                                  <span className="truncate max-w-[130px] font-mono text-[10px]">
                                    {u.clientIps.join(", ")}
                                  </span>
                                )}
                              </div>
                            </div>
                          </div>
                        </td>

                        <td className="px-3 py-2.5 text-right font-medium text-slate-900 dark:text-slate-100">
                          {formatNum(u.slowQueryCount)}
                        </td>

                        <td className="px-3 py-2.5 text-right">
                          {u.collscanCount > 0 ? (
                            <span className="inline-flex items-center gap-0.5 rounded bg-amber-50 px-1.5 py-0.5 font-semibold text-amber-700 dark:bg-amber-950/50 dark:text-amber-400">
                              <Flame className="size-2.5 text-amber-500" />
                              {formatNum(u.collscanCount)}
                            </span>
                          ) : (
                            <span className="text-slate-400">0</span>
                          )}
                        </td>

                        <td className="px-3 py-2.5 text-right font-mono-data whitespace-nowrap text-slate-700 dark:text-slate-300">
                          {formatDuration(u.totalDurationMs)}
                        </td>

                        <td
                          className={cn(
                            "px-3 py-2.5 text-right text-[11px] whitespace-nowrap text-slate-600 dark:text-slate-400",
                            activeUserDetail && "hidden",
                          )}
                        >
                          <span>{formatMs(u.avgDurationMs)}</span>{" "}
                          <span className="text-slate-400">({formatMs(u.p95DurationMs)})</span>
                        </td>

                        <td className="px-3 py-2.5 text-right">
                          {u.authFailCount > 0 ? (
                            <span className="inline-flex items-center gap-1 rounded bg-rose-50 px-1.5 py-0.5 text-[10px] font-bold text-rose-700 dark:bg-rose-950/50 dark:text-rose-400">
                              <AlertTriangle className="size-2.5" />
                              {formatNum(u.authFailCount)} failed
                            </span>
                          ) : u.authSuccessCount > 0 ? (
                            <span className="inline-flex items-center gap-1 rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-400">
                              <CheckCircle2 className="size-2.5" />
                              {formatNum(u.authSuccessCount)} ok
                            </span>
                          ) : (
                            <span className="text-slate-400">-</span>
                          )}
                        </td>

                        <td
                          className="py-2.5 pl-3 pr-4 text-right"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <div className="flex items-center justify-end gap-1">
                            <button
                              type="button"
                              onClick={() => handleFilterToUser(u.userName)}
                              title={
                                isFilterActive
                                  ? "Clear user filter"
                                  : `Filter entire view to ${u.userName}`
                              }
                              className={cn(
                                "rounded px-2 py-1 text-[11px] font-medium transition-colors",
                                isFilterActive
                                  ? "bg-emerald-600 text-white dark:bg-emerald-500 dark:text-slate-950"
                                  : "bg-slate-100 text-slate-600 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700",
                              )}
                            >
                              {isFilterActive ? "Active" : "Filter"}
                            </button>
                            <button
                              type="button"
                              onClick={() => handleSelectUser(u)}
                              title="Inspect details"
                              className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
                            >
                              <ArrowRight className="size-3.5" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>

        {/* Selected User Detail Card */}
        {activeUserDetail ? (
          <div className="flex min-w-0 flex-col self-start rounded-xl border border-slate-200 bg-white p-3 lg:sticky lg:top-40 lg:w-5/12 dark:border-slate-800 dark:bg-slate-900">
            {/* Header with user details and close button */}
            <div className="flex items-start justify-between border-b border-slate-100 pb-3 dark:border-slate-800">
              <div className="flex items-center gap-2.5">
                <div className="flex size-9 items-center justify-center rounded-xl bg-emerald-600 text-sm font-bold text-white shadow-xs">
                  {activeUserDetail.userName.charAt(0).toUpperCase()}
                </div>
                <div>
                  <h3 className="text-base font-bold text-slate-900 dark:text-slate-100">
                    {activeUserDetail.userName}
                  </h3>
                  <div className="flex flex-wrap items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400">
                    {activeUserDetail.authDb && (
                      <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium dark:bg-slate-800">
                        DB: {activeUserDetail.authDb}
                      </span>
                    )}
                    {activeUserDetail.appName && (
                      <span className="flex items-center gap-1 text-[11px]">
                        <Terminal className="size-3" />
                        {activeUserDetail.appName}
                      </span>
                    )}
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => handleFilterToUser(activeUserDetail.userName)}
                  className={cn(
                    "flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-semibold transition-colors",
                    currentFilterUser === activeUserDetail.userName
                      ? "bg-emerald-600 text-white"
                      : "bg-emerald-50 text-emerald-700 hover:bg-emerald-100 dark:bg-emerald-950/60 dark:text-emerald-300",
                  )}
                >
                  {currentFilterUser === activeUserDetail.userName ? "Filtered" : "Filter to user"}
                </button>
                <button
                  type="button"
                  onClick={() => setActiveUserDetail(null)}
                  className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600 dark:hover:bg-slate-800"
                >
                  <X className="size-4" />
                </button>
              </div>
            </div>

            {/* Quick stats grid */}
            <div className="grid grid-cols-2 gap-2.5 py-3 text-xs sm:grid-cols-4">
              <div className="rounded-lg bg-slate-50 p-2.5 dark:bg-slate-800/50">
                <div className="text-[11px] text-slate-500 dark:text-slate-400">
                  Time in database
                </div>
                <div className="text-sm font-bold text-slate-900 dark:text-slate-100">
                  {formatDuration(activeUserDetail.totalDurationMs)}
                </div>
                <div className="text-[10px] text-slate-400">
                  Avg {formatMs(activeUserDetail.avgDurationMs)}
                </div>
              </div>

              <div className="rounded-lg bg-slate-50 p-2.5 dark:bg-slate-800/50">
                <div className="text-[11px] text-slate-500 dark:text-slate-400">Slow queries</div>
                <div className="text-sm font-bold text-slate-900 dark:text-slate-100">
                  {formatNum(activeUserDetail.slowQueryCount)}
                </div>
                <div className="text-[10px] text-slate-400">
                  p95 {formatMs(activeUserDetail.p95DurationMs)}
                </div>
              </div>

              <div className="rounded-lg bg-slate-50 p-2.5 dark:bg-slate-800/50">
                <div className="text-[11px] text-slate-500 dark:text-slate-400">
                  Collection scans
                </div>
                <div className="text-sm font-bold text-amber-600 dark:text-amber-400">
                  {formatNum(activeUserDetail.collscanCount)}
                </div>
                <div className="text-[10px] text-slate-400">
                  {activeUserDetail.slowQueryCount > 0
                    ? `${Math.round((activeUserDetail.collscanCount / activeUserDetail.slowQueryCount) * 100)}% unindexed`
                    : "0%"}
                </div>
              </div>

              <div className="rounded-lg bg-slate-50 p-2.5 dark:bg-slate-800/50">
                <div className="text-[11px] text-slate-500 dark:text-slate-400">Scan ratio</div>
                <div className="text-sm font-bold text-slate-900 dark:text-slate-100">
                  {formatRatio(activeUserDetail.scanRatio)}
                </div>
                <div className="text-[10px] text-slate-400">
                  {formatCompact(activeUserDetail.totalDocsExamined)} docs examined
                </div>
              </div>
            </div>

            {/* Network & Timestamps Info */}
            <div className="space-y-1.5 rounded-lg border border-slate-100 bg-slate-50/50 p-3 text-xs dark:border-slate-800 dark:bg-slate-800/30">
              <div className="flex items-center justify-between">
                <span className="flex items-center gap-1 text-slate-500 dark:text-slate-400">
                  <Globe className="size-3" /> Client IPs
                </span>
                <span className="font-mono text-slate-800 dark:text-slate-200">
                  {activeUserDetail.clientIps.join(", ") || "Unknown"}
                </span>
              </div>

              {activeUserDetail.firstActive && (
                <div className="flex items-center justify-between">
                  <span className="flex items-center gap-1 text-slate-500 dark:text-slate-400">
                    <Clock className="size-3" /> First seen
                  </span>
                  <span
                    className="font-mono text-slate-800 dark:text-slate-200"
                    title={activeUserDetail.firstActive}
                  >
                    {formatDateTime(activeUserDetail.firstActive)}
                  </span>
                </div>
              )}

              {activeUserDetail.lastActive && (
                <div className="flex items-center justify-between">
                  <span className="flex items-center gap-1 text-slate-500 dark:text-slate-400">
                    <Clock className="size-3" /> Last seen
                  </span>
                  <span
                    className="font-mono text-slate-800 dark:text-slate-200"
                    title={activeUserDetail.lastActive}
                  >
                    {formatDateTime(activeUserDetail.lastActive)}
                  </span>
                </div>
              )}

              <div className="flex items-center justify-between">
                <span className="flex items-center gap-1 text-slate-500 dark:text-slate-400">
                  <ShieldAlert className="size-3" /> Authentication
                </span>
                <span className="text-slate-800 dark:text-slate-200">
                  <span className="text-emerald-600 font-semibold">
                    {formatNum(activeUserDetail.authSuccessCount)} succeeded
                  </span>
                  {activeUserDetail.authFailCount > 0 && (
                    <span className="text-rose-600 font-bold ml-2">
                      · {formatNum(activeUserDetail.authFailCount)} failed
                    </span>
                  )}
                </span>
              </div>
            </div>

            {/* Operations Breakdown */}
            <div className="mt-3">
              <h4 className="mb-2 text-xs font-medium text-slate-500 dark:text-slate-400">
                Operations
              </h4>
              <div className="grid grid-cols-2 gap-2 text-xs">
                {Object.entries(activeUserDetail.operations).map(([opName, count]) => {
                  const pct =
                    activeUserDetail.slowQueryCount > 0
                      ? Math.round((count / activeUserDetail.slowQueryCount) * 100)
                      : 0;
                  return (
                    <div
                      key={opName}
                      className="flex items-center justify-between rounded-lg border border-slate-100 bg-white p-2 dark:border-slate-800 dark:bg-slate-800/40"
                    >
                      <span className="font-semibold text-slate-800 dark:text-slate-200">
                        {opName}
                      </span>
                      <span className="text-slate-500 dark:text-slate-400">
                        {formatNum(count)} <span className="text-[10px]">({pct}%)</span>
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Top Collections Touched */}
            <div className="mt-3 flex-1 overflow-hidden">
              <div className="mb-2 flex items-center justify-between">
                <h4 className="text-xs font-medium text-slate-500 dark:text-slate-400">
                  Collections ({activeUserDetail.topCollections.length})
                </h4>
              </div>

              <div className="max-h-[220px] overflow-y-auto rounded-lg border border-slate-100 dark:border-slate-800">
                <table className="w-full text-left text-xs">
                  <thead className="bg-slate-50/70 text-[10px] font-semibold text-slate-500 dark:bg-slate-800/60">
                    <tr>
                      <th className="py-1.5 pl-2.5 pr-2">Collection</th>
                      <th className="px-2 py-1.5 text-right">Queries</th>
                      <th className="px-2 py-1.5 text-right">Time</th>
                      <th className="px-2 py-1.5 text-right">Scans</th>
                      <th className="py-1.5 pl-2 pr-2.5 text-right">
                        <span className="sr-only">Actions</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800/40">
                    {activeUserDetail.topCollections.map((c) => (
                      <tr key={c.ns} className="hover:bg-slate-50/60 dark:hover:bg-slate-800/40">
                        <td className="py-1.5 pl-2.5 pr-2 font-mono text-[11px] text-slate-800 dark:text-slate-200">
                          {c.ns}
                        </td>
                        <td className="px-2 py-1.5 text-right font-medium text-slate-900 dark:text-slate-100">
                          {c.count}
                        </td>
                        <td className="px-2 py-1.5 text-right text-slate-600 dark:text-slate-400">
                          {formatDuration(c.totalDurationMs)}
                        </td>
                        <td className="px-2 py-1.5 text-right">
                          {c.collscanCount > 0 ? (
                            <span className="font-semibold text-amber-600 dark:text-amber-400">
                              {c.collscanCount}
                            </span>
                          ) : (
                            <span className="text-slate-400">0</span>
                          )}
                        </td>
                        <td className="py-1.5 pl-2 pr-2.5 text-right">
                          <button
                            type="button"
                            onClick={() => handleFilterToCollection(c.ns)}
                            className="text-[10px] text-emerald-600 hover:underline dark:text-emerald-400"
                          >
                            Filter
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Bottom Actions */}
            <div className="mt-3 flex items-center justify-between border-t border-slate-100 pt-3 dark:border-slate-800">
              <button
                type="button"
                onClick={() => handleJumpToUserQueries(activeUserDetail.userName)}
                className="flex items-center gap-1.5 text-xs font-semibold text-emerald-600 hover:text-emerald-700 dark:text-emerald-400 dark:hover:text-emerald-300"
              >
                <span>
                  Show their {formatNum(activeUserDetail.slowQueryCount)} queries in the slow query
                  log
                </span>
                <ExternalLink className="size-3.5" />
              </button>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
