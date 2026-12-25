import type { CronAggregated, CronSortKey, SortDirection } from "./types";

export function sortCronJobs(
  rows: CronAggregated[],
  sortKey: CronSortKey,
  sortDir: SortDirection,
): CronAggregated[] {
  return [...rows].sort((a, b) => {
    if (sortKey === "name")
      return sortDir === "asc" ? a.name.localeCompare(b.name) : b.name.localeCompare(a.name);
    const valA = a[sortKey] ?? (sortDir === "asc" ? Infinity : -Infinity);
    const valB = b[sortKey] ?? (sortDir === "asc" ? Infinity : -Infinity);
    const cmp = valA - valB;
    return sortDir === "asc" ? cmp : -cmp;
  });
}
