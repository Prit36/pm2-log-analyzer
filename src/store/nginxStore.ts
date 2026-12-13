import { reactive } from "./reactive";
import { createStore } from "./createStore";
import { DEFAULT_NGINX_FILTERS } from "../nginx/types";
import type { NginxFilters, NginxFocus, NginxFocusField, NginxResult } from "../nginx/types";
import type { ParseProgress, SourceKind } from "./analysisStore";
import { resolveIps } from "../nginx/ipLookup";

export type NginxSource = { name: string; size: number };

export const NGINX_VIEWS = [
  "endpoints",
  "errors",
  "traffic",
  "clients",
  "referrers",
  "userAgents",
] as const;
export type NginxView = (typeof NGINX_VIEWS)[number];

/** What the detail drawer is about: a value, a status, or a status within a value. */
export type NginxSelection = {
  kind: NginxFocusField | "status";
  /** Finds the row in its table. */
  key: string;
  focus?: NginxFocus;
  status?: number;
};

type NginxStoreState = {
  sourceKind: SourceKind;
  fileName: string | null;
  fileNames: string[];
  fileSize: number | null;
  sources: NginxSource[];
  hasData: boolean;
  result: NginxResult | null;
  isParsing: boolean;
  isWorkerReady: boolean;
  progress: ParseProgress | null;
  error: string | null;
  filters: NginxFilters;
  activeView: NginxView;
  /** The open drawer, last, and the ones it was reached through. */
  drawer: NginxSelection[];
  pasteOpen: boolean;
  toast: string | null;
  setWorkerReady: (ready: boolean) => void;
  setParsing: (parsing: boolean) => void;
  setProgress: (progress: ParseProgress | null) => void;
  setResult: (result: NginxResult | null) => void;
  setError: (error: string | null) => void;
  setSourceFile: (name: string, size: number) => void;
  setSourceFiles: (sources: NginxSource[]) => void;
  appendSourceFiles: (sources: NginxSource[]) => void;
  setLoadedFiles: (files: File[]) => File[];
  appendLoadedFiles: (files: File[]) => File[];
  setSourcePaste: () => void;
  setFilters: (patch: Partial<NginxFilters>) => void;
  resetFilters: () => void;
  setActiveView: (view: NginxView) => void;
  /** Opens the drawer afresh; null closes it. */
  select: (selection: NginxSelection | null) => void;
  /** Goes one level deeper from the open drawer. */
  drill: (selection: NginxSelection) => void;
  drawerBack: () => void;
  setPasteOpen: (open: boolean) => void;
  showToast: (message: string) => void;
  clearToast: () => void;
  clearAnalysis: () => void;
};

let toastTimer: ReturnType<typeof setTimeout> | null = null;

function sourceState(sources: NginxSource[]) {
  return {
    sourceKind: "file" as const,
    sources,
    fileNames: sources.map((source) => source.name),
    fileName:
      sources.length === 1
        ? sources[0]!.name
        : `${sources.length} Nginx log files (${sources[0]?.name ?? ""}, ...)`,
    fileSize: sources.reduce((sum, source) => sum + source.size, 0),
    pasteOpen: false,
  };
}

export const nginxStore = createStore<NginxStoreState>(
  (set, get) => ({
    sourceKind: "none",
    sources: [],
    fileName: null,
    fileNames: [],
    fileSize: null,
    hasData: false,
    result: null,
    isParsing: false,
    isWorkerReady: false,
    progress: null,
    error: null,
    filters: { ...DEFAULT_NGINX_FILTERS },
    activeView: "endpoints",
    drawer: [],
    pasteOpen: false,
    toast: null,
    setWorkerReady: (ready) => set({ isWorkerReady: ready }),
    setParsing: (parsing) => set({ isParsing: parsing }),
    setProgress: (progress) => set({ progress }),
    setResult: (result) => {
      set({ result, hasData: result !== null && result.diagnostics.totalLines > 0 });
      if (result && get().activeView === "clients")
        void resolveIps(result.clients.map((row) => row.value));
    },
    setError: (error) => set({ error }),
    setSourceFile: (name, size) => set(sourceState([{ name, size }])),
    setSourceFiles: (sources) => set(sourceState(sources)),
    appendSourceFiles: (sources) => set(sourceState([...get().sources, ...sources])),
    setLoadedFiles: (files) => {
      set(sourceState(files.map((file) => ({ name: file.name, size: file.size }))));
      return files;
    },
    appendLoadedFiles: (files) => {
      set(
        sourceState([
          ...get().sources,
          ...files.map((file) => ({ name: file.name, size: file.size })),
        ]),
      );
      return files;
    },
    setSourcePaste: () =>
      set({
        sourceKind: "paste",
        sources: [],
        fileName: null,
        fileNames: [],
        fileSize: null,
        pasteOpen: false,
      }),
    setFilters: (patch) => set({ filters: { ...get().filters, ...patch } }),
    resetFilters: () => set({ filters: { ...DEFAULT_NGINX_FILTERS, ...lasting(get().filters) } }),
    select: (selection) => set({ drawer: selection ? [selection] : [] }),
    drill: (selection) => set({ drawer: [...get().drawer, selection] }),
    drawerBack: () => set({ drawer: get().drawer.slice(0, -1) }),
    setActiveView: (activeView) => {
      set({ activeView, drawer: [] });
      document.getElementById("main")?.scrollTo(0, 0);
      const clients = get().result?.clients;
      if (activeView === "clients" && clients) void resolveIps(clients.map((row) => row.value));
    },
    setPasteOpen: (pasteOpen) => set({ pasteOpen }),
    showToast: (toast) => {
      if (toastTimer) clearTimeout(toastTimer);
      set({ toast });
      toastTimer = setTimeout(() => set({ toast: null }), 3200);
    },
    clearToast: () => {
      if (toastTimer) clearTimeout(toastTimer);
      set({ toast: null });
    },
    clearAnalysis: () =>
      set({
        sourceKind: "none",
        sources: [],
        fileName: null,
        fileNames: [],
        fileSize: null,
        hasData: false,
        result: null,
        isParsing: false,
        progress: null,
        error: null,
        drawer: [],
        pasteOpen: false,
      }),
  }),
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
function restore(saved: unknown): Pick<NginxStoreState, "activeView" | "filters"> {
  // SAFETY: localStorage holds what `partialize` wrote, or an older version's shape; every
  // field is checked before use.
  const { activeView, filters } = saved as Partial<NginxStoreState>;
  const modes: NginxFilters["normalizeMode"][] = ["collapseIds", "stripQuery", "exact"];
  return {
    activeView: NGINX_VIEWS.find((view) => view === activeView) ?? "endpoints",
    filters: {
      ...DEFAULT_NGINX_FILTERS,
      normalizeMode: modes.find((mode) => mode === filters?.normalizeMode) ?? "collapseIds",
      metric: filters?.metric === "upstream" ? "upstream" : "request",
      topN: Number(filters?.topN) || DEFAULT_NGINX_FILTERS.topN,
    },
  };
}
