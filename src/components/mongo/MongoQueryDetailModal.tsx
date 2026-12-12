import { createSignal, onSettled, Show, type Accessor } from "solid-js";
import Check from "@lucide/solid/icons/check";
import Copy from "@lucide/solid/icons/copy";
import Flame from "@lucide/solid/icons/flame";
import Lightbulb from "@lucide/solid/icons/lightbulb";
import User from "@lucide/solid/icons/user";
import X from "@lucide/solid/icons/x";
import type { MongoSlowQuery } from "../../mongo/types";
import { mongoState, mongoStore } from "../../store/mongoStore";
import { reaggregateMongo } from "../../hooks/useMongoParserWorker";
import { cn } from "../../utils/cn";
import { formatBytes, formatDateTime, formatMs, formatNum, formatRatio } from "../../utils/format";

const { setActiveSlowQuery, setUserFilter, showToast } = mongoStore.getState();

export function MongoQueryDetailModal() {
  return <Show when={mongoState.activeSlowQuery}>{(query) => <QueryDetail query={query} />}</Show>;
}

function QueryDetail(props: { query: Accessor<MongoSlowQuery> }) {
  const q = props.query;
  const [copiedCmd, setCopiedCmd] = createSignal(false);
  const [copiedIdx, setCopiedIdx] = createSignal(false);
  let closeButton: HTMLButtonElement | undefined;
  onSettled(() => closeButton?.focus());

  const handleClose = () => {
    setActiveSlowQuery(null);
  };

  const copyCommandJson = () => {
    const jsonStr = JSON.stringify(q().command, null, 2);
    void navigator.clipboard.writeText(jsonStr);
    setCopiedCmd(true);
    showToast("Copied query command JSON");
    setTimeout(() => setCopiedCmd(false), 2000);
  };

  const copyIndexSuggestion = () => {
    const index = q().indexSuggestion;
    if (!index) return;
    void navigator.clipboard.writeText(index);
    setCopiedIdx(true);
    showToast(`Copied index: ${index}`);
    setTimeout(() => setCopiedIdx(false), 2000);
  };

  const isTemplate = () => q().indexSuggestion?.includes("/*") ?? false;
  const formattedCommand = () => JSON.stringify(q().command, null, 2);
  const formattedOriginating = () => {
    const origin = q().originatingCommand;
    return origin ? JSON.stringify(origin, null, 2) : null;
  };

  return (
    <div
      class="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs animate-in fade-in duration-150"
      onClick={(e) => {
        if (e.target === e.currentTarget) handleClose();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") handleClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`Slow query on ${q().ns}`}
        class="relative flex max-h-[90vh] w-full max-w-4xl flex-col rounded-2xl border border-slate-200 bg-white shadow-2xl dark:border-slate-800 dark:bg-slate-900"
      >
        <div class="flex items-center justify-between border-b border-slate-200 px-6 py-4 dark:border-slate-800">
          <div class="flex items-center gap-2.5">
            <span class="rounded bg-slate-100 px-2 py-0.5 text-xs font-bold uppercase tracking-wider text-slate-700 dark:bg-slate-800 dark:text-slate-300">
              {q().op}
            </span>
            <h3 class="text-base font-bold text-slate-900 dark:text-slate-100">{q().ns}</h3>
            <Show when={q().isCollscan}>
              <span class="flex items-center gap-1 rounded bg-amber-100 px-2 py-0.5 text-xs font-bold text-amber-800 dark:bg-amber-950/80 dark:text-amber-300">
                <Flame class="size-3.5" />
                COLLSCAN
              </span>
            </Show>
            <span class="rounded border border-slate-200 bg-slate-50 px-2 py-0.5 font-mono text-xs font-semibold text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200">
              {formatMs(q().durationMs)}
            </span>
          </div>

          <button
            type="button"
            onClick={handleClose}
            class="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
            aria-label="Close modal"
          >
            <X class="size-5" />
          </button>
        </div>

        <div class="flex-1 overflow-y-auto p-6 space-y-5 text-xs">
          <Show when={q().indexSuggestion}>
            <div
              class={cn(
                "flex items-center justify-between gap-3 rounded-xl border p-3.5",
                isTemplate()
                  ? "border-amber-300 bg-amber-50/80 dark:border-amber-800/80 dark:bg-amber-950/30"
                  : "border-emerald-300 bg-emerald-50/80 dark:border-emerald-800/80 dark:bg-emerald-950/30",
              )}
            >
              <div class="flex items-center gap-2 min-w-0">
                <Lightbulb class="size-5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                <div class="min-w-0">
                  <p class="font-semibold text-emerald-900 dark:text-emerald-200">
                    {isTemplate()
                      ? "Index template: the log does not show which fields were filtered"
                      : "Recommended index"}
                  </p>
                  <code class="block truncate font-mono text-[11px] text-emerald-800 dark:text-emerald-300">
                    {q().indexSuggestion}
                  </code>
                </div>
              </div>
              <button
                type="button"
                onClick={copyIndexSuggestion}
                class="flex shrink-0 items-center gap-1 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white shadow-xs hover:bg-emerald-500"
              >
                <Show when={copiedIdx()} fallback={<Copy class="size-3.5" />}>
                  <Check class="size-3.5" />
                </Show>
                <span>
                  {copiedIdx() ? "Copied" : isTemplate() ? "Copy template" : "Copy index"}
                </span>
              </button>
            </div>
          </Show>

          <div class="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div class="rounded-xl border border-slate-100 bg-slate-50/70 p-3 dark:border-slate-800 dark:bg-slate-800/50">
              <span class="text-slate-500 dark:text-slate-400">Plan</span>
              <p
                class="mt-1 font-semibold text-slate-900 dark:text-slate-100 truncate"
                title={q().planSummary}
              >
                {q().planSummary || "Not logged"}
              </p>
            </div>

            <div class="rounded-xl border border-slate-100 bg-slate-50/70 p-3 dark:border-slate-800 dark:bg-slate-800/50">
              <span class="text-slate-500 dark:text-slate-400">Docs examined / returned</span>
              <p class="mt-1 font-semibold text-slate-900 dark:text-slate-100">
                {formatNum(q().docsExamined)} / {formatNum(q().nreturned)}
              </p>
              <span class="text-[10px] text-slate-500">Ratio: {formatRatio(q().scanRatio)}</span>
            </div>

            <div class="rounded-xl border border-slate-100 bg-slate-50/70 p-3 dark:border-slate-800 dark:bg-slate-800/50">
              <span class="text-slate-500 dark:text-slate-400">Keys examined</span>
              <p class="mt-1 font-semibold text-slate-900 dark:text-slate-100">
                {formatNum(q().keysExamined)}
              </p>
            </div>

            <div class="rounded-xl border border-slate-100 bg-slate-50/70 p-3 dark:border-slate-800 dark:bg-slate-800/50">
              <span class="text-slate-500 dark:text-slate-400">Yields &amp; response size</span>
              <p class="mt-1 font-semibold text-slate-900 dark:text-slate-100">
                {q().numYields} yields · {formatBytes(q().reslen)}
              </p>
            </div>

            <Show when={q().planningTimeMicros !== undefined}>
              <div class="rounded-xl border border-slate-100 bg-slate-50/70 p-3 dark:border-slate-800 dark:bg-slate-800/50">
                <span class="text-slate-500 dark:text-slate-400">Planning time</span>
                <p class="mt-1 font-semibold text-slate-900 dark:text-slate-100">
                  {q().planningTimeMicros} µs
                </p>
              </div>
            </Show>

            <Show when={q().remote}>
              <div class="rounded-xl border border-slate-100 bg-slate-50/70 p-3 dark:border-slate-800 dark:bg-slate-800/50">
                <span class="text-slate-500 dark:text-slate-400">Client</span>
                <p
                  class="mt-1 font-mono font-semibold text-slate-900 dark:text-slate-100 truncate"
                  title={q().remote}
                >
                  {q().remote}
                </p>
              </div>
            </Show>

            <Show when={q().queryHash}>
              <div class="rounded-xl border border-slate-100 bg-slate-50/70 p-3 dark:border-slate-800 dark:bg-slate-800/50">
                <span class="text-slate-500 dark:text-slate-400">Query hash</span>
                <p class="mt-1 font-mono font-semibold text-slate-900 dark:text-slate-100">
                  {q().queryHash}
                </p>
              </div>
            </Show>

            <div class="rounded-xl border border-slate-100 bg-slate-50/70 p-3 dark:border-slate-800 dark:bg-slate-800/50">
              <span class="flex items-center gap-1 text-slate-500 dark:text-slate-400">
                <User class="size-3" /> User
              </span>
              <div class="mt-1 flex items-center justify-between gap-1">
                <span
                  class={cn(
                    "truncate font-semibold",
                    q().user && q().user !== "system"
                      ? "text-emerald-700 dark:text-emerald-400 font-bold"
                      : "text-slate-900 dark:text-slate-100",
                  )}
                >
                  {q().user || "system"}
                </span>
                <Show when={q().user && q().user !== "system"}>
                  <button
                    type="button"
                    onClick={() => {
                      setUserFilter(q().user ?? "");
                      handleClose();
                      void reaggregateMongo();
                    }}
                    class="rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] font-bold text-emerald-800 hover:bg-emerald-200 dark:bg-emerald-950 dark:text-emerald-300"
                  >
                    Filter
                  </button>
                </Show>
              </div>
              <Show when={q().ctx}>
                <span class="block truncate font-mono text-[10px] text-slate-400">{q().ctx}</span>
              </Show>
            </div>

            <div class="rounded-xl border border-slate-100 bg-slate-50/70 p-3 dark:border-slate-800 dark:bg-slate-800/50">
              <span class="text-slate-500 dark:text-slate-400">Timestamp</span>
              <p
                class="mt-1 font-mono font-semibold text-slate-900 dark:text-slate-100 truncate"
                title={q().timestamp}
              >
                {formatDateTime(q().timestamp)}
              </p>
            </div>
          </div>

          <div class="rounded-xl border border-slate-200 bg-slate-50 dark:border-slate-800 dark:bg-slate-950">
            <div class="flex items-center justify-between border-b border-slate-200 px-4 py-2.5 dark:border-slate-800">
              <span class="font-semibold text-slate-700 dark:text-slate-300">Command (JSON)</span>
              <button
                type="button"
                onClick={copyCommandJson}
                class="flex items-center gap-1 rounded bg-white px-2.5 py-1 text-xs font-medium text-slate-700 shadow-xs hover:bg-slate-50 dark:bg-slate-800 dark:text-slate-200"
              >
                <Show when={copiedCmd()} fallback={<Copy class="size-3" />}>
                  <Check class="size-3 text-emerald-600" />
                </Show>
                <span>{copiedCmd() ? "Copied" : "Copy JSON"}</span>
              </button>
            </div>
            <pre class="max-h-72 overflow-y-auto p-4 font-mono text-[11px] leading-relaxed text-slate-800 dark:text-slate-200">
              {formattedCommand()}
            </pre>
          </div>

          <Show when={formattedOriginating()}>
            <div class="rounded-xl border border-slate-200 bg-slate-50 dark:border-slate-800 dark:bg-slate-950">
              <div class="border-b border-slate-200 px-4 py-2.5 dark:border-slate-800 font-semibold text-slate-700 dark:text-slate-300">
                Originating Command
              </div>
              <pre class="max-h-56 overflow-y-auto p-4 font-mono text-[11px] leading-relaxed text-slate-800 dark:text-slate-200">
                {formattedOriginating()}
              </pre>
            </div>
          </Show>
        </div>

        <div class="flex items-center justify-end border-t border-slate-200 px-6 py-3 dark:border-slate-800">
          <button
            type="button"
            ref={(el) => {
              closeButton = el;
            }}
            onClick={handleClose}
            class="rounded-lg border border-slate-300 bg-white px-4 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
