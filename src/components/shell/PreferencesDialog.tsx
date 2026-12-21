import { For, Show } from "solid-js";
import type { JSX } from "@solidjs/web";
import { retryIpLookup } from "../../nginx/ipLookup";
import { analysisState, analysisStore, type Theme } from "../../store/analysisStore";
import {
  DATE_FORMATS,
  DEFAULT_PREFERENCES,
  NUMBER_LOCALES,
  preferencesState,
  preferencesStore,
  type Preferences,
} from "../../store/preferencesStore";
import { ariaBool } from "../../utils/aria";
import { cn } from "../../utils/cn";
import { formatFullDate } from "../../utils/dateTime";
import { decimal, formatNum } from "../../utils/format";
import { Dialog, ghostButtonClass, inputClass, Segmented } from "../ui/primitives";

const { setPreferences, setOpen } = preferencesStore.getState();
const { setTheme } = analysisStore.getState();

/** New Year's Eve: its day and month cannot be mistaken for each other. */
const SAMPLE_DAY = Date.UTC(new Date().getFullYear(), 11, 31);
const sampleNumber = (locale?: string) => new Intl.NumberFormat(locale).format(1_234_567.8);

const PICKED = "text-slate-900 dark:text-white";
const selectClass = cn(inputClass, "w-52 focus:border-blue-500 focus:ring-blue-500/20");

const changed = () =>
  analysisState.systemTheme ||
  analysisState.theme !== "light" ||
  // SAFETY: the defaults have exactly the keys of Preferences.
  (Object.keys(DEFAULT_PREFERENCES) as (keyof Preferences)[]).some(
    (key) => preferencesState[key] !== DEFAULT_PREFERENCES[key],
  );

function setIpLookup(ipLookup: boolean) {
  setPreferences({ ipLookup });
  if (ipLookup) retryIpLookup();
}

function reset() {
  const retry = !preferencesStore.getState().ipLookup;
  setPreferences(DEFAULT_PREFERENCES);
  setTheme("light");
  if (retry) retryIpLookup();
}

function Section(props: { title: string; children: JSX.Element }) {
  return (
    <section class="pt-3">
      <h3 class="pb-1 text-xs font-semibold text-slate-500 dark:text-slate-400">{props.title}</h3>
      {props.children}
    </section>
  );
}

function Row(props: { label: string; meta?: string; children: JSX.Element }) {
  return (
    <div class="flex min-h-12 flex-wrap items-center justify-between gap-x-4 gap-y-1.5 border-b border-slate-100 py-2 dark:border-slate-800">
      <span class="text-[13px] font-medium text-slate-800 dark:text-slate-200">
        {props.label}
        <Show when={props.meta}>
          <span class="ml-2 text-xs font-normal text-slate-500 dark:text-slate-400">
            {props.meta}
          </span>
        </Show>
      </span>
      {props.children}
    </div>
  );
}

export default function PreferencesDialog() {
  return (
    <Dialog
      label="Preferences"
      class="max-w-lg"
      onClose={() => setOpen(false)}
      title={
        <div class="flex h-8 flex-1 items-center justify-between">
          <h2 class="text-[15px] font-semibold text-slate-900 dark:text-white">Preferences</h2>
          <Show when={changed()}>
            <button
              type="button"
              data-testid="preferences-reset"
              onClick={reset}
              class={cn(ghostButtonClass, "h-7 animate-fade text-xs")}
            >
              Reset to defaults
            </button>
          </Show>
        </div>
      }
    >
      <div class="min-h-0 overflow-y-auto px-4 pb-4 [&>section>div:last-child]:border-b-0">
        <Section title="Appearance">
          <Row label="Theme">
            <Segmented<Theme | "system">
              label="Theme"
              value={analysisState.systemTheme ? "system" : analysisState.theme}
              onChange={setTheme}
              activeClass={PICKED}
              options={[
                { value: "light", label: "Light" },
                { value: "dark", label: "Dark" },
                { value: "system", label: "System" },
              ]}
            />
          </Row>
          <Row label="Table rows">
            <Segmented
              label="Table rows"
              value={preferencesState.rows}
              onChange={(rows) => setPreferences({ rows })}
              activeClass={PICKED}
              options={[
                { value: "comfortable", label: "Comfortable" },
                { value: "compact", label: "Compact" },
              ]}
            />
          </Row>
        </Section>
        <Section title="Date and time">
          <Row label="Date format">
            <select
              aria-label="Date format"
              data-testid="pref-date"
              class={selectClass}
              value={preferencesState.dateFormat}
              onChange={(e) => {
                const picked = e.currentTarget.value;
                setPreferences({
                  dateFormat: DATE_FORMATS.find((format) => format === picked) ?? "system",
                });
              }}
            >
              <option value="system">System ({formatFullDate(SAMPLE_DAY, "system")})</option>
              <For each={DATE_FORMATS}>
                {(format) => <option value={format}>{formatFullDate(SAMPLE_DAY, format)}</option>}
              </For>
            </select>
          </Row>
          <Row label="Time format">
            <Segmented
              label="Time format"
              value={preferencesState.clock}
              onChange={(clock) => setPreferences({ clock })}
              activeClass={PICKED}
              options={[
                { value: "24", label: "14:30", title: "24-hour" },
                { value: "12", label: "2:30 PM", title: "12-hour with AM and PM" },
              ]}
            />
          </Row>
        </Section>
        <Section title="Numbers">
          <Row label="Number format">
            <select
              aria-label="Number format"
              data-testid="pref-numbers"
              class={selectClass}
              value={preferencesState.numbers}
              onChange={(e) => setPreferences({ numbers: e.currentTarget.value })}
            >
              <option value="system">System ({sampleNumber()})</option>
              <For each={NUMBER_LOCALES}>
                {(locale) => <option value={locale}>{sampleNumber(locale)}</option>}
              </For>
            </select>
          </Row>
          <Row label="Response times">
            <Segmented
              label="Response times"
              value={preferencesState.latency}
              onChange={(latency) => setPreferences({ latency })}
              activeClass={PICKED}
              options={[
                { value: "auto", label: `${decimal("1.25")}s`, title: "Seconds from 1 s on" },
                { value: "ms", label: `${formatNum(1250)}ms`, title: "Milliseconds" },
              ]}
            />
          </Row>
        </Section>
        <Section title="Privacy">
          <Row label="Look up client locations" meta="country.is">
            <button
              type="button"
              role="switch"
              aria-label="Look up client locations"
              aria-checked={ariaBool(preferencesState.ipLookup)}
              onClick={() => setIpLookup(!preferencesState.ipLookup)}
              class={cn(
                "flex h-5 w-9 shrink-0 items-center rounded-full p-0.5 transition-colors",
                preferencesState.ipLookup ? "bg-blue-600" : "bg-slate-300 dark:bg-slate-700",
              )}
            >
              <span
                class={cn(
                  "size-4 rounded-full bg-white transition-transform duration-150 ease-swift",
                  preferencesState.ipLookup && "translate-x-4",
                )}
              />
            </button>
          </Row>
        </Section>
      </div>
    </Dialog>
  );
}
