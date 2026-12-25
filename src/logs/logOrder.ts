/**
 * Where a log is among those of its import: the first number that differs decides. No log's
 * numbers are the first ones of another log.
 */
export type LogOrder = number[];

export function compareOrder(a: LogOrder, b: LogOrder): number {
  const at = a.findIndex((value, index) => value !== b[index]);
  return at < 0 ? 0 : a[at]! - b[at]!;
}
