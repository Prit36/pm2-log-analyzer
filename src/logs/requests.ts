/** What the reports on requests have in common, whichever log the requests are from. */

/** How paths are grouped to endpoints. */
export const NORMALIZE_MODES = ["collapseIds", "stripQuery", "exact"] as const;
export type NormalizeMode = (typeof NORMALIZE_MODES)[number];

export const STATUS_FAMILIES = ["all", "2xx", "3xx", "4xx", "5xx"] as const;
export type StatusFamily = (typeof STATUS_FAMILIES)[number];
