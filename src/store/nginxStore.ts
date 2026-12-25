import { NORMALIZE_MODES } from "../logs/requests";
import {
  DEFAULT_NGINX_FILTERS,
  type NginxFilters,
  type NginxResult,
  type NginxSelection,
} from "../nginx/types";
import { createStore } from "../utils/createStore";
import { logState, type LogState, viewState, type ViewState } from "./logStore";
import { reactive } from "../utils/reactive";

export const NGINX_VIEWS = [
  "endpoints",
  "errors",
  "traffic",
  "clients",
  "referrers",
  "userAgents",
] as const;
export type NginxView = (typeof NGINX_VIEWS)[number];

type NginxState = LogState<NginxResult, NginxFilters> & ViewState<NginxView, NginxSelection>;

export const nginxStore = createStore<NginxState>(
  (set, get) => {
    const logs = logState(set, {
      defaultFilters: DEFAULT_NGINX_FILTERS,
      keep: lasting,
      hasData: ({ diagnostics }: NginxResult) => diagnostics.totalLines > 0,
      onNewLogs: () => ({ drawer: [] }),
    });
    return {
      ...logs,
      ...viewState(set, "endpoints"),
      setFilters: (patch) => {
        if (!patch.normalizeMode) return logs.setFilters(patch);
        // Endpoints have other names under another grouping.
        const focus = get().filters.focus.filter(({ field }) => field !== "endpoint");
        logs.setFilters({ focus, ...patch });
        set({ drawer: [] });
      },
    };
  },
  {
    name: "nginx-analyzer-filters",
    // Only what means the same in every log: a saved search or day would empty the next one.
    partialize: ({ activeView, filters }) => ({
      activeView,
      filters: { ...DEFAULT_NGINX_FILTERS, ...lasting(filters) },
    }),
    merge: (saved, current) => ({ ...current, ...restore(saved) }),
  },
);

export const nginxState = reactive(nginxStore);

/** How the report is laid out, rather than which requests are in it. */
function lasting({ normalizeMode, metric, topN }: NginxFilters) {
  return { normalizeMode, metric, topN };
}

/** The saved settings that this version still knows. */
function restore(saved: unknown): Pick<NginxState, "activeView" | "filters"> {
  // SAFETY: localStorage holds what `partialize` wrote, or an older version's shape; every
  // field is checked before use.
  const { activeView, filters } = saved as Partial<NginxState>;
  return {
    activeView: NGINX_VIEWS.find((view) => view === activeView) ?? "endpoints",
    filters: {
      ...DEFAULT_NGINX_FILTERS,
      normalizeMode:
        NORMALIZE_MODES.find((mode) => mode === filters?.normalizeMode) ?? "collapseIds",
      metric: filters?.metric === "upstream" ? "upstream" : "request",
      topN: Number(filters?.topN) || DEFAULT_NGINX_FILTERS.topN,
    },
  };
}
