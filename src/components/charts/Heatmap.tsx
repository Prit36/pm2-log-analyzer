import { useState } from "react";
import { cn } from "../../utils/cn";
import { TooltipCard, type TooltipRow } from "./kit";

export type HeatmapRow = {
  key: string;
  label: string;
  /** 24 values, one per hour; null where there is no data. */
  cells: (number | null)[];
};

type Hover = { row: number; hour: number; x: number; y: number };

const HOURS = Array.from({ length: 24 }, (_, hour) => hour);

/**
 * Day × hour grid shaded by one hue: the stronger the cell, the higher its value.
 * `details` supplies the tooltip rows for a cell.
 */
export function Heatmap({
  rows,
  color,
  format,
  details,
  testId,
}: {
  rows: HeatmapRow[];
  color: string;
  format: (value: number) => string;
  details: (row: HeatmapRow, hour: number) => { title: string; rows: TooltipRow[] };
  testId?: string;
}) {
  const [hover, setHover] = useState<Hover | null>(null);
  let max = 0;
  for (const row of rows) for (const v of row.cells) if (v != null && v > max) max = v;
  const cellHeight = rows.length > 21 ? 12 : rows.length > 10 ? 16 : 22;
  const tip = hover ? details(rows[hover.row]!, hover.hour) : null;

  return (
    <div
      data-heatmap
      className="relative px-1.5 pb-1"
      data-testid={testId}
      onMouseLeave={() => setHover(null)}
    >
      <div
        className="grid gap-[2px]"
        style={{ gridTemplateColumns: "4.5rem repeat(24, minmax(0, 1fr))" }}
      >
        <span />
        {HOURS.map((hour) => (
          <span
            key={hour}
            className="text-center text-[10px] text-slate-500 tabular-nums dark:text-slate-400"
          >
            {hour % 3 === 0 ? String(hour).padStart(2, "0") : ""}
          </span>
        ))}
        {rows.map((row, rowIndex) => (
          <div key={row.key} className="contents">
            <span className="truncate pr-1 text-[11px] leading-none text-slate-500 tabular-nums dark:text-slate-400 self-center">
              {row.label}
            </span>
            {row.cells.map((value, hour) => {
              const strength = value == null || max === 0 ? 0 : value / max;
              const active = hover?.row === rowIndex && hover.hour === hour;
              return (
                <span
                  key={hour}
                  aria-label={`${row.label} ${String(hour).padStart(2, "0")}:00 ${
                    value == null ? "no data" : format(value)
                  }`}
                  onMouseEnter={(e) => {
                    const box = e.currentTarget.getBoundingClientRect();
                    const parent = e.currentTarget
                      .closest("[data-heatmap]")!
                      .getBoundingClientRect();
                    setHover({
                      row: rowIndex,
                      hour,
                      x: box.left - parent.left + box.width / 2,
                      y: box.top - parent.top,
                    });
                  }}
                  className={cn(
                    "rounded-[3px]",
                    value == null && "bg-slate-100/70 dark:bg-slate-800/50",
                    active && "ring-2 ring-slate-900/70 dark:ring-white/80",
                  )}
                  style={{
                    height: cellHeight,
                    background:
                      value == null
                        ? undefined
                        : `color-mix(in srgb, ${color} ${Math.round(6 + strength * 94)}%, transparent)`,
                  }}
                />
              );
            })}
          </div>
        ))}
      </div>
      <div className="mt-2 flex items-center justify-end gap-1.5 text-[10px] text-slate-500 dark:text-slate-400">
        <span>Less</span>
        {[0.06, 0.3, 0.55, 0.8, 1].map((step) => (
          <span
            key={step}
            className="size-2.5 rounded-[2px]"
            style={{ background: `color-mix(in srgb, ${color} ${step * 100}%, transparent)` }}
          />
        ))}
        <span>More · max {format(max)}</span>
      </div>
      {hover && tip && (
        <div
          className={cn(
            "pointer-events-none absolute z-20 -translate-y-full",
            hover.hour < 4
              ? "-translate-x-4"
              : hover.hour > 19
                ? "-translate-x-[calc(100%-1rem)]"
                : "-translate-x-1/2",
          )}
          style={{ left: hover.x, top: hover.y - 6 }}
        >
          <TooltipCard title={tip.title} rows={tip.rows} />
        </div>
      )}
    </div>
  );
}
