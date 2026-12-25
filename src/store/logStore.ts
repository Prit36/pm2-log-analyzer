import type { LogFile } from "../logs/logFile";
import type { StoreApi } from "../utils/createStore";

/** The loaded logs of one kind, as their dashboard shows them. */
export type LogState<Report, Filters> = {
  /** The files that the logs are from. Pasted text has none. */
  files: LogFile[];
  result: Report | null;
  /** Whether there is something to show: a report can be empty. */
  hasData: boolean;
  filters: Filters;
  /** Shows other logs, or with `append` more of them; `files` are the new ones. */
  load: (result: Report, files: LogFile[], append: boolean) => void;
  setResult: (result: Report) => void;
  setFilters: (patch: Partial<Filters>) => void;
  resetFilters: () => void;
  clear: () => void;
};

type Options<State, Report, Filters> = {
  defaultFilters: Filters;
  /** What of the filters stays when the user resets them. */
  keep?: (filters: Filters) => Partial<Filters>;
  hasData: (result: Report) => boolean;
  /** What else changes when other logs are shown, or none. */
  onNewLogs: (state: State, append: boolean) => Partial<State>;
};

/** The part that the stores of all kinds have in common. */
export function logState<Report, Filters, State extends LogState<Report, Filters>>(
  set: StoreApi<State>["setState"],
  options: Options<State, Report, Filters>,
): LogState<Report, Filters> {
  const { defaultFilters, keep, hasData, onNewLogs } = options;
  type Patch = Partial<LogState<Report, Filters>>;
  // SAFETY: a part of `LogState` is a part of every state that extends it.
  const update = (patch: (state: State) => Patch) => set((state) => patch(state) as Partial<State>);
  return {
    files: [],
    result: null,
    hasData: false,
    filters: { ...defaultFilters },
    load: (result, files, append) =>
      update((state) => ({
        ...onNewLogs(state, append),
        files: append ? [...state.files, ...files] : files,
        result,
        hasData: hasData(result),
      })),
    setResult: (result) => update(() => ({ result, hasData: hasData(result) })),
    setFilters: (patch) => update(({ filters }) => ({ filters: { ...filters, ...patch } })),
    resetFilters: () =>
      update(({ filters }) => ({ filters: { ...defaultFilters, ...keep?.(filters) } })),
    clear: () =>
      update((state) => ({
        ...onNewLogs(state, false),
        files: [],
        result: null,
        hasData: false,
      })),
  };
}

/** A dashboard with one view at a time, and a drawer about one of its rows. */
export type ViewState<View, Selection> = {
  activeView: View;
  /** The open drawer, last, and the ones it was reached through. */
  drawer: Selection[];
  setActiveView: (view: View) => void;
  /** Opens the drawer afresh; null closes it. */
  select: (selection: Selection | null) => void;
  /** Goes one level deeper from the open drawer. */
  drill: (selection: Selection) => void;
  drawerBack: () => void;
};

export function viewState<View, Selection>(
  set: StoreApi<ViewState<View, Selection>>["setState"],
  activeView: View,
): ViewState<View, Selection> {
  return {
    activeView,
    drawer: [],
    setActiveView: (view) => set({ activeView: view, drawer: [] }),
    select: (selection) => set({ drawer: selection ? [selection] : [] }),
    drill: (selection) => set(({ drawer }) => ({ drawer: [...drawer, selection] })),
    drawerBack: () => set(({ drawer }) => ({ drawer: drawer.slice(0, -1) })),
  };
}
