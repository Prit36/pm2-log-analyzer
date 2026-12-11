import { AlertTriangle, Info } from "lucide-react";
import { lazy, Suspense, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { useNginxStore } from "../../store/nginxStore";
import type { NginxResult, NginxView } from "../../nginx/types";
import { formatNum } from "../../utils/format";
import { cn } from "../../utils/cn";
import { Welcome } from "../ui/Welcome";
import { MODE_THEME } from "../ui/theme";
import { NginxFilterBar } from "./NginxFilterBar";
import { NginxEndpointTable } from "./NginxEndpointTable";
import { NginxReferrersView, NginxUserAgentsView } from "./NginxBreakdowns";
import { NginxTimelineChart, NginxTrafficView } from "./NginxTraffic";
import { percent } from "./nginxUi";
import { NginxFailingPanel, NginxKpiRow, NginxSlowestPanel } from "./NginxOverview";

const NginxClientsView = lazy(() => import("./NginxClientsView"));

function Diagnostics({ result }: { result: NginxResult }) {
  const d = result.diagnostics;
  const warn = d.unmatchedCount > 0 || d.invalidTimingCount > 0;
  return (
    <details
      className={cn(
        "rounded-xl border px-3.5 py-2.5 text-[13px]",
        warn
          ? "border-amber-200 bg-amber-50/60 text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/20 dark:text-amber-300"
          : "border-slate-200 text-slate-500 dark:border-slate-800 dark:text-slate-400",
      )}
    >
      <summary className="flex cursor-pointer list-none items-center gap-2 [&::-webkit-details-marker]:hidden">
        {warn ? (
          <AlertTriangle className="size-3.5 shrink-0" aria-hidden />
        ) : (
          <Info className="size-3.5 shrink-0" aria-hidden />
        )}
        <span>
          Parsed {formatNum(d.matchedLines)} of {formatNum(d.totalLines)} lines (
          {percent(d.matchedLines, d.totalLines)})
          {d.unmatchedCount > 0 && ` · ${formatNum(d.unmatchedCount)} unrecognized`}
          {d.invalidTimingCount > 0 && ` · ${formatNum(d.invalidTimingCount)} invalid timings`}
        </span>
      </summary>
      <p className="mt-2">
        Expects the combined log format with optional rt= / urt= fields. Missing timings are
        unavailable; zero is a valid measurement. Referrers and user agents keep the logged values.
      </p>
      {d.unmatchedSample.length > 0 && (
        <pre className="mt-2 overflow-x-auto whitespace-pre-wrap break-all rounded bg-white/70 p-2 font-mono-data text-[11px] dark:bg-slate-950/50">
          {d.unmatchedSample.join("\n")}
        </pre>
      )}
    </details>
  );
}

type SideTab = "time" | "errors" | "slowest";

function SidePanel({ result, metric }: { result: NginxResult; metric: "request" | "upstream" }) {
  const [selected, setSelected] = useState<SideTab>("time");
  const tabs: { key: SideTab; label: string }[] = [
    { key: "time", label: "Over time" },
    ...(result.failingEndpoints.length > 0
      ? [{ key: "errors" as const, label: "Most errors" }]
      : []),
    ...(result.slowestEndpoints.length > 0 ? [{ key: "slowest" as const, label: "Slowest" }] : []),
  ];
  const tab = tabs.some((item) => item.key === selected) ? selected : "time";
  const strip = (
    <div
      role="tablist"
      aria-label="Overview panels"
      className="flex items-center gap-1 rounded-lg bg-slate-100 p-0.5 text-xs dark:bg-slate-800/80"
    >
      {tabs.map((item) => (
        <button
          key={item.key}
          type="button"
          role="tab"
          aria-selected={tab === item.key}
          onClick={() => setSelected(item.key)}
          className={cn(
            "whitespace-nowrap rounded-md px-2 py-0.5 font-medium transition-colors",
            tab === item.key
              ? MODE_THEME.nginx.segActive
              : "text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200",
          )}
        >
          {item.label}
        </button>
      ))}
    </div>
  );
  if (tab === "errors") return <NginxFailingPanel result={result} title={strip} />;
  if (tab === "slowest") return <NginxSlowestPanel result={result} metric={metric} title={strip} />;
  return <NginxTimelineChart result={result} metric={metric} compact title={strip} />;
}

function Overview({ result, metric }: { result: NginxResult; metric: "request" | "upstream" }) {
  if (result.summary.count === 0) return <NginxEndpointTable result={result} metric={metric} />;
  return (
    <div className="grid items-start gap-3 2xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
      <div className="min-w-0">
        <NginxEndpointTable result={result} metric={metric} />
      </div>
      <div className="min-w-0">
        <SidePanel result={result} metric={metric} />
      </div>
    </div>
  );
}

const NGINX_EXAMPLE =
  '203.0.113.7 - - [13/Oct/2026:12:33:59 +0400] "GET /api/orders HTTP/1.1" 200 866 "-" "Mozilla/5.0" rt=0.845 urt=0.842';

const VIEW_TITLES = {
  endpoints: "Endpoints",
  traffic: "Traffic",
  clients: "Clients",
  referrers: "Referrers",
  userAgents: "User agents",
} satisfies Record<NginxView, string>;

/** Progress lives here, not in the dashboard: each tick would re-render every chart. */
function NginxUpdating() {
  const percent = useNginxStore((s) => (s.isParsing ? (s.progress?.percent ?? 0) : null));
  if (percent === null) return null;
  return (
    <span className="text-xs font-medium text-violet-600 tabular-nums dark:text-violet-400">
      Updating… {percent}%
    </span>
  );
}

function NginxWelcome() {
  const { isParsing, progress } = useNginxStore(
    useShallow((s) => ({ isParsing: s.isParsing, progress: s.progress })),
  );
  return (
    <Welcome
      mode="nginx"
      title="Nginx access logs"
      formats="Combined-format access logs, optionally with rt= and urt= timings, as plain files or archives. Rotated and gzipped logs can be dropped together."
      example={NGINX_EXAMPLE}
      panels={["Endpoints", "Requests over time"]}
      isParsing={isParsing}
      progress={progress}
    />
  );
}

export function NginxAppView() {
  const { result, activeView, metric } = useNginxStore(
    useShallow((s) => ({
      result: s.result,
      activeView: s.activeView,
      metric: s.filters.metric,
    })),
  );
  if (!result) return <NginxWelcome />;
  return (
    <div className="mx-auto flex w-full max-w-[1600px] flex-col gap-3 px-3 pb-8 lg:px-6">
      <div className="flex items-center justify-between gap-3 pt-4">
        <h1 className="text-lg font-semibold tracking-tight text-slate-900 dark:text-white">
          {VIEW_TITLES[activeView]}
        </h1>
        <NginxUpdating />
      </div>
      <NginxKpiRow result={result} />
      <NginxFilterBar />
      {activeView === "endpoints" && <Overview result={result} metric={metric} />}
      {activeView === "traffic" && <NginxTrafficView result={result} metric={metric} />}
      {activeView === "clients" && (
        <Suspense fallback={<p className="p-4 text-xs text-slate-500">Loading clients…</p>}>
          <NginxClientsView result={result} />
        </Suspense>
      )}
      {activeView === "referrers" && <NginxReferrersView result={result} />}
      {activeView === "userAgents" && <NginxUserAgentsView result={result} />}
      <Diagnostics result={result} />
    </div>
  );
}
