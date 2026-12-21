import { reactive } from "./reactive";
import { createStore } from "./createStore";

export type AppMode = "pm2" | "mongo" | "nginx";

type AppModeState = {
  mode: AppMode;
  setMode: (mode: AppMode) => void;
  toggleMode: () => void;
};

export const appModeStore = createStore<AppModeState>(
  (set, get) => ({
    mode: "pm2",
    setMode: (mode: AppMode) => set({ mode }),
    toggleMode: () =>
      set({ mode: get().mode === "pm2" ? "mongo" : get().mode === "mongo" ? "nginx" : "pm2" }),
  }),
  {
    name: "app-analyzer-mode",
  },
);

export const appModeState = reactive(appModeStore);
