import { createSignal, For, Match, Show, Switch } from "solid-js";
import { mongoState } from "../../store/mongoStore";
import { formatDateTime, formatMs, formatNum } from "../../utils/format";
import { cn } from "../../utils/cn";
import { Segmented } from "../ui/primitives";
import { MODE_THEME } from "../ui/theme";

type DiagTab = "errors" | "connections" | "collections" | "checkpoints";

export function MongoDiagnosticsPanel() {
  const [activeTab, setActiveTab] = createSignal<DiagTab>("errors");
  const errors = () => mongoState.result?.errors ?? [];
  const collections = () => mongoState.result?.collections ?? [];
  const checkpoints = () => mongoState.result?.checkpoints ?? [];

  return (
    <div class="flex flex-col gap-3 rounded-xl border border-slate-200 bg-white p-3 dark:border-slate-800 dark:bg-slate-900">
      <div class="-mx-4 -mt-3 border-b border-slate-100 px-3.5 py-2.5 dark:border-slate-800">
        <Segmented
          label="Diagnostics section"
          size="sm"
          value={activeTab()}
          onChange={setActiveTab}
          activeClass={MODE_THEME.mongo.segActive}
          options={[
            { value: "errors", label: `Errors & warnings · ${formatNum(errors().length)}` },
            { value: "connections", label: "Connections & drivers" },
            { value: "collections", label: `Collections · ${formatNum(collections().length)}` },
            { value: "checkpoints", label: `Checkpoints · ${formatNum(checkpoints().length)}` },
          ]}
        />
      </div>

      <div class="pt-1 text-xs">
        <Switch>
          <Match when={activeTab() === "errors"}>
            <div class="space-y-2">
              <Show
                when={errors().length > 0}
                fallback={
                  <p class="py-6 text-center text-slate-500">
                    No engine warnings or errors recorded.
                  </p>
                }
              >
                <For each={errors()}>
                  {(e) => (
                    <div class="flex items-start justify-between gap-3 rounded-lg border border-slate-100 bg-slate-50/70 p-3 dark:border-slate-800 dark:bg-slate-800/40">
                      <div class="flex items-start gap-2.5">
                        <span
                          class={cn(
                            "rounded px-1.5 py-0.5 text-[10px] font-bold uppercase",
                            e.severity === "E" || e.severity === "F"
                              ? "bg-rose-100 text-rose-800 dark:bg-rose-950/60 dark:text-rose-300"
                              : "bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300",
                          )}
                        >
                          {e.severity}
                        </span>
                        <div>
                          <p class="font-semibold text-slate-800 dark:text-slate-200">{e.msg}</p>
                          <div class="mt-1 flex items-center gap-2 text-[11px] text-slate-500">
                            <span>Component: {e.component}</span>
                            <Show when={e.id}>
                              <span>· ID: {e.id}</span>
                            </Show>
                            <span>· {formatDateTime(e.timestamp)}</span>
                          </div>
                        </div>
                      </div>
                      <span class="shrink-0 rounded-full bg-slate-200 px-2 py-0.5 text-[11px] font-bold text-slate-700 dark:bg-slate-700 dark:text-slate-300">
                        {e.count}x
                      </span>
                    </div>
                  )}
                </For>
              </Show>
            </div>
          </Match>

          <Match when={activeTab() === "connections" && mongoState.result?.connections}>
            {(conn) => {
              const connections = conn();
              return (
                <div class="space-y-3">
                  <div class="grid grid-cols-2 gap-3 sm:grid-cols-4">
                    <div class="rounded-lg border border-slate-100 bg-slate-50/60 p-3 dark:border-slate-800 dark:bg-slate-800/40">
                      <span class="text-slate-500">Accepted Connections</span>
                      <p class="mt-1 text-lg font-bold text-slate-900 dark:text-slate-100">
                        {formatNum(connections.accepted)}
                      </p>
                    </div>
                    <div class="rounded-lg border border-slate-100 bg-slate-50/60 p-3 dark:border-slate-800 dark:bg-slate-800/40">
                      <span class="text-slate-500">Closed Connections</span>
                      <p class="mt-1 text-lg font-bold text-slate-900 dark:text-slate-100">
                        {formatNum(connections.ended)}
                      </p>
                    </div>
                    <div class="rounded-lg border border-slate-100 bg-slate-50/60 p-3 dark:border-slate-800 dark:bg-slate-800/40">
                      <span class="text-slate-500">Peak Concurrent</span>
                      <p class="mt-1 text-lg font-bold text-emerald-600 dark:text-emerald-400">
                        {formatNum(connections.peakConcurrent)}
                      </p>
                    </div>
                    <div class="rounded-lg border border-slate-100 bg-slate-50/60 p-3 dark:border-slate-800 dark:bg-slate-800/40">
                      <span class="text-slate-500">Auth Success / Fail</span>
                      <p class="mt-1 text-lg font-bold text-slate-900 dark:text-slate-100">
                        {formatNum(connections.authSuccess)} / {formatNum(connections.authFailed)}
                      </p>
                    </div>
                  </div>

                  <Show when={connections.drivers.length > 0}>
                    <div>
                      <h4 class="mb-2 font-semibold text-slate-800 dark:text-slate-200">
                        Detected Client Drivers &amp; Frameworks
                      </h4>
                      <div class="grid grid-cols-1 gap-2 sm:grid-cols-2">
                        <For each={connections.drivers}>
                          {(d) => (
                            <div class="flex items-center justify-between rounded-lg border border-slate-100 bg-slate-50/70 p-2.5 dark:border-slate-800 dark:bg-slate-800/40">
                              <div>
                                <span class="font-semibold text-slate-900 dark:text-slate-100">
                                  {d.driverName} ({d.driverVersion})
                                </span>
                                <p class="text-[11px] text-slate-500">
                                  {d.platform} · {d.osName} {d.osVersion}
                                </p>
                              </div>
                              <span class="rounded bg-slate-200 px-2 py-0.5 text-[10px] font-bold text-slate-700 dark:bg-slate-700 dark:text-slate-300">
                                {d.count} conns
                              </span>
                            </div>
                          )}
                        </For>
                      </div>
                    </div>
                  </Show>

                  <Show when={connections.clientIps.length > 0}>
                    <div>
                      <h4 class="mb-2 font-semibold text-slate-800 dark:text-slate-200">
                        Active Client IP Addresses
                      </h4>
                      <div class="flex flex-wrap gap-2">
                        <For each={connections.clientIps.slice(0, 12)}>
                          {(c) => (
                            <span class="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 py-1 font-mono text-[11px] text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300">
                              <span>{c.ip}</span>
                              <span class="rounded bg-slate-100 px-1 text-[10px] font-bold text-slate-500 dark:bg-slate-700">
                                {c.count}
                              </span>
                            </span>
                          )}
                        </For>
                      </div>
                    </div>
                  </Show>
                </div>
              );
            }}
          </Match>

          <Match when={activeTab() === "collections"}>
            <div class="overflow-x-auto">
              <table class="w-full text-left">
                <thead>
                  <tr class="border-b border-slate-200 text-[11px] font-semibold text-slate-500 dark:border-slate-800">
                    <th class="py-2">Collection</th>
                    <th class="py-2 text-right">Queries</th>
                    <th class="py-2 text-right">Total Time</th>
                    <th class="py-2 text-right">Avg</th>
                    <th class="py-2 text-right">P95</th>
                    <th class="py-2 text-right">Max</th>
                    <th class="py-2 text-right">COLLSCANs</th>
                    <th class="py-2 text-right">Docs Examined</th>
                    <th class="py-2 text-right">Scan Ratio</th>
                  </tr>
                </thead>
                <tbody class="divide-y divide-slate-100 dark:divide-slate-800">
                  <For each={collections()}>
                    {(c) => (
                      <tr class="hover:bg-slate-50/50 dark:hover:bg-slate-800/40">
                        <td
                          class="py-2 font-semibold text-slate-900 dark:text-slate-100"
                          title={c.ns}
                        >
                          {c.collection}
                        </td>
                        <td class="py-2 text-right tabular-nums text-slate-700 dark:text-slate-300">
                          {formatNum(c.queryCount)}
                        </td>
                        <td class="py-2 text-right font-bold tabular-nums text-slate-900 dark:text-slate-100">
                          {(c.totalDurationMs / 1000).toFixed(1)}s
                        </td>
                        <td class="py-2 text-right tabular-nums text-slate-600 dark:text-slate-400">
                          {formatMs(c.avgDurationMs)}
                        </td>
                        <td class="py-2 text-right font-semibold tabular-nums text-blue-600 dark:text-blue-400">
                          {formatMs(c.p95DurationMs)}
                        </td>
                        <td class="py-2 text-right font-semibold tabular-nums text-rose-600 dark:text-rose-400">
                          {formatMs(c.maxDurationMs)}
                        </td>
                        <td class="py-2 text-right tabular-nums">
                          <Show
                            when={c.collscanCount > 0}
                            fallback={<span class="text-slate-400">0</span>}
                          >
                            <span class="font-semibold text-amber-600 dark:text-amber-400">
                              {c.collscanCount}
                            </span>
                          </Show>
                        </td>
                        <td class="py-2 text-right tabular-nums text-slate-600 dark:text-slate-400">
                          {formatNum(c.totalDocsExamined)}
                        </td>
                        <td class="py-2 text-right tabular-nums font-medium text-slate-600 dark:text-slate-400">
                          {c.scanRatio}x
                        </td>
                      </tr>
                    )}
                  </For>
                </tbody>
              </table>
            </div>
          </Match>

          <Match when={activeTab() === "checkpoints"}>
            <div class="space-y-2">
              <Show
                when={checkpoints().length > 0}
                fallback={
                  <p class="py-6 text-center text-slate-500">No checkpoint events recorded.</p>
                }
              >
                <For each={checkpoints()}>
                  {(cp) => (
                    <div class="rounded-lg border border-slate-100 bg-slate-50/60 p-2.5 font-mono text-[11px] dark:border-slate-800 dark:bg-slate-800/40">
                      <span class="text-slate-400">{formatDateTime(cp.timestamp)}</span>
                      <span class="ml-2 text-slate-700 dark:text-slate-300">{cp.msg}</span>
                    </div>
                  )}
                </For>
              </Show>
            </div>
          </Match>
        </Switch>
      </div>
    </div>
  );
}
