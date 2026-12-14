import { mongoState } from "../store/mongoStore";
import { formatNum, formatRatio } from "../utils/format";
import {
  splitNamespace,
  type MongoDriver,
  type MongoIssue,
  type MongoMetrics,
  type MongoShape,
  type MongoUser,
} from "./types";

export const ISSUE_LABELS = {
  collscan: "Collection scan",
  regex: "Regex",
  scan: "Wide scan",
  planning: "Slow planning",
  sort: "Memory sort",
  disk: "Disk spill",
  replanned: "Replanned",
  failed: "Failed",
} satisfies Record<MongoIssue, string>;

/** The core's limits for a wide scan, per query. */
const WIDE_SCAN_DOCS = 1000;
const WIDE_SCAN_RATIO = 100;

/** The problems of a query shape with the number of runs that have each. */
export function shapeIssues(shape: MongoShape): { issue: MongoIssue; count: number }[] {
  const wide =
    shape.docs >= WIDE_SCAN_DOCS * shape.count &&
    shape.docs >= WIDE_SCAN_RATIO * Math.max(1, shape.returned);
  const counts: [MongoIssue, number][] = [
    ["failed", shape.failed],
    ["collscan", shape.collscans],
    ["regex", shape.regex ? shape.count : 0],
    ["scan", wide ? shape.count : 0],
    ["planning", shape.slowPlans],
    ["sort", shape.sorts],
    ["disk", shape.disk],
    ["replanned", shape.replanned],
  ];
  return counts.filter(([, count]) => count > 0).map(([issue, count]) => ({ issue, count }));
}

/** What a query asks for; one without conditions reads everything. */
export function shapeText(shape: MongoShape): string {
  return shape.text && shape.text !== "{}" ? shape.text : "all documents";
}

/** Collection names leave the database out while the log only has one. */
export function collectionLabel(ns: string): string {
  const namespaces = mongoState.result?.options.collections ?? [];
  const first = splitNamespace(namespaces[0] ?? "").db;
  const { db, name } = splitNamespace(ns);
  const single = db === first && namespaces.every((other) => splitNamespace(other).db === first);
  return (single && name) || ns || "no collection";
}

/** What a client connected with: its application, or the library over the driver. */
export function toolLabel(driver: MongoDriver): string {
  return driver.app || driver.name.split("|").at(-1) || "Unknown driver";
}

export function userLabel(name: string): string {
  return name || "Unknown user";
}

/** The tools a user connected with, each once though several versions were in use. */
export function userTools(user: MongoUser): string[] {
  const drivers = mongoState.result?.drivers ?? [];
  return [...new Set(user.drivers.flatMap((i) => (drivers[i] ? toolLabel(drivers[i]) : [])))];
}

export function clientLabel(name: string): string {
  return name || "Unknown address";
}

/** Documents read for each one returned. */
export function readsPerResult(m: Pick<MongoMetrics, "docs" | "returned">): number {
  return m.docs / Math.max(1, m.returned);
}

export function formatReads(m: Pick<MongoMetrics, "docs" | "returned">): string {
  return formatRatio(readsPerResult(m));
}

/** The stages of a plan summary, each once: "IXSCAN { a: 1 } ×3". */
export function planStages(plan: string): { name: string; keys: string; times: number }[] {
  const stages = new Map<string, { name: string; keys: string; times: number }>();
  for (const match of plan.matchAll(/([A-Z][A-Z_0-9]+)(?: (\{[^}]*\}))?/g)) {
    const known = stages.get(match[0]);
    if (known) known.times++;
    else stages.set(match[0], { name: match[1] ?? "", keys: match[2] ?? "", times: 1 });
  }
  return [...stages.values()];
}

export function planText(plan: string): string {
  const stages = planStages(plan);
  if (stages.length === 0) return plan || "No plan";
  return stages
    .map(({ name, keys, times }) =>
      [name, keys, times > 1 ? `×${formatNum(times)}` : ""].filter(Boolean).join(" "),
    )
    .join(", ");
}

/** A collection scan has no key pattern, so the parser reports it by its stage name. */
export function indexLabel(keys: string): string {
  return keys === "COLLSCAN" ? "No index" : keys;
}

export function formatRuns(count: number): string {
  return count === 1 ? "1 run" : `${formatNum(count)} runs`;
}
