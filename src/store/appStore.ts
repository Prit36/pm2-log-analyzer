import type { LogKind } from "../logs/kind";
import { createStore } from "../utils/createStore";
import { reactive } from "../utils/reactive";

const TOAST_MS = 3200;

type AppState = {
  /** The dashboard on the screen. */
  mode: LogKind;
  /** How much of the running import is done, or null without one. */
  importPercent: number | null;
  toast: string | null;
  pasteOpen: boolean;
  setMode: (mode: LogKind) => void;
  setImportPercent: (percent: number | null) => void;
  showToast: (message: string) => void;
  setPasteOpen: (open: boolean) => void;
};

let toastTimer: ReturnType<typeof setTimeout> | undefined;

export const appStore = createStore<AppState>(
  (set) => ({
    mode: "pm2",
    importPercent: null,
    toast: null,
    pasteOpen: false,
    setMode: (mode) => set({ mode }),
    setImportPercent: (importPercent) => set({ importPercent }),
    showToast: (toast) => {
      clearTimeout(toastTimer);
      set({ toast });
      toastTimer = setTimeout(() => set({ toast: null }), TOAST_MS);
    },
    setPasteOpen: (pasteOpen) => set({ pasteOpen }),
  }),
  {
    name: "app-analyzer-mode",
    partialize: ({ mode }) => ({ mode }),
  },
);

export const appState = reactive(appStore);
