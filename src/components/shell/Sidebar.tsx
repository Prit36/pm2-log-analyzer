import { For, onCleanup, Show } from "solid-js";
import { Dynamic } from "@solidjs/web";
import { LOG_KINDS, type LogKind } from "../../logs/kind";
import { formatCompact } from "../../preferences/numbers";
import { preferencesStore } from "../../preferences/preferences";
import { isDark, setTheme } from "../../preferences/theme";
import { appState, appStore } from "../../store/appStore";
import { LOG_STATES } from "../../store/stores";
import { cn } from "../../utils/cn";
import { Moon, Settings, Sun, X } from "../ui/icons";
import { Presence } from "../ui/Presence";
import { KIND_THEME } from "../ui/theme";
import { DASHBOARDS } from "./dashboards";

const { setMode } = appStore.getState();

/** Empty until there are logs, so an idle row is just its name. */
function statusLine(kind: LogKind): string {
  const { importPercent } = appState;
  if (importPercent !== null) return `Parsing… ${importPercent}%`;
  return LOG_STATES[kind].hasData ? DASHBOARDS[kind].summary() : "";
}

function KindNav(props: { kind: LogKind }) {
  const { kind } = props;
  const theme = KIND_THEME[kind];
  const { nav } = DASHBOARDS[kind];
  const active = () => appState.mode === kind;

  return (
    <li>
      <button
        type="button"
        data-testid={`app-switcher-${kind}`}
        aria-current={active() ? "page" : undefined}
        onClick={() => setMode(kind)}
        class={cn(
          "flex h-11 w-full items-center gap-2.5 rounded-xl px-2 text-left transition-colors",
          active()
            ? theme.soft
            : "text-slate-700 hover:bg-slate-50 dark:text-slate-300 dark:hover:bg-slate-800/60",
        )}
      >
        <span
          class={cn(
            "flex size-7 shrink-0 items-center justify-center rounded-lg transition-colors",
            active() ? theme.solid : theme.soft,
          )}
        >
          <theme.Icon class="size-4" aria-hidden="true" />
        </span>
        <span class="min-w-0 flex-1">
          <span class="block text-sm font-semibold">{theme.label}</span>
          <Show when={statusLine(kind)}>
            <span class="block animate-fade truncate text-xs text-slate-500 tabular-nums dark:text-slate-400">
              {statusLine(kind)}
            </span>
          </Show>
        </span>
      </button>
      <Show when={LOG_STATES[kind].hasData}>
        <div
          inert={!active()}
          class={cn(
            "grid transition-[grid-template-rows,opacity] duration-200 ease-swift",
            active() ? "grid-rows-[1fr]" : "grid-rows-[0fr] opacity-0",
          )}
        >
          <div class="min-h-0 overflow-hidden">
            <ul class="slide-highlight mt-1 mb-1 ml-9.5 space-y-0.5 before:rounded-md before:bg-slate-100 dark:before:bg-slate-800">
              <For each={nav.items}>
                {(item) => {
                  const selected = () => nav.active() === item.key;
                  const count = () => item.count?.();
                  return (
                    <Show when={item.isVisible?.() ?? true}>
                      <li>
                        <button
                          type="button"
                          aria-current={selected() ? "page" : undefined}
                          onClick={() => item.onSelect()}
                          class={cn(
                            "flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-[13px] transition-colors focus-visible:-outline-offset-2",
                            selected()
                              ? cn("font-semibold", theme.text)
                              : "text-slate-600 hover:bg-slate-50 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800/60 dark:hover:text-slate-100",
                          )}
                        >
                          <span class="truncate">{item.label}</span>
                          <Show when={count() != null}>
                            <span class="shrink-0 text-xs text-slate-500 tabular-nums dark:text-slate-500">
                              {formatCompact(count() ?? 0)}
                            </span>
                          </Show>
                        </button>
                      </li>
                    </Show>
                  );
                }}
              </For>
            </ul>
          </div>
        </div>
      </Show>
    </li>
  );
}

export function Brand() {
  return (
    <>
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
    </>
  );
}

const iconButton =
  "rounded-md p-1.5 text-slate-500 transition hover:bg-slate-200 hover:text-slate-900 active:scale-[0.94] dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-white";

/** The theme toggle and preferences, at the right of the top row. */
function AppControls() {
  return (
    <div class="ml-auto flex items-center">
      <button
        type="button"
        onClick={() => setTheme(isDark() ? "light" : "dark")}
        aria-label={isDark() ? "Switch to light mode" : "Switch to dark mode"}
        title={isDark() ? "Switch to light mode" : "Switch to dark mode"}
        class={iconButton}
      >
        <Dynamic component={isDark() ? Sun : Moon} class="size-4" aria-hidden="true" />
      </button>
      <button
        type="button"
        data-testid="open-preferences"
        onClick={() => preferencesStore.getState().setOpen(true)}
        aria-label="Preferences"
        title="Preferences (Ctrl+,)"
        class={iconButton}
      >
        <Settings class="size-4" aria-hidden="true" />
      </button>
    </div>
  );
}

/**
 * Replaces the sidebar until logs are loaded; the start page has the name and log type tabs. It
 * floats over the page, so the start page drawing runs up to the window edge.
 */
export function StartBar() {
  return (
    <header class="fixed top-0 right-0 z-10 flex h-15 items-center px-5">
      <AppControls />
    </header>
  );
}

export function Sidebar(props: { open: boolean; onClose: () => void }) {
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape") props.onClose();
  };
  window.addEventListener("keydown", onKeyDown);
  onCleanup(() => window.removeEventListener("keydown", onKeyDown));
  return (
    <>
      <Presence when={props.open}>
        {() => (
          <button
            type="button"
            aria-label="Close menu"
            onClick={() => props.onClose()}
            class="panel-scrim fixed inset-0 z-40 bg-slate-950/40 backdrop-blur-[1px] lg:hidden"
          />
        )}
      </Presence>
      <aside
        class={cn(
          "fixed inset-y-0 left-0 z-50 flex w-72 flex-col bg-slate-50 transition-transform duration-200 ease-swift lg:static lg:z-auto lg:w-56 lg:translate-x-0 lg:animate-fade lg:bg-transparent dark:bg-[#0d1220] dark:lg:bg-transparent",
          props.open ? "translate-x-0" : "-translate-x-full",
        )}
        onClick={(e) => {
          if (
            e.target instanceof Element &&
            e.target.closest(
              "[data-testid^=app-switcher], [data-testid=open-preferences], li li button",
            )
          )
            props.onClose();
        }}
      >
        <div class="flex h-15 shrink-0 items-center gap-2.5 pr-3 pl-5 lg:pr-1">
          <Brand />
          <AppControls />
          <button
            type="button"
            onClick={() => props.onClose()}
            aria-label="Close menu"
            class="rounded-md p-1 text-slate-500 transition-colors hover:bg-slate-200 lg:hidden dark:hover:bg-slate-800"
          >
            <X class="size-4" aria-hidden="true" />
          </button>
        </div>

        <nav aria-label="Log sources" class="min-h-0 flex-1 overflow-y-auto px-3 pb-3 lg:pr-0">
          <ul class="space-y-1 rounded-2xl border border-slate-200 bg-white p-2 dark:border-slate-800 dark:bg-slate-900">
            <For each={LOG_KINDS}>{(kind) => <KindNav kind={kind} />}</For>
          </ul>
        </nav>
      </aside>
    </>
  );
}
