/** ARIA state attributes take the strings "true"/"false"; a bare `false` would drop the attribute. */
export function ariaBool(value: boolean): "true" | "false" {
  return value ? "true" : "false";
}
