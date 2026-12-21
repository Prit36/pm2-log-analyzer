import { reactive } from "./reactive";
import { createStore } from "./createStore";

export const DATE_FORMATS = ["monthDay", "dayMonth", "dmy", "mdy", "dots", "iso"] as const;
export type DateFormat = "system" | (typeof DATE_FORMATS)[number];

export const NUMBER_LOCALES = ["en-US", "en-IN", "de-DE", "fr-FR", "de-CH"] as const;

export type Preferences = {
  dateFormat: DateFormat;
  clock: "24" | "12";
  /** "system", or the locale whose digit grouping and decimal mark are used. */
  numbers: string;
  /** Response times: seconds from 1 s on, or always milliseconds. */
  latency: "auto" | "ms";
  rows: "comfortable" | "compact";
  /** Whether the Clients tab may send public IP addresses to country.is. */
  ipLookup: boolean;
};

export const DEFAULT_PREFERENCES: Preferences = {
  dateFormat: "system",
  clock: "24",
  numbers: "system",
  latency: "auto",
  rows: "comfortable",
  ipLookup: true,
};

function isValidLocale(value: unknown): value is string {
  if (typeof value !== "string" || !value) return false;
  if (value === "system") return true;
  try {
    return Intl.NumberFormat.supportedLocalesOf(value).length > 0;
  } catch {
    return false;
  }
}

function mergePreferences(saved: unknown, current: PreferencesState): PreferencesState {
  if (typeof saved !== "object" || saved === null) return current;
  const s = saved as Partial<Record<keyof Preferences, unknown>>;
  return {
    ...current,
    dateFormat:
      s.dateFormat === "system" ||
      DATE_FORMATS.includes(s.dateFormat as (typeof DATE_FORMATS)[number])
        ? (s.dateFormat as DateFormat)
        : current.dateFormat,
    clock: s.clock === "24" || s.clock === "12" ? s.clock : current.clock,
    numbers: isValidLocale(s.numbers) ? s.numbers : current.numbers,
    latency: s.latency === "auto" || s.latency === "ms" ? s.latency : current.latency,
    rows: s.rows === "comfortable" || s.rows === "compact" ? s.rows : current.rows,
    ipLookup: typeof s.ipLookup === "boolean" ? s.ipLookup : current.ipLookup,
    open: false,
  };
}

type PreferencesState = Preferences & {
  open: boolean;
  setPreferences: (patch: Partial<Preferences>) => void;
  setOpen: (open: boolean) => void;
};

export const preferencesStore = createStore<PreferencesState>(
  (set) => ({
    ...DEFAULT_PREFERENCES,
    open: false,
    setPreferences: (patch) => set(patch),
    setOpen: (open) => set({ open }),
  }),
  {
    name: "log-analyzer-preferences",
    // Opening the dialog is not a preference.
    partialize: (state) => ({ ...state, open: false }),
    merge: mergePreferences,
  },
);

export const preferencesState = reactive(preferencesStore);
