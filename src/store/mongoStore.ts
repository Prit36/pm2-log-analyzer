import {
  DEFAULT_MONGO_FILTERS,
  MONGO_ISSUES,
  MONGO_ORDERS,
  type MongoFilters,
  type MongoResult,
  type MongoSelection,
  type MongoUser,
  splitNamespace,
} from "../mongo/types";
import { toolLabel } from "../mongo/describe";
import { createStore } from "../utils/createStore";
import { logState, type LogState, viewState, type ViewState } from "./logStore";
import { reactive } from "../utils/reactive";

export const MONGO_VIEWS = [
  "queries",
  "operations",
  "indexes",
  "collections",
  "users",
  "clients",
  "events",
] as const;
export type MongoView = (typeof MONGO_VIEWS)[number];

type MongoState = LogState<MongoResult, MongoFilters> & ViewState<MongoView, MongoSelection>;

export const mongoStore = createStore<MongoState>(
  (set) => ({
    ...logState(set, {
      defaultFilters: DEFAULT_MONGO_FILTERS,
      keep: ({ order }) => ({ order }),
      hasData: ({ totalLines }) => totalLines > 0,
      onNewLogs: () => ({ drawer: [] }),
    }),
    ...viewState(set, "queries"),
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

/** Collection names leave the database out while the log only has one. */
export function collectionLabel(ns: string): string {
  const namespaces = mongoState.result?.options.collections ?? [];
  const first = splitNamespace(namespaces[0] ?? "").db;
  const { db, name } = splitNamespace(ns);
  const single = db === first && namespaces.every((other) => splitNamespace(other).db === first);
  return (single && name) || ns || "no collection";
}

/** The tools a user connected with, each once though several versions were in use. */
export function userTools(user: MongoUser): string[] {
  const drivers = mongoState.result?.drivers ?? [];
  return [...new Set(user.drivers.flatMap((i) => (drivers[i] ? toolLabel(drivers[i]) : [])))];
}

/** The saved settings that this version still knows. */
function restore(saved: unknown): Pick<MongoState, "activeView" | "filters"> {
  // SAFETY: localStorage holds what `partialize` wrote, or an older version's shape; every
  // field is checked before use.
  const { activeView, filters } = saved as Partial<MongoState>;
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
