import { formatNum, formatRatio } from "../preferences/numbers";
import type { TagTone } from "../logs/tones";
import type { MongoDriver, MongoIssue, MongoMetrics, MongoShape } from "./types";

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

const OP_TONES = new Map<string, TagTone>([
  ["find", "sky"],
  ["aggregate", "violet"],
  ["distinct", "indigo"],
  ["getMore", "teal"],
  ["update", "amber"],
  ["findAndModify", "amber"],
  ["delete", "rose"],
]);

export const opTone = (op: string): TagTone => OP_TONES.get(op) ?? "slate";

/** What the letter of an event's severity means; a higher rank is worse. */
type Severity = { rank: number; label: string; tone: TagTone };

const INFO: Severity = { rank: 0, label: "Info", tone: "slate" };
const SEVERITIES = new Map<string, Severity>([
  ["W", { rank: 1, label: "Warning", tone: "amber" }],
  ["E", { rank: 2, label: "Error", tone: "rose" }],
  ["F", { rank: 3, label: "Fatal", tone: "rose" }],
]);

export const severityOf = (letter: string): Severity => SEVERITIES.get(letter) ?? INFO;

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

/** What a client connected with: its application, or the library over the driver. */
export function toolLabel(driver: MongoDriver): string {
  return driver.app || driver.name.split("|").at(-1) || "Unknown driver";
}

export function userLabel(name: string): string {
  return name || "Unknown user";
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
