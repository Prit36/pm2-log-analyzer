/** The `k` rows with the largest positive `value`, largest first, ties in input order. */
export function topBy<T>(rows: readonly T[], k: number, value: (row: T) => number): T[] {
  const top: T[] = [];
  const values: number[] = [];
  for (const row of rows) {
    const v = value(row);
    if (!(v > 0) || (top.length === k && v <= values[k - 1]!)) continue;
    let i = top.length;
    while (i > 0 && values[i - 1]! < v) i--;
    top.splice(i, 0, row);
    values.splice(i, 0, v);
    if (top.length > k) {
      top.pop();
      values.pop();
    }
  }
  return top;
}
