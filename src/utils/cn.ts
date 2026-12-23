type ClassValue = string | false | 0 | null | undefined | readonly ClassValue[];

/**
 * What the Tailwind classes of this app set. A kind that is missing here is never replaced:
 * `pnpm check:classes` finds those.
 */
const PROPERTIES: [RegExp, string][] = [
  [/^(block|inline|inline-block|flex|inline-flex|grid|table|contents|hidden)$/, "display"],
  [/^(static|relative|absolute|fixed|sticky)$/, "position"],
  [/^truncate$/, "overflow-x overflow-y whitespace"],
  [
    /^sr-only$/,
    "position w h pt pr pb pl mt mr mb ml overflow-x overflow-y whitespace border-t border-r border-b border-l",
  ],
  [/^text-(xs|sm|base|lg|\d?xl|\[[\d.]+(px|r?em)\])$/, "font-size leading"],
  [/^text-(left|center|right|start|end)$/, "align"],
  [/^text-([a-z]+-\d|white|black|current|transparent|inherit)/, "color"],
  [/^font-(normal|medium|semibold|bold)$/, "weight"],
  [/^font-(sans|mono)/, "family"],
  [/^bg-(?!size-)/, "background"],
  [/^flex-(\d|auto|none|\[)/, "flex grow shrink basis"],
  [/^border(-\d)?$/, "border-t border-r border-b border-l"],
  [/^border-([trbl])(-\d)?$/, "border-$1"],
  [/^border-([a-z]+-\d\d|white|black|transparent|current)/, "border-color"],
  [/^ring(-\d)?$/, "ring"],
  [/^ring-([a-z]+-\d|white|black|transparent)/, "ring-color"],
  [/^shadow(-(2?xs|sm|md|lg|\d?xl|none|\[.*))?$/, "shadow"],
  [/^shadow-([a-z]+-\d|white|black|transparent)/, "shadow-color"],
  [/^rounded(-(xs|sm|md|lg|\d?xl|full|none|\[.*))?$/, "radius"],
  [/^size-/, "w h"],
  [/^inset-(?![xy]-)/, "top right bottom left"],
  [/^inset-y-/, "top bottom"],
  [/^inset-x-/, "left right"],
  [/^overflow-(?![xy]-)/, "overflow-x overflow-y"],
  [/^gap-(?![xy]-)/, "gap-x gap-y"],
  [/^-?([mp])-/, "$1t $1r $1b $1l"],
  [/^-?([mp])x-/, "$1l $1r"],
  [/^-?([mp])y-/, "$1t $1b"],
  [
    /^-?([mp][trbl]|(?:(?:min|max)-)?[wh]|(?:gap|overflow|translate|space)-[xy]|top|right|bottom|left|(?:grid|auto)-(?:cols|rows)|(?:col|row)-span|items|justify|self|origin|scale|rotate|leading|tracking|whitespace|break|fill|stroke|opacity|bg-size|backdrop-blur|outline-offset|cursor|transition|duration|animate|shrink|grow|basis|z)(-.*|$)/,
    "$1",
  ],
];
/** The part of a class before its last colon outside of brackets, such as `dark:hover:`. */
const VARIANT = /^(?:(?:\[[^\]]*\]|[^:[])*:)*/;

/**
 * The app has a few hundred different combinations, and asks again for each row it shows. For
 * text that was just put together, an object finds them twice as fast as a `Map`.
 */
const merged: Record<string, string> = Object.create(null);

/** Joins class names. If two of them set the same property, only the last one stays. */
export function cn(...values: ClassValue[]): string {
  const names = join(values);
  return (merged[names] ??= merge(names));
}

function join(values: readonly ClassValue[]): string {
  let names = "";
  for (let index = 0; index < values.length; index++) {
    const value = values[index];
    if (!value) continue;
    const name = typeof value === "string" ? value : join(value);
    if (name) names = names ? names + " " + name : name;
  }
  return names;
}

function merge(names: string): string {
  const taken = new Set<string>();
  return names
    .split(/\s+/)
    .reverse()
    .filter((name) => {
      const variant = VARIANT.exec(name)?.[0] ?? "";
      const base = name.slice(variant.length);
      const [kind, properties] = PROPERTIES.find(([kind]) => kind.test(base)) ?? [];
      if (!kind || !properties) return true;
      const prefix = kind.exec(base)?.[0] ?? "";
      const sets = prefix.replace(kind, properties).split(" ");
      const replaced = sets.every((property) => taken.has(variant + property));
      for (const property of sets) taken.add(variant + property);
      return !replaced;
    })
    .reverse()
    .join(" ");
}
