import { For, Show } from "solid-js";
import { Dynamic } from "@solidjs/web";
import Moon from "@lucide/solid/icons/moon";
import Sun from "@lucide/solid/icons/sun";
import X from "@lucide/solid/icons/x";
import { appModeState, appModeStore, type AppMode } from "../../store/appModeStore";
import { analysisState, analysisStore } from "../../store/analysisStore";
import { mongoState, mongoStore } from "../../store/mongoStore";
import { nginxState, nginxStore } from "../../store/nginxStore";
import { cn } from "../../utils/cn";
import { MODE_THEME, MODES } from "../ui/theme";
import { labelClass } from "../ui/primitives";
import { scrollToSection } from "./actions";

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
          <svg viewBox="0 0 64 64" class="size-7 shrink-0" aria-hidden="true">
            <defs>
              <linearGradient
                id="brand-logo-out"
                x1="32"
                y1="32"
                x2="58"
                y2="12"
                gradientUnits="userSpaceOnUse"
              >
                <stop offset="0" stop-color="#f59e0b" />
                <stop offset="1" stop-color="#f43f5e" />
              </linearGradient>
            </defs>
            <g fill="none" stroke-width="6" stroke-linecap="round">
              <path d="M6 14c13 0 14 18 26 18" stroke="#3b82f6" />
              <path d="M6 50c13 0 14-18 26-18" stroke="#8b5cf6" />
              <path d="M6 32h26" stroke="#10b981" />
              <path d="M32 32h4c8 0 9-18 17-18" stroke="url(#brand-logo-out)" />
            </g>
            <circle cx="54" cy="14" r="6.5" fill="#f43f5e" />
            <circle cx="54" cy="14" r="2.5" fill="#fff" />
          </svg>
          <span class="text-[15px] font-semibold tracking-tight text-slate-900 dark:text-white">
            Log Analyzer
          </span>
          <button
            type="button"
            onClick={toggleTheme}
            aria-label={isDark() ? "Switch to light mode" : "Switch to dark mode"}
            title={isDark() ? "Switch to light mode" : "Switch to dark mode"}
            class="ml-auto rounded-md p-1.5 text-slate-500 hover:bg-slate-200 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-white"
          >
            <Dynamic component={isDark() ? Sun : Moon} class="size-4" aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={() => props.onClose()}
            aria-label="Close menu"
            class="rounded-md p-1 text-slate-500 hover:bg-slate-200 lg:hidden dark:hover:bg-slate-800"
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
      </aside>
    </>
  );
}
