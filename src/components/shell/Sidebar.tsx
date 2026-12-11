import {
  Activity,
  ClipboardPaste,
  Download,
  FolderOpen,
  Moon,
  MoreHorizontal,
  Plus,
  RefreshCw,
  Sun,
  Trash2,
  X,
} from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { useAppModeStore, type AppMode } from "../../store/appModeStore";
import { useAnalysisStore, type ParseProgress } from "../../store/analysisStore";
import { useMongoStore, type MongoActiveView } from "../../store/mongoStore";
import { useNginxStore } from "../../store/nginxStore";
import type { NginxView } from "../../nginx/types";
import { formatBytes, formatDate, formatNum } from "../../utils/format";
import { cn } from "../../utils/cn";
import { MODE_THEME, MODES } from "../ui/theme";
import { buttonClass, labelClass, Menu, MenuItem, solidButtonBase } from "../ui/primitives";
import {
  cancelParse,
  chooseFiles,
  clearMode,
  exportMode,
  openPaste,
  scrollToSection,
} from "./actions";

const { setMode } = useAppModeStore.getState();
const { toggleTheme } = useAnalysisStore.getState();
const { setActiveView: setMongoView } = useMongoStore.getState();
const { setActiveView: setNginxView } = useNginxStore.getState();

const compact = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });

type ModeStatus = {
  hasData: boolean;
  isParsing: boolean;
  percent: number;
  metric: number;
};

function statusLine(mode: AppMode, s: ModeStatus): string {
  if (s.isParsing) return `Parsing… ${s.percent}%`;
  if (!s.hasData) return "No logs loaded";
  const noun = mode === "mongo" ? "slow queries" : "requests";
  return `${compact.format(s.metric)} ${noun}`;
}

type NavItem = { key: string; label: string; count?: number | undefined; onSelect: () => void };

type ViewNav = { items: NavItem[]; active: string };

function useModeStatus() {
  const pm2 = useAnalysisStore(
    useShallow((s) => ({
      hasData: s.hasData,
      isParsing: s.isParsing,
      percent: s.progress?.percent ?? 0,
      metric: s.result?.summary.matched ?? 0,
    })),
  );
  const mongo = useMongoStore(
    useShallow((s) => ({
      hasData: s.hasData,
      isParsing: s.isParsing,
      percent: s.progress?.percent ?? 0,
      metric: s.result?.summary.slowQueryCount ?? 0,
    })),
  );
  const nginx = useNginxStore(
    useShallow((s) => ({
      hasData: s.hasData,
      isParsing: s.isParsing,
      percent: s.progress?.percent ?? 0,
      metric: s.result?.summary.count ?? 0,
    })),
  );
  return { pm2, mongo, nginx };
}

function usePm2Nav(): NavItem[] {
  const { hasData, endpoints, cronJobs } = useAnalysisStore(
    useShallow((s) => ({
      hasData: s.hasData,
      endpoints: s.result?.api.length ?? 0,
      cronJobs: s.result?.cron.length ?? 0,
    })),
  );
  if (!hasData) return [];
  const items: NavItem[] = [
    {
      key: "endpoints",
      label: "Endpoints",
      count: endpoints,
      onSelect: () => scrollToSection("pm2-endpoints"),
    },
    { key: "charts", label: "Charts", onSelect: () => scrollToSection("pm2-charts") },
  ];
  if (cronJobs > 0)
    items.push({
      key: "cron",
      label: "Cron jobs",
      count: cronJobs,
      onSelect: () => scrollToSection("pm2-cron"),
    });
  return items;
}

function useMongoNav(): ViewNav {
  const { hasData, activeView, patterns, slow, users, events } = useMongoStore(
    useShallow((s) => ({
      hasData: s.hasData,
      activeView: s.activeView,
      patterns: s.result?.patterns.length ?? 0,
      slow: s.result?.summary.slowQueryCount ?? 0,
      users: s.result?.users.length ?? 0,
      events: s.result?.errors.reduce((sum, e) => sum + e.count, 0) ?? 0,
    })),
  );
  if (!hasData) return { items: [], active: activeView };
  const view = (key: MongoActiveView, label: string, count?: number): NavItem => ({
    key,
    label,
    count,
    onSelect: () => setMongoView(key),
  });
  return {
    active: activeView,
    items: [
      view("patterns", "Query patterns", patterns),
      view("slow_queries", "Slow query log", slow),
      view("users", "Users & clients", users || undefined),
      view("charts", "Charts"),
      view("diagnostics", "Diagnostics", events || undefined),
    ],
  };
}

function useNginxNav(): ViewNav {
  const { hasData, activeView, endpoints, clients, referrers, agents } = useNginxStore(
    useShallow((s) => ({
      hasData: s.hasData,
      activeView: s.activeView,
      endpoints: s.result?.endpointCount ?? 0,
      clients: s.result?.clientCount ?? 0,
      referrers: s.result?.referrerCount ?? 0,
      agents: s.result?.userAgentCount ?? 0,
    })),
  );
  if (!hasData) return { items: [], active: activeView };
  const view = (key: NginxView, label: string, count?: number): NavItem => ({
    key,
    label,
    count,
    onSelect: () => setNginxView(key),
  });
  return {
    active: activeView,
    items: [
      view("endpoints", "Endpoints", endpoints),
      view("traffic", "Traffic"),
      view("clients", "Clients", clients),
      view("referrers", "Referrers", referrers),
      view("userAgents", "User agents", agents),
    ],
  };
}

type SourceInfo = {
  hasData: boolean;
  isParsing: boolean;
  progress: ParseProgress | null;
  sourceKind: string;
  files: { name: string; size: number }[];
  dates: string[];
  error: string | null;
};

const NO_DATES: string[] = [];

function useSourceInfo(mode: AppMode): SourceInfo {
  const pm2 = useAnalysisStore(
    useShallow((s) => ({
      hasData: s.hasData,
      isParsing: s.isParsing,
      progress: s.progress,
      sourceKind: s.sourceKind,
      files: s.loadedFiles,
      dates: s.result?.dates ?? NO_DATES,
      error: s.error,
    })),
  );
  const mongo = useMongoStore(
    useShallow((s) => ({
      hasData: s.hasData,
      isParsing: s.isParsing,
      progress: s.progress,
      sourceKind: s.sourceKind,
      files: s.loadedFiles,
      dates: s.result?.dates ?? NO_DATES,
      error: s.error,
    })),
  );
  const nginx = useNginxStore(
    useShallow((s) => ({
      hasData: s.hasData,
      isParsing: s.isParsing,
      progress: s.progress,
      sourceKind: s.sourceKind,
      files: s.sources,
      dates: s.result?.dates ?? NO_DATES,
      error: s.error,
    })),
  );
  return mode === "pm2" ? pm2 : mode === "mongo" ? mongo : nginx;
}

function dateRange(dates: string[]): string | null {
  if (dates.length === 0) return null;
  if (dates.length === 1) return formatDate(dates[0]);
  return `${formatDate(dates[0])} – ${formatDate(dates[dates.length - 1])} · ${dates.length} days`;
}

function SourceCard({ mode }: { mode: AppMode }) {
  const info = useSourceInfo(mode);
  const theme = MODE_THEME[mode];
  const total = info.files.reduce((sum, f) => sum + f.size, 0);
  const range = dateRange(info.dates);

  return (
    <div className="rounded-xl border border-slate-200 bg-white p-3 dark:border-slate-800 dark:bg-slate-900">
      <div className="flex items-center justify-between gap-2">
        <span className={labelClass}>Data source</span>
        {info.hasData && total > 0 && (
          <span className="text-xs text-slate-500 tabular-nums dark:text-slate-400">
            {formatBytes(total)}
          </span>
        )}
      </div>

      {info.isParsing ? (
        <div className="mt-2.5" role="status">
          <div className="flex items-center justify-between text-xs text-slate-600 dark:text-slate-300">
            <span className="capitalize">{info.progress?.stage ?? "Parsing"}…</span>
            <span className="font-mono-data font-semibold tabular-nums">
              {info.progress?.percent ?? 0}%
            </span>
          </div>
          <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
            <div
              className={cn("h-full rounded-full transition-[width] duration-150", theme.dot)}
              style={{ width: `${info.progress?.percent ?? 0}%` }}
            />
          </div>
          <button
            type="button"
            onClick={() => cancelParse(mode)}
            className="mt-2 text-xs font-medium text-rose-600 hover:underline dark:text-rose-400"
          >
            Cancel
          </button>
        </div>
      ) : info.hasData ? (
        <div className="mt-2 space-y-1">
          {info.sourceKind === "paste" ? (
            <p className="text-[13px] text-slate-700 dark:text-slate-200">Pasted text</p>
          ) : (
            <ul className="space-y-0.5">
              {info.files.slice(0, 3).map((f) => (
                <li
                  key={`${f.name}-${f.size}`}
                  className="flex items-baseline justify-between gap-2 text-[13px]"
                  title={f.name}
                >
                  <span className="truncate font-mono-data text-[12px] text-slate-800 dark:text-slate-200">
                    {f.name}
                  </span>
                  <span className="shrink-0 text-[11px] text-slate-500 tabular-nums dark:text-slate-400">
                    {formatBytes(f.size)}
                  </span>
                </li>
              ))}
              {info.files.length > 3 && (
                <li
                  className="text-xs text-slate-500 dark:text-slate-400"
                  title={info.files
                    .slice(3)
                    .map((f) => f.name)
                    .join("\n")}
                >
                  +{formatNum(info.files.length - 3)} more files
                </li>
              )}
            </ul>
          )}
          {range && <p className="text-xs text-slate-500 dark:text-slate-400">{range}</p>}
        </div>
      ) : null}

      {info.error && !info.isParsing && (
        <p role="alert" className="mt-2 text-xs text-rose-600 dark:text-rose-400">
          {info.error}
        </p>
      )}

      <div className="mt-3 flex items-center gap-1.5">
        <button
          type="button"
          disabled={info.isParsing}
          onClick={() => chooseFiles(info.hasData ? "append" : "replace")}
          className={cn(solidButtonBase, theme.solid, "flex-1")}
        >
          <Plus className="size-4" aria-hidden />
          {info.hasData ? "Add logs" : "Choose logs"}
        </button>
        <Menu
          label={<MoreHorizontal className="size-4" aria-label="More import options" />}
          summaryClassName={cn(buttonClass, "w-8 px-0")}
        >
          {info.hasData && (
            <MenuItem onClick={() => chooseFiles("replace")} disabled={info.isParsing}>
              <RefreshCw className="size-3.5" aria-hidden /> Replace with files…
            </MenuItem>
          )}
          <MenuItem
            onClick={() => chooseFiles(info.hasData ? "append" : "replace", true)}
            disabled={info.isParsing}
          >
            <FolderOpen className="size-3.5" aria-hidden />
            {info.hasData ? "Add folder…" : "Choose folder…"}
          </MenuItem>
          {info.hasData && (
            <MenuItem onClick={() => chooseFiles("replace", true)} disabled={info.isParsing}>
              <FolderOpen className="size-3.5" aria-hidden /> Replace with folder…
            </MenuItem>
          )}
          <MenuItem onClick={() => openPaste(true)} disabled={info.isParsing}>
            <ClipboardPaste className="size-3.5" aria-hidden /> Paste log lines…
          </MenuItem>
          {(info.hasData || info.sourceKind !== "none") && (
            <>
              <div className="my-1 h-px bg-slate-100 dark:bg-slate-800" />
              <MenuItem tone="danger" onClick={() => clearMode(mode)}>
                <Trash2 className="size-3.5" aria-hidden /> Clear {theme.short} analysis
              </MenuItem>
            </>
          )}
        </Menu>
      </div>
      {info.hasData && (
        <button
          type="button"
          disabled={info.isParsing}
          onClick={() => exportMode(mode)}
          className={cn(buttonClass, "mt-1.5 w-full")}
        >
          <Download className="size-4" aria-hidden />
          Export to Excel
        </button>
      )}
    </div>
  );
}

function ModeNav({ mode, status }: { mode: AppMode; status: ModeStatus }) {
  const active = useAppModeStore((s) => s.mode) === mode;
  const theme = MODE_THEME[mode];
  const pm2 = usePm2Nav();
  const mongo = useMongoNav();
  const nginx = useNginxNav();
  const nav = mode === "pm2" ? { items: pm2, active: "" } : mode === "mongo" ? mongo : nginx;

  return (
    <li>
      <button
        type="button"
        data-testid={`app-switcher-${mode}`}
        aria-current={active ? "page" : undefined}
        onClick={() => setMode(mode)}
        className={cn(
          "flex w-full items-center gap-3 rounded-lg px-2.5 py-2 text-left transition-colors",
          active
            ? theme.navActive
            : "text-slate-700 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800/70",
        )}
      >
        <span
          className={cn(
            "flex size-8 shrink-0 items-center justify-center rounded-lg",
            active
              ? theme.soft
              : "bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400",
          )}
        >
          <theme.Icon className="size-4" aria-hidden />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-[13px] font-semibold">{theme.label}</span>
          <span className="block truncate text-xs text-slate-500 tabular-nums dark:text-slate-400">
            {statusLine(mode, status)}
          </span>
        </span>
        {status.hasData && !active && (
          <span className={cn("size-2 shrink-0 rounded-full", theme.dot)} aria-hidden />
        )}
      </button>
      {active && nav.items.length > 0 && (
        <ul className="mt-1 mb-2 ml-[1.35rem] space-y-0.5 border-l border-slate-200 pl-3 dark:border-slate-800">
          {nav.items.map((item) => {
            const selected = nav.active === item.key;
            return (
              <li key={item.key}>
                <button
                  type="button"
                  aria-current={selected ? "page" : undefined}
                  onClick={item.onSelect}
                  className={cn(
                    "flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-[13px]",
                    selected
                      ? cn("font-semibold", theme.text)
                      : "text-slate-600 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100",
                  )}
                >
                  <span className="truncate">{item.label}</span>
                  {item.count != null && (
                    <span className="shrink-0 text-xs text-slate-500 tabular-nums dark:text-slate-500">
                      {compact.format(item.count)}
                    </span>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </li>
  );
}

export function Sidebar({ open, onClose }: { open: boolean; onClose: () => void }) {
  const mode = useAppModeStore((s) => s.mode);
  const isDark = useAnalysisStore((s) => s.theme === "dark");
  const status = useModeStatus();

  return (
    <>
      {open && (
        <button
          type="button"
          aria-label="Close menu"
          onClick={onClose}
          className="fixed inset-0 z-40 bg-slate-950/40 backdrop-blur-[1px] lg:hidden"
        />
      )}
      <aside
        className={cn(
          "fixed inset-y-0 left-0 z-50 flex w-72 flex-col border-r border-slate-200 bg-slate-50 transition-transform duration-200 lg:static lg:z-auto lg:w-64 lg:translate-x-0 dark:border-slate-800 dark:bg-[#0d1220]",
          open ? "translate-x-0" : "-translate-x-full",
        )}
        onClick={(e) => {
          if (
            e.target instanceof HTMLElement &&
            e.target.closest("[data-testid^=app-switcher], li li button")
          )
            onClose();
        }}
      >
        <div className="flex h-14 shrink-0 items-center gap-2.5 px-4">
          <span className="flex size-7 items-center justify-center rounded-lg bg-slate-900 text-white dark:bg-white dark:text-slate-900">
            <Activity className="size-4" aria-hidden />
          </span>
          <span className="text-[15px] font-semibold tracking-tight text-slate-900 dark:text-white">
            Log Analyzer
          </span>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close menu"
            className="ml-auto rounded-md p-1 text-slate-500 hover:bg-slate-200 lg:hidden dark:hover:bg-slate-800"
          >
            <X className="size-4" aria-hidden />
          </button>
        </div>

        <nav aria-label="Log sources" className="min-h-0 flex-1 overflow-y-auto px-3 pb-3">
          <p className={cn(labelClass, "px-2.5 pt-2 pb-1.5")}>Log types</p>
          <ul className="space-y-1">
            {MODES.map((m) => (
              <ModeNav key={m} mode={m} status={status[m]} />
            ))}
          </ul>
        </nav>

        <div className="shrink-0 space-y-3 border-t border-slate-200 p-3 dark:border-slate-800">
          <SourceCard mode={mode} />
          <div className="flex items-center justify-between gap-2 px-1">
            <p className="text-[11px] leading-snug text-slate-500 dark:text-slate-400">
              Parsed on this device.
              {mode === "nginx" && " The Clients view looks up public IPs at country.is."}
            </p>
            <button
              type="button"
              onClick={toggleTheme}
              aria-label={isDark ? "Switch to light mode" : "Switch to dark mode"}
              title={isDark ? "Switch to light mode" : "Switch to dark mode"}
              className="shrink-0 rounded-md p-1.5 text-slate-500 hover:bg-slate-200 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-white"
            >
              {isDark ? (
                <Sun className="size-4" aria-hidden />
              ) : (
                <Moon className="size-4" aria-hidden />
              )}
            </button>
          </div>
        </div>
      </aside>
    </>
  );
}
