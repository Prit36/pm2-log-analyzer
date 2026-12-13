import type { JSX } from "@solidjs/web";
import { cn } from "../../utils/cn";

const TONES = {
  slate: "bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300",
  sky: "bg-sky-50 text-sky-700 dark:bg-sky-950/60 dark:text-sky-300",
  emerald: "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300",
  amber: "bg-amber-50 text-amber-700 dark:bg-amber-950/60 dark:text-amber-300",
  rose: "bg-rose-50 text-rose-700 dark:bg-rose-950/50 dark:text-rose-300",
  violet: "bg-violet-50 text-violet-700 dark:bg-violet-950/60 dark:text-violet-300",
  indigo: "bg-indigo-50 text-indigo-700 dark:bg-indigo-950/60 dark:text-indigo-300",
  teal: "bg-teal-50 text-teal-700 dark:bg-teal-950/60 dark:text-teal-300",
} as const;

export type TagTone = keyof typeof TONES;

/** The one small label used in tables and panels. */
export function Tag(props: {
  tone: TagTone;
  children: JSX.Element;
  title?: string | undefined;
  class?: string;
}) {
  return (
    <span
      title={props.title}
      class={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] leading-4 font-medium whitespace-nowrap tabular-nums",
        TONES[props.tone],
        props.class,
      )}
    >
      {props.children}
    </span>
  );
}

const METHOD_TONES = new Map<string, TagTone>([
  ["GET", "sky"],
  ["POST", "emerald"],
  ["PUT", "amber"],
  ["PATCH", "amber"],
  ["DELETE", "rose"],
]);

/** Shortened so the badge stays narrow; the tooltip has the full name. */
const METHOD_LABELS = new Map([
  ["DELETE", "DEL"],
  ["OPTIONS", "OPT"],
]);

/** HTTP method; a fixed width keeps the paths beside it aligned. */
export function MethodBadge(props: { method: string }) {
  return (
    <Tag
      tone={METHOD_TONES.get(props.method) ?? "slate"}
      title={props.method}
      class="block w-9 truncate px-0 text-center font-mono-data text-[10.5px] font-semibold"
    >
      {METHOD_LABELS.get(props.method) ?? props.method}
    </Tag>
  );
}
