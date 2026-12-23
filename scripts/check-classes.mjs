/**
 * Checks after `vite build` that `cn` knows all Tailwind classes of the app: if two of them set
 * the same properties, the later one has to replace the earlier one.
 */
import { globSync, readFileSync } from "node:fs";
import { cn } from "../src/utils/cn.ts";

const css = globSync("dist/assets/*.css").map((path) => readFileSync(path, "utf8"));
if (css.length === 0) throw new Error("dist/ has no styles: run `pnpm build` first");

/** The classes that set the same properties. */
const groups = new Map();
for (const [, name, body] of css.join("").matchAll(/[{}]\.((?:\\.|[\w-])+)\{([^{}]+)\}/g)) {
  const key = [...body.matchAll(/(?:^|;)([\w-]+):/g)].map(([, property]) => property).join(" ");
  if (!groups.has(key)) groups.set(key, new Set());
  groups.get(key).add(name.replace(/\\(.)/g, "$1"));
}

let missed = 0;
for (const [properties, names] of groups) {
  // One pair tells enough about a group. Variants, such as `sm:`, replace nothing without them,
  // our own classes nothing at all, and "container" is only a word in a text of the app.
  const plain = [...names].filter(
    (name) => !/^(container$|iso-|panel-)|:/.test(name.replace(/\[.*?\]/g, "")),
  );
  for (const name of plain.slice(1)) {
    if (cn(plain[0], name) === name) continue;
    console.error(`cn keeps both "${plain[0]}" and "${name}", which set ${properties}`);
    missed++;
  }
}
console.log(`${groups.size} kinds of classes, ${missed} pairs that cn does not know`);
process.exitCode = missed ? 1 : 0;
