import type { ReactNode } from "react";

export type RankedItem = {
  key: string;
  label: ReactNode;
  title: string;
  value: number;
  /** The bar's value, printed at its end. */
  display: string;
  /** Secondary detail under the label. */
  detail?: string;
};

/** Ranked horizontal bars as rows; selecting a row calls `onSelect` with its key. */
export function RankedBars({
  items,
  color,
  onSelect,
  height,
}: {
  items: RankedItem[];
  color: string;
  onSelect?: (key: string) => void;
  height?: number;
}) {
  const max = Math.max(1e-9, ...items.map((item) => item.value));
  return (
    <ol className="overflow-y-auto" style={height ? { maxHeight: height } : undefined}>
      {items.map((item) => {
        const body = (
          <>
            <span className="flex items-center gap-3">
              <span className="flex min-w-0 flex-1 items-center gap-2">{item.label}</span>
              <span className="shrink-0 font-mono-data text-[12px] font-semibold text-slate-900 tabular-nums dark:text-slate-100">
                {item.display}
              </span>
            </span>
            <span className="flex items-center gap-3">
              <span className="relative h-1.5 min-w-12 flex-1 rounded-full bg-slate-100 dark:bg-slate-800">
                <span
                  className="absolute inset-y-0 left-0 rounded-full"
                  style={{ width: `${Math.max(1, (item.value / max) * 100)}%`, background: color }}
                />
              </span>
              {item.detail && (
                <span className="shrink-0 text-[11px] text-slate-500 tabular-nums dark:text-slate-400">
                  {item.detail}
                </span>
              )}
            </span>
          </>
        );
        const cls = "flex w-full flex-col gap-1 rounded-md px-1.5 py-1.5 text-left";
        return (
          <li key={item.key}>
            {onSelect ? (
              <button
                type="button"
                title={item.title}
                onClick={() => onSelect(item.key)}
                className={`${cls} hover:bg-slate-50 dark:hover:bg-slate-800/60`}
              >
                {body}
              </button>
            ) : (
              <div title={item.title} className={cls}>
                {body}
              </div>
            )}
          </li>
        );
      })}
    </ol>
  );
}
