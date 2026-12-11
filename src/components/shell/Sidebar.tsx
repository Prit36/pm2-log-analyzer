import { For, Match, Show, Switch } from "solid-js";
import { Dynamic } from "@solidjs/web";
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
} from "@lucide/solid";
import { appModeState, appModeStore, type AppMode } from "../../store/appModeStore";
import { analysisState, analysisStore } from "../../store/analysisStore";
import { mongoState, mongoStore } from "../../store/mongoStore";
import { nginxState, nginxStore } from "../../store/nginxStore";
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

const { setMode } = appModeStore.getState();
const { toggleTheme } = analysisStore.getState();
const { setActiveView: setMongoView } = mongoStore.getState();
const { setActiveView: setNginxView } = nginxStore.getState();

const compact = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });

type NavItem = {
  key: string;
  label: string;
  count?: () => number | undefined;
  visible?: () => boolean;
  onSelect: () => void;
};

type NavSection = { items: NavItem[]; active: () => string };

const NAV = {
  pm2: {
    active: () => "",
    items: [
      {
        key: "endpoints",
        label: "Endpoints",
        count: () => analysisState.result?.api.length ?? 0,
        onSelect: () => scrollToSection("pm2-endpoints"),
      },
      { key: "charts", label: "Charts", onSelect: () => scrollToSection("pm2-charts") },
      {
        key: "cron",
        label: "Cron jobs",
        count: () => analysisState.result?.cron.length ?? 0,
        visible: () => (analysisState.result?.cron.length ?? 0) > 0,
        onSelect: () => scrollToSection("pm2-cron"),
      },
    ],
  },
  mongo: {
    active: () => mongoState.activeView,
    items: [
      {
        key: "patterns",
        label: "Query patterns",
        count: () => mongoState.result?.patterns.length ?? 0,
        onSelect: () => setMongoView("patterns"),
      },
      {
        key: "slow_queries",
        label: "Slow query log",
        count: () => mongoState.result?.summary.slowQueryCount ?? 0,
        onSelect: () => setMongoView("slow_queries"),
      },
      {
        key: "users",
        label: "Users & clients",
        count: () => mongoState.result?.users.length || undefined,
        onSelect: () => setMongoView("users"),
      },
      { key: "charts", label: "Charts", onSelect: () => setMongoView("charts") },
      {
        key: "diagnostics",
        label: "Diagnostics",
        count: () => mongoState.result?.errors.reduce((sum, e) => sum + e.count, 0) || undefined,
        onSelect: () => setMongoView("diagnostics"),
      },
    ],
  },
  nginx: {
    active: () => nginxState.activeView,
    items: [
      {
        key: "endpoints",
        label: "Endpoints",
        count: () => nginxState.result?.endpointCount ?? 0,
        onSelect: () => setNginxView("endpoints"),
      },
      { key: "traffic", label: "Traffic", onSelect: () => setNginxView("traffic") },
      {
        key: "clients",
        label: "Clients",
        count: () => nginxState.result?.clientCount ?? 0,
        onSelect: () => setNginxView("clients"),
      },
      {
        key: "referrers",
        label: "Referrers",
        count: () => nginxState.result?.referrerCount ?? 0,
        onSelect: () => setNginxView("referrers"),
      },
      {
        key: "userAgents",
        label: "User agents",
        count: () => nginxState.result?.userAgentCount ?? 0,
        onSelect: () => setNginxView("userAgents"),
      },
    ],
  },
} satisfies Record<AppMode, NavSection>;

const STATE = { pm2: analysisState, mongo: mongoState, nginx: nginxState } as const;

function metric(mode: AppMode): number {
  if (mode === "pm2") return analysisState.result?.summary.matched ?? 0;
  if (mode === "mongo") return mongoState.result?.summary.slowQueryCount ?? 0;
  return nginxState.result?.summary.count ?? 0;
}

function statusLine(mode: AppMode): string {
  const s = STATE[mode];
  if (s.isParsing) return `Parsing… ${s.progress?.percent ?? 0}%`;
  if (!s.hasData) return "No logs loaded";
  return `${compact.format(metric(mode))} ${mode === "mongo" ? "slow queries" : "requests"}`;
}

function sourceFiles(mode: AppMode): { name: string; size: number }[] {
  return mode === "nginx" ? nginxState.sources : STATE[mode].loadedFiles;
}

function dateRange(dates: string[] | undefined): string | null {
  if (!dates || dates.length === 0) return null;
  if (dates.length === 1) return formatDate(dates[0]);
  return `${formatDate(dates[0])} – ${formatDate(dates[dates.length - 1])} · ${dates.length} days`;
}

function SourceCard() {
  const mode = () => appModeState.mode;
  const info = () => STATE[mode()];
  const theme = () => MODE_THEME[mode()];
  const files = () => sourceFiles(mode());
  const total = () => files().reduce((sum, f) => sum + f.size, 0);
  const range = () => dateRange(info().result?.dates);

  return (
    <div class="rounded-xl border border-slate-200 bg-white p-3 dark:border-slate-800 dark:bg-slate-900">
      <div class="flex items-center justify-between gap-2">
        <span class={labelClass}>Data source</span>
        <Show when={info().hasData && total() > 0}>
          <span class="text-xs text-slate-500 tabular-nums dark:text-slate-400">
            {formatBytes(total())}
          </span>
        </Show>
      </div>

      <Switch>
        <Match when={info().isParsing}>
          <div class="mt-2.5" role="status">
            <div class="flex items-center justify-between text-xs text-slate-600 dark:text-slate-300">
              <span class="capitalize">{info().progress?.stage ?? "Parsing"}…</span>
              <span class="font-mono-data font-semibold tabular-nums">
                {info().progress?.percent ?? 0}%
              </span>
            </div>
            <div class="mt-1.5 h-1.5 overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
              <div
                class={cn("h-full rounded-full transition-[width] duration-150", theme().dot)}
                style={{ width: `${info().progress?.percent ?? 0}%` }}
              />
            </div>
            <button
              type="button"
              onClick={() => cancelParse(mode())}
              class="mt-2 text-xs font-medium text-rose-600 hover:underline dark:text-rose-400"
            >
              Cancel
            </button>
          </div>
        </Match>
        <Match when={info().hasData}>
          <div class="mt-2 space-y-1">
            <Show
              when={info().sourceKind !== "paste"}
              fallback={<p class="text-[13px] text-slate-700 dark:text-slate-200">Pasted text</p>}
            >
              <ul class="space-y-0.5">
                <For each={files().slice(0, 3)}>
                  {(f) => (
                    <li
                      class="flex items-baseline justify-between gap-2 text-[13px]"
                      title={f.name}
                    >
                      <span class="truncate font-mono-data text-[12px] text-slate-800 dark:text-slate-200">
                        {f.name}
                      </span>
                      <span class="shrink-0 text-[11px] text-slate-500 tabular-nums dark:text-slate-400">
                        {formatBytes(f.size)}
                      </span>
                    </li>
                  )}
                </For>
                <Show when={files().length > 3}>
                  <li
                    class="text-xs text-slate-500 dark:text-slate-400"
                    title={files()
                      .slice(3)
                      .map((f) => f.name)
                      .join("\n")}
                  >
                    +{formatNum(files().length - 3)} more files
                  </li>
                </Show>
              </ul>
            </Show>
            <Show when={range()}>
              <p class="text-xs text-slate-500 dark:text-slate-400">{range()}</p>
            </Show>
          </div>
        </Match>
      </Switch>

      <Show when={info().error && !info().isParsing}>
        <p role="alert" class="mt-2 text-xs text-rose-600 dark:text-rose-400">
          {info().error}
        </p>
      </Show>

      <div class="mt-3 flex items-center gap-1.5">
        <button
          type="button"
          disabled={info().isParsing}
          onClick={() => chooseFiles(info().hasData ? "append" : "replace")}
          class={cn(solidButtonBase, theme().solid, "flex-1")}
        >
          <Plus class="size-4" aria-hidden="true" />
          {info().hasData ? "Add logs" : "Choose logs"}
        </button>
        <Menu
          label={<MoreHorizontal class="size-4" aria-label="More import options" />}
          summaryClass={cn(buttonClass, "w-8 px-0")}
        >
          <Show when={info().hasData}>
            <MenuItem onClick={() => chooseFiles("replace")} disabled={info().isParsing}>
              <RefreshCw class="size-3.5" aria-hidden="true" /> Replace with files…
            </MenuItem>
          </Show>
          <MenuItem
            onClick={() => chooseFiles(info().hasData ? "append" : "replace", true)}
            disabled={info().isParsing}
          >
            <FolderOpen class="size-3.5" aria-hidden="true" />
            {info().hasData ? "Add folder…" : "Choose folder…"}
          </MenuItem>
          <Show when={info().hasData}>
            <MenuItem onClick={() => chooseFiles("replace", true)} disabled={info().isParsing}>
              <FolderOpen class="size-3.5" aria-hidden="true" /> Replace with folder…
            </MenuItem>
          </Show>
          <MenuItem onClick={() => openPaste(true)} disabled={info().isParsing}>
            <ClipboardPaste class="size-3.5" aria-hidden="true" /> Paste log lines…
          </MenuItem>
          <Show when={info().hasData || info().sourceKind !== "none"}>
            <div class="my-1 h-px bg-slate-100 dark:bg-slate-800" />
            <MenuItem tone="danger" onClick={() => clearMode(mode())}>
              <Trash2 class="size-3.5" aria-hidden="true" /> Clear {theme().short} analysis
            </MenuItem>
          </Show>
        </Menu>
      </div>
      <Show when={info().hasData}>
        <button
          type="button"
          disabled={info().isParsing}
          onClick={() => void exportMode(mode())}
          class={cn(buttonClass, "mt-1.5 w-full")}
        >
          <Download class="size-4" aria-hidden="true" />
          Export to Excel
        </button>
      </Show>
    </div>
  );
}

function ModeNav(props: { mode: AppMode }) {
  const mode = props.mode;
  const theme = MODE_THEME[mode];
  const nav: NavSection = NAV[mode];
  const active = () => appModeState.mode === mode;

  return (
    <li>
      <button
        type="button"
        data-testid={`app-switcher-${mode}`}
        aria-current={active() ? "page" : undefined}
        onClick={() => setMode(mode)}
        class={cn(
          "flex w-full items-center gap-3 rounded-lg px-2.5 py-2 text-left transition-colors",
          active()
            ? theme.navActive
            : "text-slate-700 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800/70",
        )}
      >
        <span
          class={cn(
            "flex size-8 shrink-0 items-center justify-center rounded-lg",
            active()
              ? theme.soft
              : "bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400",
          )}
        >
          <theme.Icon class="size-4" aria-hidden="true" />
        </span>
        <span class="min-w-0 flex-1">
          <span class="block text-[13px] font-semibold">{theme.label}</span>
          <span class="block truncate text-xs text-slate-500 tabular-nums dark:text-slate-400">
            {statusLine(mode)}
          </span>
        </span>
        <Show when={STATE[mode].hasData && !active()}>
          <span class={cn("size-2 shrink-0 rounded-full", theme.dot)} aria-hidden="true" />
        </Show>
      </button>
      <Show when={active() && STATE[mode].hasData}>
        <ul class="mt-1 mb-2 ml-[1.35rem] space-y-0.5 border-l border-slate-200 pl-3 dark:border-slate-800">
          <For each={nav.items}>
            {(item) => {
              const selected = () => nav.active() === item.key;
              const count = () => item.count?.();
              return (
                <Show when={item.visible?.() ?? true}>
                  <li>
                    <button
                      type="button"
                      aria-current={selected() ? "page" : undefined}
                      onClick={() => item.onSelect()}
                      class={cn(
                        "flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-[13px]",
                        selected()
                          ? cn("font-semibold", theme.text)
                          : "text-slate-600 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100",
                      )}
                    >
                      <span class="truncate">{item.label}</span>
                      <Show when={count() != null}>
                        <span class="shrink-0 text-xs text-slate-500 tabular-nums dark:text-slate-500">
                          {compact.format(count() ?? 0)}
                        </span>
                      </Show>
                    </button>
                  </li>
                </Show>
              );
            }}
          </For>
        </ul>
      </Show>
    </li>
  );
}

export function Sidebar(props: { open: boolean; onClose: () => void }) {
  const isDark = () => analysisState.theme === "dark";

  return (
    <>
      <Show when={props.open}>
        <button
          type="button"
          aria-label="Close menu"
          onClick={() => props.onClose()}
          class="fixed inset-0 z-40 bg-slate-950/40 backdrop-blur-[1px] lg:hidden"
        />
      </Show>
      <aside
        class={cn(
          "fixed inset-y-0 left-0 z-50 flex w-72 flex-col border-r border-slate-200 bg-slate-50 transition-transform duration-200 lg:static lg:z-auto lg:w-64 lg:translate-x-0 dark:border-slate-800 dark:bg-[#0d1220]",
          props.open ? "translate-x-0" : "-translate-x-full",
        )}
        onClick={(e) => {
          if (
            e.target instanceof HTMLElement &&
            e.target.closest("[data-testid^=app-switcher], li li button")
          )
            props.onClose();
        }}
      >
        <div class="flex h-14 shrink-0 items-center gap-2.5 px-4">
          <span class="flex size-7 items-center justify-center rounded-lg bg-slate-900 text-white dark:bg-white dark:text-slate-900">
            <Activity class="size-4" aria-hidden="true" />
          </span>
          <span class="text-[15px] font-semibold tracking-tight text-slate-900 dark:text-white">
            Log Analyzer
          </span>
          <button
            type="button"
            onClick={() => props.onClose()}
            aria-label="Close menu"
            class="ml-auto rounded-md p-1 text-slate-500 hover:bg-slate-200 lg:hidden dark:hover:bg-slate-800"
          >
            <X class="size-4" aria-hidden="true" />
          </button>
        </div>

        <nav aria-label="Log sources" class="min-h-0 flex-1 overflow-y-auto px-3 pb-3">
          <p class={cn(labelClass, "px-2.5 pt-2 pb-1.5")}>Log types</p>
          <ul class="space-y-1">
            <For each={MODES}>{(m) => <ModeNav mode={m} />}</For>
          </ul>
        </nav>

        <div class="shrink-0 space-y-3 border-t border-slate-200 p-3 dark:border-slate-800">
          <SourceCard />
          <div class="flex items-center justify-between gap-2 px-1">
            <p class="text-[11px] leading-snug text-slate-500 dark:text-slate-400">
              Parsed on this device.
              {appModeState.mode === "nginx" &&
                " The Clients view looks up public IPs at country.is."}
            </p>
            <button
              type="button"
              onClick={toggleTheme}
              aria-label={isDark() ? "Switch to light mode" : "Switch to dark mode"}
              title={isDark() ? "Switch to light mode" : "Switch to dark mode"}
              class="shrink-0 rounded-md p-1.5 text-slate-500 hover:bg-slate-200 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-white"
            >
              <Dynamic component={isDark() ? Sun : Moon} class="size-4" aria-hidden="true" />
            </button>
          </div>
        </div>
      </aside>
    </>
  );
}
