import { For, Show } from "solid-js";
import type { JSX } from "@solidjs/web";

export type RankedItem = {
  key: string;
  label: JSX.Element;
  title: string;
  value: number;
  /** The bar's value, printed at its end. */
  display: string;
  /** Secondary detail under the label. */
  detail?: string;
};

const ROW = "flex w-full flex-col gap-1 rounded-md px-1.5 py-1.5 text-left";

/** Ranked horizontal bars as rows; selecting a row calls `onSelect` with its key. */
export function RankedBars(props: {
  items: RankedItem[];
  color: string;
  onSelect?: (key: string) => void;
  height?: number;
}) {
  const max = () => {
    let max = 1e-9;
    for (const item of props.items) if (item.value > max) max = item.value;
    return max;
  };
  return (
    <ol
      class="overflow-y-auto"
      style={props.height ? { "max-height": `${props.height}px` } : undefined}
    >
      <For each={props.items} keyed={(item) => item.key}>
        {(item) => {
          const body = () => (
            <>
              <span class="flex items-center gap-3">
                <span class="flex min-w-0 flex-1 items-center gap-2">{item().label}</span>
                <span class="shrink-0 font-mono-data text-[12px] font-semibold text-slate-900 tabular-nums dark:text-slate-100">
                  {item().display}
                </span>
              </span>
              <span class="flex items-center gap-3">
                <span class="relative h-1.5 min-w-12 flex-1 rounded-full bg-slate-100 dark:bg-slate-800">
                  <span
                    class="absolute inset-y-0 left-0 rounded-full"
                    style={{
                      width: `${Math.max(1, (item().value / max()) * 100)}%`,
                      background: props.color,
                    }}
                  />
                </span>
                <Show when={item().detail}>
                  <span class="shrink-0 text-[11px] text-slate-500 tabular-nums dark:text-slate-400">
                    {item().detail}
                  </span>
                </Show>
              </span>
            </>
          );
          return (
            <li>
              <Show
                when={props.onSelect}
                fallback={
                  <div title={item().title} class={ROW}>
                    {body()}
                  </div>
                }
              >
                {(select) => (
                  <button
                    type="button"
                    title={item().title}
                    onClick={() => select()(item().key)}
                    class={`${ROW} transition-colors hover:bg-slate-50 dark:hover:bg-slate-800/60`}
                  >
                    {body()}
                  </button>
                )}
              </Show>
            </li>
          );
        }}
      </For>
    </ol>
  );
}
