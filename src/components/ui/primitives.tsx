import type { ReactNode } from "react";
import { cn } from "../../utils/cn";

export const inputClass =
  "h-8 rounded-md border border-slate-200 bg-white px-2.5 text-[13px] text-slate-900 placeholder:text-slate-400 outline-none focus:ring-2 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:placeholder:text-slate-500";

export const buttonClass =
  "inline-flex h-8 items-center justify-center gap-1.5 rounded-md border border-slate-200 bg-white px-3 text-[13px] font-medium text-slate-700 hover:bg-slate-50 disabled:pointer-events-none disabled:opacity-40 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800";

export const ghostButtonClass =
  "inline-flex h-8 items-center justify-center gap-1.5 rounded-md px-2.5 text-[13px] font-medium text-slate-600 hover:bg-slate-100 hover:text-slate-900 disabled:pointer-events-none disabled:opacity-40 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white";

export const solidButtonBase =
  "inline-flex h-8 items-center justify-center gap-1.5 rounded-md px-3 text-[13px] font-semibold disabled:pointer-events-none disabled:opacity-40";

export const labelClass =
  "text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400";

/** A titled surface. Header is optional; actions sit on the right of the title. */
export function Panel({
  id,
  title,
  meta,
  actions,
  children,
  className,
  bodyClassName,
}: {
  id?: string;
  title?: ReactNode;
  meta?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  bodyClassName?: string;
}) {
  return (
    <section
      id={id}
      className={cn(
        "scroll-mt-20 rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900",
        className,
      )}
    >
      {(title || actions) && (
        <header className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-slate-100 px-3.5 py-2.5 dark:border-slate-800">
          <div className="flex min-w-0 items-baseline gap-2">
            {title && (
              <h2 className="truncate text-sm font-semibold text-slate-900 dark:text-slate-100">
                {title}
              </h2>
            )}
            {meta && (
              <span className="shrink-0 text-xs text-slate-500 tabular-nums dark:text-slate-400">
                {meta}
              </span>
            )}
          </div>
          {actions && <div className="ml-auto flex flex-wrap items-center gap-2">{actions}</div>}
        </header>
      )}
      <div className={bodyClassName}>{children}</div>
    </section>
  );
}

export function Field({
  label,
  children,
  className,
}: {
  label: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <label className={cn("flex flex-col gap-1", className)}>
      <span className={labelClass}>{label}</span>
      {children}
    </label>
  );
}

export type SegmentOption<T extends string> = {
  value: T;
  label: ReactNode;
  title?: string;
  testId?: string;
};

export function Segmented<T extends string>({
  label,
  options,
  value,
  onChange,
  activeClass,
  testId,
  size = "md",
}: {
  label: string;
  options: SegmentOption<T>[];
  value: T;
  onChange: (value: T) => void;
  activeClass: string;
  testId?: string;
  size?: "sm" | "md";
}) {
  return (
    <div
      role="group"
      aria-label={label}
      data-testid={testId}
      className="inline-flex max-w-full shrink-0 flex-wrap rounded-lg bg-slate-100 p-0.5 dark:bg-slate-800/80"
    >
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          title={option.title}
          data-testid={option.testId}
          aria-pressed={value === option.value}
          onClick={() => onChange(option.value)}
          className={cn(
            "shrink-0 whitespace-nowrap rounded-md font-medium text-slate-600 transition-colors hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100",
            size === "sm" ? "px-2 py-0.5 text-xs" : "px-2.5 py-1 text-[13px]",
            value === option.value && activeClass,
          )}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

/** Dropdown built on <details>; closes when focus leaves it or an item is chosen. */
export function Menu({
  label,
  children,
  align = "right",
  className,
  summaryClassName,
}: {
  label: ReactNode;
  children: ReactNode;
  align?: "left" | "right";
  className?: string;
  summaryClassName?: string;
}) {
  return (
    <details
      className={cn("relative", className)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) e.currentTarget.removeAttribute("open");
      }}
      onClick={(e) => {
        if (e.target instanceof HTMLElement && e.target.closest("[data-menu-item]"))
          e.currentTarget.removeAttribute("open");
      }}
    >
      <summary
        className={cn(
          summaryClassName ?? buttonClass,
          "cursor-pointer list-none [&::-webkit-details-marker]:hidden",
        )}
      >
        {label}
      </summary>
      <div
        className={cn(
          "absolute top-full z-40 mt-1 min-w-48 rounded-lg border border-slate-200 bg-white p-1 shadow-xl shadow-slate-900/10 dark:border-slate-700 dark:bg-slate-900",
          align === "right" ? "right-0" : "left-0",
        )}
      >
        {children}
      </div>
    </details>
  );
}

export function MenuItem({
  children,
  onClick,
  disabled,
  tone,
}: {
  children: ReactNode;
  onClick: () => void;
  disabled?: boolean;
  tone?: "danger";
}) {
  return (
    <button
      type="button"
      data-menu-item
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[13px] disabled:opacity-40",
        tone === "danger"
          ? "text-rose-600 hover:bg-rose-50 dark:text-rose-400 dark:hover:bg-rose-950/40"
          : "text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800",
      )}
    >
      {children}
    </button>
  );
}

/** Tiny trend line; values are drawn left to right, scaled to their own max. */
export function Sparkline({
  values,
  className,
  strokeClass,
  fillClass,
}: {
  values: number[];
  className?: string;
  strokeClass: string;
  fillClass: string;
}) {
  if (values.length < 2) return null;
  const max = Math.max(...values, 1);
  const w = 100;
  const h = 28;
  const step = w / (values.length - 1);
  const points = values.map(
    (v, i) => `${(i * step).toFixed(2)},${(h - (v / max) * (h - 2) - 1).toFixed(2)}`,
  );
  return (
    <svg
      viewBox={`0 0 ${w} ${h}`}
      preserveAspectRatio="none"
      className={cn("h-7 w-full", className)}
      aria-hidden
    >
      <polygon points={`0,${h} ${points.join(" ")} ${w},${h}`} className={fillClass} />
      <polyline
        points={points.join(" ")}
        fill="none"
        strokeWidth="1.5"
        vectorEffect="non-scaling-stroke"
        className={strokeClass}
      />
    </svg>
  );
}

/** A horizontal meter, 0..1. */
export function Meter({ value, className }: { value: number; className: string }) {
  return (
    <span className="block h-1.5 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
      <span
        className={cn("block h-full rounded-full", className)}
        style={{ width: `${Math.max(2, Math.min(100, value * 100))}%` }}
      />
    </span>
  );
}

export function EmptyNote({ children }: { children: ReactNode }) {
  return (
    <p className="px-4 py-12 text-center text-[13px] text-slate-500 dark:text-slate-400">
      {children}
    </p>
  );
}
