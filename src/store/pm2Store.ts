import { DEFAULT_PM2_FILTERS, type Pm2Filters, type Pm2Result } from "../pm2/types";
import { createStore } from "../utils/createStore";
import { logState, type LogState } from "./logStore";
import { reactive } from "../utils/reactive";

type Pm2State = LogState<Pm2Result, Pm2Filters>;

export const pm2Store = createStore<Pm2State>(
  (set) =>
    logState(set, {
      defaultFilters: DEFAULT_PM2_FILTERS,
      hasData: ({ summary, cronSummary, unmatchedCount }) =>
        summary.matched > 0 || cronSummary.jobs > 0 || unmatchedCount > 0,
      // A day chosen in the logs before would empty the ones that replace them.
      onNewLogs: ({ filters }, append) =>
        append ? {} : { filters: { ...filters, dateFilter: "all" } },
    }),
  {
    name: "pm2-analyzer-filters",
    // Not the day: it would empty the next log. Older versions saved it.
    partialize: ({ filters }) => ({ filters: { ...filters, dateFilter: "all" } }),
    merge: (saved, current) => {
      // SAFETY: localStorage holds what `partialize` wrote.
      const { filters } = saved as Partial<Pm2State>;
      return { ...current, filters: { ...current.filters, ...filters, dateFilter: "all" } };
    },
  },
);

export const pm2State = reactive(pm2Store);
