import { reactive } from "./reactive";
import { createStore } from "./createStore";
import {
  DEFAULT_MONGO_FILTERS,
  MONGO_ISSUES,
  MONGO_ORDERS,
  type MongoAggregationResult,
  type MongoDetailKind,
  type MongoFilters,
  type MongoOperation,
  type MongoSuggestion,
} from "../mongo/types";
import type { ParseProgress, SourceKind } from "./analysisStore";

export const MONGO_VIEWS = [
  "queries",
  "operations",
  "indexes",
  "collections",
  "users",
  "clients",
  "events",
] as const;
export type MongoActiveView = (typeof MONGO_VIEWS)[number];

/** What the detail drawer is about. */
export type MongoSelection =
  | { kind: MongoDetailKind; key: string }
  | { kind: "suggestion"; key: string; suggestion: MongoSuggestion }
  | { kind: "operation"; key: string; operation: MongoOperation }
  | { kind: "event"; key: string };

type MongoStoreState = {
  sourceKind: SourceKind;
  fileName: string | null;
  fileNames: string[];
  fileSize: number | null;
  loadedFiles: File[];
  hasData: boolean;
  result: MongoAggregationResult | null;
  isParsing: boolean;
  isWorkerReady: boolean;
  progress: ParseProgress | null;
  error: string | null;
  filters: MongoFilters;
  toast: string | null;
  pasteOpen: boolean;
  /** The open drawer, last, and the ones it was reached through. */
  drawer: MongoSelection[];
  activeView: MongoActiveView;

  setWorkerReady: (ready: boolean) => void;
  setParsing: (parsing: boolean) => void;
  setProgress: (progress: ParseProgress | null) => void;
  setResult: (result: MongoAggregationResult | null) => void;
  setError: (error: string | null) => void;
  setSourceFile: (name: string, size: number) => void;
  setSourceFiles: (files: { name: string; size: number }[]) => void;
  setLoadedFiles: (files: File[]) => File[];
  appendLoadedFiles: (files: File[]) => File[];
  setSourcePaste: () => void;
  setFilters: (patch: Partial<MongoFilters>) => void;
  /** Opens the drawer afresh; null closes it. */
  select: (selection: MongoSelection | null) => void;
  /** Goes one level deeper from the open drawer. */
  drill: (selection: MongoSelection) => void;
  drawerBack: () => void;
  setActiveView: (view: MongoActiveView) => void;
  showToast: (message: string) => void;
  clearToast: () => void;
  setPasteOpen: (open: boolean) => void;
  resetFilters: () => void;
  clearAnalysis: () => void;
};

let toastTimer: ReturnType<typeof setTimeout> | null = null;

export const mongoStore = createStore<MongoStoreState>(
  (set, get) => ({
    sourceKind: "none",
    fileName: null,
    fileNames: [],
    fileSize: null,
    loadedFiles: [],
    hasData: false,
    result: null,
    isParsing: false,
    isWorkerReady: false,
    progress: null,
    error: null,
    filters: { ...DEFAULT_MONGO_FILTERS },
    toast: null,
    pasteOpen: false,
    drawer: [],
    activeView: "queries",

    setWorkerReady: (ready) => set({ isWorkerReady: ready }),
    setParsing: (parsing) => set({ isParsing: parsing }),
    setProgress: (progress) => set({ progress }),
    setResult: (result) =>
      set({
        result,
        hasData: result !== null && result.totalLines > 0,
      }),
    setError: (error) => set({ error }),

    setSourceFile: (name, size) =>
      set({
        sourceKind: "file",
        fileName: name,
        fileNames: [name],
        fileSize: size,
        pasteOpen: false,
      }),

    setSourceFiles: (files) => {
      const totalSize = files.reduce((acc, f) => acc + f.size, 0);
      const names = files.map((f) => f.name);
      const displayName =
        files.length === 1
          ? files[0]!.name
          : `${files.length} MongoDB log files (${files[0]!.name}, ...)`;
      set({
        sourceKind: "file",
        fileName: displayName,
        fileNames: names,
        fileSize: totalSize,
        pasteOpen: false,
      });
    },

    setLoadedFiles: (files) => {
      const totalSize = files.reduce((acc, f) => acc + f.size, 0);
      const names = files.map((f) => f.name);
      const displayName =
        files.length === 1 ? files[0]!.name : `${files.length} log files (${files[0]!.name}, ...)`;
      set({
        sourceKind: "file",
        fileName: displayName,
        fileNames: names,
        fileSize: totalSize,
        loadedFiles: files,
        pasteOpen: false,
        drawer: [],
      });
      return files;
    },

    appendLoadedFiles: (newFiles) => get().setLoadedFiles([...get().loadedFiles, ...newFiles]),

    setSourcePaste: () =>
      set({
        sourceKind: "paste",
        fileName: null,
        fileNames: [],
        fileSize: null,
        loadedFiles: [],
        drawer: [],
      }),

    setFilters: (patch) => set({ filters: { ...get().filters, ...patch } }),

    select: (selection) => set({ drawer: selection ? [selection] : [] }),
    drill: (selection) => set({ drawer: [...get().drawer, selection] }),
    drawerBack: () => set({ drawer: get().drawer.slice(0, -1) }),
    setActiveView: (view) => {
      set({ activeView: view, drawer: [] });
      document.getElementById("main")?.scrollTo(0, 0);
    },

    showToast: (message) => {
      if (toastTimer) clearTimeout(toastTimer);
      set({ toast: message });
      toastTimer = setTimeout(() => {
        set({ toast: null });
      }, 3200);
    },

    clearToast: () => {
      if (toastTimer) clearTimeout(toastTimer);
      set({ toast: null });
    },

    setPasteOpen: (open) => set({ pasteOpen: open }),

    resetFilters: () => set({ filters: { ...DEFAULT_MONGO_FILTERS, order: get().filters.order } }),

    clearAnalysis: () =>
      set({
        sourceKind: "none",
        fileName: null,
        fileNames: [],
        fileSize: null,
        loadedFiles: [],
        hasData: false,
        result: null,
        progress: null,
        error: null,
        isParsing: false,
        pasteOpen: false,
        drawer: [],
      }),
  }),
  {
    name: "mongo-analyzer-filters",
    // Only what means the same in every log: a saved collection or date would empty the next one.
    partialize: ({ activeView, filters: { issue, minDurationMs, order } }) => ({
      activeView,
      filters: { ...DEFAULT_MONGO_FILTERS, issue, minDurationMs, order },
    }),
    merge: (saved, current) => ({ ...current, ...restore(saved) }),
  },
);

export const mongoState = reactive(mongoStore);

/** The saved settings that this version still knows. */
function restore(saved: unknown): Pick<MongoStoreState, "activeView" | "filters"> {
  // SAFETY: localStorage holds what `partialize` wrote, or an older version's shape; every
  // field is checked before use.
  const { activeView, filters } = saved as Partial<MongoStoreState>;
  return {
    activeView: MONGO_VIEWS.find((view) => view === activeView) ?? "queries",
    filters: {
      ...DEFAULT_MONGO_FILTERS,
      issue: MONGO_ISSUES.find((issue) => issue === filters?.issue) ?? "all",
      minDurationMs: Number(filters?.minDurationMs) || 0,
      order: MONGO_ORDERS.find((order) => order === filters?.order) ?? "duration",
    },
  };
}
