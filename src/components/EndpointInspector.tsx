import { Copy, X } from "lucide-react";
import type { AggregatedEndpoint } from "../parser";
import { formatMs, formatNum } from "../utils/format";
import { cn } from "../utils/cn";
import { copyText, errorRate, formatRate, MethodBadge } from "./ApiTable";
import { ghostButtonClass } from "./ui/primitives";

/**
 * Percentile ladder and counts for the selected endpoint, docked to the right edge so it
 * stays in view while the table scrolls. It is not modal: the table keeps working beside it.
 */
export function EndpointInspector({
  row,
  totalRequests,
  onClose,
}: {
  row: AggregatedEndpoint;
  totalRequests: number;
  onClose: () => void;
}) {
  const ladder = [
    { label: "p50", ms: row.p50Ms },
    { label: "p90", ms: row.p90Ms },
    { label: "p95", ms: row.p95Ms },
    { label: "p99", ms: row.p99Ms },
    { label: "max", ms: row.maxMs },
  ];
  const top = Math.max(1, row.maxMs);
  const rate = errorRate(row);
  const stats = [
    { label: "Requests", value: formatNum(row.count) },
    {
      label: "Share of traffic",
      value: formatRate(totalRequests > 0 ? row.count / totalRequests : 0),
    },
    {
      label: "Errors",
      value: `${formatNum(row.errorCount)} · ${formatRate(rate)}`,
      tone: rate >= 0.05 ? "text-rose-600 dark:text-rose-400" : undefined,
    },
    { label: "Avg / min", value: `${formatMs(row.avgMs)} / ${formatMs(row.minMs)}` },
  ];

  return (
    <aside
      aria-label="Selected endpoint"
      onKeyDown={(e) => e.key === "Escape" && onClose()}
      className="fixed inset-y-0 right-0 z-30 flex w-full max-w-[21rem] flex-col overflow-y-auto border-l border-slate-200 bg-white shadow-2xl shadow-slate-900/10 dark:border-slate-800 dark:bg-slate-900 dark:shadow-black/40"
    >
      <header className="flex items-center gap-2 border-b border-slate-100 px-3.5 py-2.5 dark:border-slate-800">
        <h2 className="flex-1 text-sm font-semibold text-slate-900 dark:text-slate-100">
          Endpoint details
        </h2>
        <button
          type="button"
          aria-label="Close endpoint details"
          onClick={onClose}
          className="rounded-md p-1.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
        >
          <X className="size-4" aria-hidden />
        </button>
      </header>
      <div className="flex flex-col gap-3 border-b border-slate-100 px-4 py-4 dark:border-slate-800">
        <div className="flex items-start gap-2.5">
          <MethodBadge method={row.method} />
          <p className="min-w-0 flex-1 font-mono-data text-[13px] break-all text-slate-900 dark:text-slate-100">
            {row.path}
          </p>
        </div>
        <button
          type="button"
          onClick={() => void copyText(row.path, "Path copied")}
          className={cn(ghostButtonClass, "h-7 self-start px-2 text-xs")}
        >
          <Copy className="size-3.5" aria-hidden />
          Copy path
        </button>
      </div>
      <div className="flex flex-col gap-5 p-4">
        <h3 className="text-xs font-medium text-slate-500 dark:text-slate-400">Response time</h3>
        <ol className="-mt-3 space-y-2">
          {ladder.map((step) => (
            <li key={step.label} className="grid grid-cols-[2.5rem_1fr_4.5rem] items-center gap-2">
              <span className="font-mono-data text-xs text-slate-500 dark:text-slate-400">
                {step.label}
              </span>
              <span className="h-2 overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
                <span
                  className={cn(
                    "block h-full rounded-full",
                    step.label === "max"
                      ? "bg-slate-400 dark:bg-slate-500"
                      : step.label === "p95"
                        ? "bg-blue-600 dark:bg-blue-400"
                        : "bg-blue-400/70 dark:bg-blue-500/60",
                  )}
                  style={{ width: `${Math.max(2, (step.ms / top) * 100)}%` }}
                />
              </span>
              <span
                className={cn(
                  "text-right font-mono-data text-[13px] tabular-nums",
                  step.label === "p95"
                    ? "font-semibold text-slate-900 dark:text-white"
                    : "text-slate-600 dark:text-slate-300",
                )}
              >
                {formatMs(step.ms)}
              </span>
            </li>
          ))}
        </ol>
        <dl className="grid grid-cols-2 gap-x-6 gap-y-3 border-t border-slate-100 pt-4 dark:border-slate-800">
          {stats.map((s) => (
            <div key={s.label}>
              <dt className="text-[11px] text-slate-500 dark:text-slate-400">{s.label}</dt>
              <dd
                className={cn(
                  "font-mono-data text-[13px] font-medium tabular-nums text-slate-900 dark:text-slate-100",
                  s.tone,
                )}
              >
                {s.value}
              </dd>
            </div>
          ))}
        </dl>
      </div>
    </aside>
  );
}
