/**
 * Checks what docs/architecture says about the modules of the page and the Rust crates, and that
 * the docs only name files that exist: `pnpm check:architecture`.
 */
import { existsSync, globSync, readFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { parseSync } from "vite";

process.chdir(join(import.meta.dirname, ".."));

/** Folders of `src`, each of which may import from those before it. Those of one row are apart. */
const LAYERS = [
  ["utils"],
  ["preferences"],
  ["logs"],
  ["pm2", "mongo", "nginx"],
  ["wasm"],
  ["workers"],
  ["engine"],
  ["store"],
  ["session"],
  ["export"],
  ["components/ui"],
  ["components/charts"],
  ["components/pm2", "components/mongo", "components/nginx"],
  ["components/shell"],
  // `App.tsx` and `main.tsx`
  ["."],
];

/** The Rust crates, in the same way: each may use those before it, and no other of its row. */
const CRATES = [
  ["simd-core", "js-core", "pool-core"],
  ["json-core", "wire-core"],
  ["inflate-core"],
  ["archive-core"],
  ["unrar-rs"],
  ["zip-core", "rar-core", "xlsx-core"],
  ["request-core"],
  ["pm2-core", "mongo-core", "nginx-core"],
  ["app"],
];

/** Folders of what needs a page, so no worker may load them. */
const PAGE_ONLY = ["preferences", "store", "session", "export", "components"];

/** What only these modules may use, by name or by the module it is from. */
const RESERVED = [
  {
    // Nothing leaves the computer, except the addresses that the user looks up.
    uses: /\b(fetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon)\(/,
    by: ["engine/desktop/engine.ts", "nginx/ipLookup.ts", "wasm/core.ts"],
  },
  {
    uses: /\blocalStorage\b/,
    by: ["utils/createStore.ts", "preferences/preferences.ts", "session/bench.ts"],
  },
  { uses: /\bchrome\?*\.webview\b/, by: ["engine/desktop/host.ts", "utils/platform.ts"] },
];

const problems = [];

/** The modules of a folder with what they import and export. */
function readModules(folder) {
  const paths = globSync(`${folder}/**/*.{ts,tsx,mjs}`).map((path) => path.replaceAll("\\", "/"));
  const modules = new Map(paths.map((path) => [path, readModule(path)]));
  for (const [path, module] of modules) {
    for (const link of module.links) {
      const target = posix.join(dirname(path), link.from.replace(/\?.*$/, ""));
      link.path = [target, `${target}.ts`, `${target}.tsx`].find((path) => existsSync(path));
      if (!link.path) problems.push(`${path} imports ${link.from}, which does not exist`);
    }
  }
  return modules;
}

function readModule(path) {
  const text = readFileSync(path, "utf8");
  const { module, comments, errors } = parseSync(path, text);
  if (errors.length > 0) throw new Error(`${path}: ${errors[0].message}`);
  const links = [];
  const link = (from, name, isType) => {
    if (from.startsWith(".")) links.push({ from, name, isType });
  };
  for (const { moduleRequest, entries } of module.staticImports) {
    if (entries.length === 0) link(moduleRequest.value, null, false);
    for (const { importName, isType } of entries) {
      link(moduleRequest.value, nameOf(importName), isType);
    }
  }
  const exports = [];
  for (const { entries } of module.staticExports) {
    for (const { moduleRequest, importName, exportName, isType } of entries) {
      if (moduleRequest) link(moduleRequest.value, nameOf(importName), isType);
      if (exportName.kind !== "None") exports.push(exportName.name ?? "default");
    }
  }
  for (const { moduleRequest } of module.dynamicImports) {
    const from = text.slice(moduleRequest.start, moduleRequest.end);
    if (/^["']/.test(from)) link(from.slice(1, -1), "*", false);
  }
  return { links, exports, code: withoutComments(text, comments) };
}

/** `*` stands for all names of a module. */
const nameOf = ({ kind, name }) => (kind === "Default" ? "default" : (name ?? "*"));

function withoutComments(text, comments) {
  let code = "";
  let end = 0;
  for (const comment of comments) {
    code += text.slice(end, comment.start);
    end = comment.end;
  }
  return code + text.slice(end);
}

const src = readModules("src");

/** The row of a module in `LAYERS`, and the folder in there. */
function layerOf(path) {
  const inside = path.slice("src/".length);
  const folders = LAYERS.flatMap((row, rank) => row.map((folder) => ({ rank, folder })));
  return (
    folders.find(({ folder }) => inside.startsWith(`${folder}/`)) ??
    (inside.includes("/") ? undefined : folders.at(-1))
  );
}

function checkLayers() {
  for (const [path, { links }] of src) {
    const own = layerOf(path);
    if (!own) problems.push(`${path} is in a folder that LAYERS does not know`);
    for (const { path: target } of links) {
      const other = target?.startsWith("src/") && layerOf(target);
      if (!own || !other || other.folder === own.folder || other.rank < own.rank) continue;
      problems.push(`${path} imports ${target}: ${own.folder} may not depend on ${other.folder}`);
    }
  }
}

function checkCrates() {
  const rankOf = (crate) => CRATES.findIndex((row) => row.includes(crate));
  for (const file of globSync("{desktop,wasm/*,wasm/vendor/*}/Cargo.toml")) {
    const text = readFileSync(file, "utf8");
    const [, crate] = /^name = "(.+)"/m.exec(text);
    if (rankOf(crate) < 0) problems.push(`${file} has a crate that CRATES does not know`);
    for (const [, other] of text.matchAll(/^([\w-]+) = \{[^}]*\bpath = /gm)) {
      if (rankOf(other) >= rankOf(crate)) problems.push(`${crate} may not depend on ${other}`);
    }
  }
}

/** Finds groups of modules that import each other (Tarjan's algorithm). */
function checkCycles() {
  const found = new Map();
  const stack = [];
  const visit = (path) => {
    const node = { index: found.size, low: found.size, isOpen: true };
    found.set(path, node);
    stack.push(path);
    for (const { path: target } of src.get(path)?.links ?? []) {
      if (!src.has(target)) continue;
      const other = found.get(target) ?? visit(target);
      if (other.isOpen) node.low = Math.min(node.low, other.low);
    }
    if (node.low === node.index) {
      const cycle = stack.splice(stack.indexOf(path));
      for (const member of cycle) found.get(member).isOpen = false;
      if (cycle.length > 1) problems.push(`These import each other: ${cycle.join(", ")}`);
    }
    return node;
  };
  for (const path of src.keys()) if (!found.has(path)) visit(path);
}

function checkWorkers() {
  const entries = [...src.values()]
    .flatMap(({ links }) => links)
    .filter(({ from }) => from.endsWith("?worker"));
  if (entries.length === 0) problems.push("No worker was found: has their import changed?");
  for (const { path: entry } of entries) {
    const loadedBy = new Map([[entry, null]]);
    for (const path of loadedBy.keys()) {
      for (const link of src.get(path)?.links ?? []) {
        if (!link.isType && !loadedBy.has(link.path)) loadedBy.set(link.path, path);
      }
    }
    for (const [path, by] of loadedBy) {
      if (PAGE_ONLY.some((folder) => path?.startsWith(`src/${folder}/`)))
        problems.push(`The worker ${entry} loads ${path}, imported by ${by}`);
    }
  }
}

function checkReserved() {
  for (const [path, { code }] of src) {
    for (const { uses, by } of RESERVED) {
      const [name] = uses.exec(code) ?? [];
      if (name && !by.includes(path.slice("src/".length)))
        problems.push(`${path} uses ${name}, which is reserved for ${by.join(", ")}`);
    }
  }
}

/** Finds exports that no other module takes. */
function checkExports() {
  const used = new Map([...src.keys()].map((path) => [path, new Set()]));
  const others = [...readModules("tests").values(), ...readModules("scripts").values()];
  for (const { links } of [...src.values(), ...others]) {
    for (const { path, name } of links) used.get(path)?.add(name);
  }
  for (const [path, { exports }] of src) {
    const names = used.get(path);
    if (names.has("*")) continue;
    const unused = exports.filter((name) => !names.has(name));
    if (unused.length > 0)
      problems.push(`${path} exports what nobody imports: ${unused.join(", ")}`);
  }
}

/** Finds paths in the docs, and in comments, that lead nowhere. */
function checkPaths() {
  const files = [
    "README.md",
    ...globSync("docs/architecture/*.md"),
    ...globSync("{src,scripts,tests}/**/*.{ts,tsx,mjs,css}"),
    ...globSync("{desktop,wasm}/**/*.rs", { exclude: ["**/target/**", "**/vendor/**"] }),
  ];
  const root = "src|desktop|wasm|scripts|tests|docs";
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    for (const [, path] of text.matchAll(new RegExp(`\`((?:${root})/[\\w./{},*-]+)\``, "g"))) {
      const isFound = expand(path).every((one) => globSync(one).length > 0);
      if (!isFound) problems.push(`${file} names ${path}, which does not exist`);
    }
  }
}

/** Finds links between the docs that lead nowhere. */
function checkLinks() {
  for (const file of ["README.md", ...globSync("docs/**/*.md")]) {
    for (const [, target] of readFileSync(file, "utf8").matchAll(/\]\(([^)#\s]+)[^)]*\)/g)) {
      const isOutside = /^\w+:/.test(target);
      if (!isOutside && !existsSync(join(dirname(file), decodeURI(target))))
        problems.push(`${file} links to ${target}, which does not exist`);
    }
  }
}

/** Each of the paths that `a/{b,c}` stands for. */
function expand(path) {
  const [group, inner] = /\{([^{}]*)\}/.exec(path) ?? [];
  if (!group) return [path];
  return inner.split(",").flatMap((part) => expand(path.replace(group, part)));
}

/** The app has no code from outside that it could do without. */
function checkDependencies() {
  const { dependencies } = JSON.parse(readFileSync("package.json", "utf8"));
  const extra = Object.keys(dependencies).filter(
    (name) => !/^(solid-js|@solidjs\/web)$/.test(name),
  );
  if (extra.length > 0) problems.push(`package.json has new dependencies: ${extra.join(", ")}`);
  const crates = readFileSync("Cargo.lock", "utf8").split("[[package]]").slice(1);
  for (const crate of crates) {
    const [, name] = /name = "(.+)"/.exec(crate);
    if (crate.includes("\nsource = "))
      problems.push(`Cargo.lock has the crate ${name} from outside`);
  }
}

checkLayers();
checkCrates();
checkCycles();
checkWorkers();
checkReserved();
checkExports();
checkPaths();
checkLinks();
checkDependencies();

for (const problem of new Set(problems)) console.error(problem);
console.log(`${src.size} modules checked, ${new Set(problems).size} problems`);
if (problems.length > 0) process.exitCode = 1;
