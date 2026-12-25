/** The colors that tell values apart, the same on the page and in Excel files. */

/** `components/ui/Tag.tsx` and `export/report.ts` say how each of them looks. */
export type TagTone = "slate" | "sky" | "emerald" | "amber" | "rose" | "violet" | "indigo" | "teal";

const METHOD_TONES = new Map<string, TagTone>([
  ["GET", "sky"],
  ["POST", "emerald"],
  ["PUT", "amber"],
  ["PATCH", "amber"],
  ["DELETE", "rose"],
]);

export const methodTone = (method: string): TagTone => METHOD_TONES.get(method) ?? "slate";

/** By the first digit of a status. */
const STATUS_TONES: TagTone[] = ["slate", "slate", "emerald", "sky", "amber", "rose"];

export const statusTone = (status: number): TagTone =>
  STATUS_TONES[Math.floor(status / 100)] ?? "slate";

/** How bad a share of failed requests is. */
export function errorLevel(rate: number): "good" | "warn" | "bad" {
  return rate >= 0.05 ? "bad" : rate >= 0.01 ? "warn" : "good";
}
