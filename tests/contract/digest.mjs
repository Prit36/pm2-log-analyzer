/** Makes reports comparable between runs and small enough to keep in the repository. */
import { createHash } from "node:crypto";

const hash = (text) => createHash("sha256").update(text).digest("hex").slice(0, 12);

/**
 * Values that every run gives alike: sums of floats differ in their last digits with the order
 * that parallel parsers finish in, and typed arrays arrive as objects with an index per value.
 */
function stable(value) {
  if (typeof value === "number")
    return Number.isInteger(value) ? value : Number(value.toPrecision(6));
  if (Array.isArray(value)) return value.map(stable);
  if (value === null || typeof value !== "object") return value;
  const keys = Object.keys(value);
  if (keys.length > 0 && keys.every((key, index) => key === String(index))) {
    return Object.values(value).map(stable);
  }
  return Object.fromEntries(keys.sort().map((key) => [key, stable(value[key])]));
}

/** `report` with each large part replaced by its size and a hash. */
export function digest(report) {
  const shorten = (value, depth) => {
    const text = JSON.stringify(value) ?? "undefined";
    if (text.length <= 200) return value;
    if (depth > 0 && !Array.isArray(value)) {
      return Object.fromEntries(
        Object.entries(value).map(([key, part]) => [key, shorten(part, depth - 1)]),
      );
    }
    const size = Array.isArray(value) ? `${value.length} rows` : `${text.length} characters`;
    return `${size} #${hash(text)}`;
  };
  return shorten(stable(report), 3);
}

/** Every path at which two digests differ, with both values. */
export function differences(before, after, path = "") {
  if (JSON.stringify(before) === JSON.stringify(after)) return [];
  const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
  if (!isObject(before) || !isObject(after)) {
    return [`${path}: ${JSON.stringify(before)} is now ${JSON.stringify(after)}`];
  }
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap((key) =>
    differences(before[key], after[key], path ? `${path} > ${key}` : key),
  );
}
