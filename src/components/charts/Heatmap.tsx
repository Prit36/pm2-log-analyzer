import { createMemo, createSignal, For, Show } from "solid-js";
import { cn } from "../../utils/cn";
import { formatHour } from "../../preferences/dates";
import { FloatingTooltip, TooltipCard, type TooltipRow } from "./kit";
import { HOUR_MS } from "../../preferences/timeBuckets";

export type HeatmapRow = {
  key: string;
  label: string;
  /** 24 values, one per hour; null where there is no data. */
  cells: (number | null)[];
};

type Hover = { row: number; hour: number; x: number; y: number; cell: number; width: number };

const HOURS = Array.from({ length: 24 }, (_, hour) => hour);
/** "15" or "3 PM". */
const hourTick = (hour: number) => formatHour(hour * HOUR_MS).replace(":00", "");
const STEPS = [0.06, 0.3, 0.55, 0.8, 1];

/**
 * Day × hour grid shaded by one hue: the stronger the cell, the higher its value.
 * `details` supplies the tooltip rows for a cell. One delegated pointer handler serves
 * every cell.
 */
export function Heatmap(props: {
  rows: HeatmapRow[];
  color: string;
  format: (value: number) => string;
  details: (row: HeatmapRow, hour: number) => { title: string; rows: TooltipRow[] };
  testId?: string;
}) {
  const [hover, setHover] = createSignal<Hover | null>(null);
  const max = createMemo(() => {
    let max = 0;
    for (const row of props.rows) for (const v of row.cells) if (v != null && v > max) max = v;
    return max;
  });
  const cellHeight = () => (props.rows.length > 21 ? 12 : props.rows.length > 10 ? 16 : 22);
  const tip = createMemo(() => {
    const h = hover();
    const row = h ? props.rows[h.row] : undefined;
    return h && row ? { ...h, ...props.details(row, h.hour) } : null;
  });

  const track = (e: PointerEvent & { currentTarget: HTMLDivElement }) => {
    const cell = e.target instanceof HTMLElement ? e.target.closest("[data-cell]") : null;
    if (!(cell instanceof HTMLElement)) return setHover(null);
    const row = Number(cell.dataset.row);
    const hour = Number(cell.dataset.hour);
    const current = hover();
    if (current && current.row === row && current.hour === hour) return;
    const box = cell.getBoundingClientRect();
    const parent = e.currentTarget.getBoundingClientRect();
    setHover({
      row,
      hour,
      x: box.left - parent.left + box.width / 2,
      y: box.top - parent.top,
      cell: box.width,
      width: parent.width,
    });
  };

  return (
    <div
      class="relative px-1.5 pb-1"
      data-testid={props.testId}
      onPointerMove={track}
      onPointerLeave={() => setHover(null)}
    >
      <div
        class="grid gap-[2px]"
        style={{ "grid-template-columns": "4.5rem repeat(24, minmax(0, 1fr))" }}
      >
        <span />
        <For each={HOURS}>
          {(hour) => (
            <span class="flex justify-center text-[11px] whitespace-nowrap text-slate-500 tabular-nums dark:text-slate-400">
              {hour % 3 === 0 ? hourTick(hour) : ""}
            </span>
          )}
        </For>
        <For each={props.rows} keyed={(row) => row.key}>
          {(row, rowIndex) => (
            <div class="contents">
              <span class="self-center truncate pr-1 text-[11px] leading-none text-slate-500 tabular-nums dark:text-slate-400">
                {row().label}
              </span>
              <For each={row().cells}>
                {(value, hour) => (
                  <span
                    data-cell
                    data-row={rowIndex()}
                    data-hour={hour()}
                    aria-label={`${row().label} ${formatHour(hour() * HOUR_MS)} ${
                      value == null ? "no data" : props.format(value)
                    }`}
                    class={cn(
                      "rounded-[3px]",
                      value == null && "bg-slate-100/70 dark:bg-slate-800/50",
                    )}
                    style={{
                      height: `${cellHeight()}px`,
                      background:
                        value == null || max() === 0
                          ? undefined
                          : `color-mix(in srgb, ${props.color} ${Math.round(6 + (value / max()) * 94)}%, transparent)`,
                    }}
                  />
                )}
              </For>
            </div>
          )}
        </For>
      </div>
      <div class="mt-2 flex items-center justify-end gap-1.5 text-[11px] text-slate-500 dark:text-slate-400">
        <span>Less</span>
        <For each={STEPS}>
          {(step) => (
            <span
              class="size-2.5 rounded-[2px]"
              style={{
                background: `color-mix(in srgb, ${props.color} ${step * 100}%, transparent)`,
              }}
            />
          )}
        </For>
        <span>More · max {props.format(max())}</span>
      </div>
      <Show when={tip()}>
        {(t) => (
          <>
            <span
              aria-hidden="true"
              class="pointer-events-none absolute rounded-[3px] ring-2 ring-slate-900/70 dark:ring-white/80"
              style={{
                left: `${t().x}px`,
                top: `${t().y}px`,
                width: `${t().cell}px`,
                height: `${cellHeight()}px`,
                transform: "translateX(-50%)",
              }}
            />
            <FloatingTooltip x={t().x} y={Math.max(0, t().y - 40)} width={t().width}>
              <TooltipCard title={t().title} rows={t().rows} />
            </FloatingTooltip>
          </>
        )}
      </Show>
    </div>
  );
}
