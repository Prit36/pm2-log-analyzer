import { For } from "solid-js";
import ArrowUp from "@lucide/solid/icons/arrow-up";
import { cn } from "../../utils/cn";
import type { ModeTheme } from "./theme";

const SHEET =
  "absolute top-0 left-1/2 flex h-20 w-16 -translate-x-1/2 flex-col gap-1.5 rounded-lg border border-slate-200 bg-white p-2 shadow-sm transition-transform duration-200 ease-out motion-reduce:transition-none dark:border-slate-700 dark:bg-slate-800";

/** Three log files fanned out, the front one in the mode's colour; they spread on hover. */
export function FileSheets(props: { theme: ModeTheme }) {
  return (
    <span class="relative block h-[5.5rem] w-40" aria-hidden="true">
      <span
        class={cn(
          SHEET,
          "translate-y-1.5 -translate-x-[5.25rem] -rotate-12 group-hover:-translate-x-[5.75rem] group-hover:-rotate-[16deg]",
        )}
      >
        <SheetLines widths={[70, 100, 55, 85]} class="bg-slate-200 dark:bg-slate-600" />
      </span>
      <span
        class={cn(
          SHEET,
          "translate-x-5 translate-y-1.5 rotate-12 group-hover:translate-x-7 group-hover:rotate-[16deg]",
        )}
      >
        <SheetLines widths={[90, 60, 100, 45]} class="bg-slate-200 dark:bg-slate-600" />
      </span>
      <span class={cn(SHEET, "shadow-md group-hover:-translate-y-1")}>
        <SheetLines widths={[60, 100, 80, 40]} class={props.theme.bar} />
        <span
          class={cn(
            "absolute -bottom-2.5 left-1/2 flex size-7 -translate-x-1/2 items-center justify-center rounded-full ring-4 ring-slate-50 transition-colors duration-200 dark:ring-slate-950",
            props.theme.solid,
          )}
        >
          <ArrowUp class="size-4" stroke-width={2.5} />
        </span>
      </span>
    </span>
  );
}

function SheetLines(props: { widths: number[]; class: string }) {
  return (
    <For each={props.widths}>
      {(w) => (
        <span
          class={cn("h-1 rounded-full transition-colors duration-200", props.class)}
          style={{ width: `${w}%` }}
        />
      )}
    </For>
  );
}
