#!/usr/bin/env node
/**
 * Writes docs/performance-journey.html: one self-contained page built only from what the
 * repository records, so it never needs editing by hand.
 *
 * Sources:
 *   - git history (every commit, its message, size and the "A -> B ms" figures in it)
 *   - scripts/bench/*history*.json (every bench session; new ones go to history.json)
 *   - before -> after tables in README.md and docs/*.md
 *   - the dated Project Learnings in AGENTS.md
 *
 * Usage: node scripts/journey/build.mjs [--out <file>]
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "../..");
const outIndex = process.argv.indexOf("--out");
const OUT = resolve(
  ROOT,
  outIndex > -1 ? process.argv[outIndex + 1] : "docs/performance-journey.html",
);

function git(args) {
  return execFileSync("git", args, { cwd: ROOT, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
}

/** Local paths carry the machine's user name: keep only the file name. */
function scrub(text) {
  return text
    .replace(/[A-Za-z]:[\\/](?:[^\s"'`|()<>[\]]+[\\/])+/g, "")
    .replace(/\/(?:Users|home)\/[^/\s]+\//g, "~/");
}

const round = (value, digits = 2) => {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
};

// ---------------------------------------------------------------------------------------
// "A -> B unit" figures in free text (commit messages, lessons)

const NUM = String.raw`\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?`;
const UNIT = String.raw`MB\/s|MiB\/s|GB\/s|GiB\/s|ms|µs|ns|sec|s|bytes|KiB|KB|kB|MiB|MB|GiB|GB`;
const PAIR_RE = new RegExp(
  String.raw`(?<![\w.,/])(${NUM})\s?(${UNIT})?(?:\s*(?:→|->|=>)\s*|\s+to\s+)(${NUM})\s?(${UNIT})(?![\w/])`,
  "g",
);
const INSTEAD_RE = new RegExp(
  String.raw`(?<![\w.,/])(${NUM})\s?(${UNIT})\s+instead of\s+(${NUM})\s?(${UNIT})(?![\w/])`,
  "g",
);

/** Unit -> [kind, factor to the kind's base unit (ms, MB, MB/s)]. */
const UNITS = {
  ns: ["time", 1e-6],
  µs: ["time", 1e-3],
  ms: ["time", 1],
  s: ["time", 1000],
  sec: ["time", 1000],
  bytes: ["size", 1 / 1048576],
  kB: ["size", 1 / 1024],
  KB: ["size", 1 / 1024],
  KiB: ["size", 1 / 1024],
  MB: ["size", 1],
  MiB: ["size", 1],
  GB: ["size", 1024],
  GiB: ["size", 1024],
  "MB/s": ["rate", 1],
  "MiB/s": ["rate", 1],
  "GB/s": ["rate", 1024],
  "GiB/s": ["rate", 1024],
};

const TRAILING_FILLER = new Set(
  "from by of at was were is are went goes go dropped drops drop fell falls cut cuts take takes took now in on and the a an its their than with measured rose grew grows moved improved down up about roughly just only still per = ~ — – -".split(
    " ",
  ),
);
const LEADING_FILLER = new Set("and or but while then to the a an also".split(" "));

const toNumber = (text) => Number(text.replaceAll(",", ""));

/** The few words naming a figure: the end of the clause before it, or of the one before that. */
function labelBefore(text, from, index) {
  const head = text.slice(Math.max(from, index - 90), index);
  const clauses = head.split(/\.\s|,\s|[;:!?()[\]\n/]|\s[-–—]\s/);
  for (let k = clauses.length - 1; k >= Math.max(0, clauses.length - 2); k--) {
    const words = clauses[k].trim().split(/\s+/).filter(Boolean);
    while (words.length > 0 && TRAILING_FILLER.has(words.at(-1).toLowerCase())) words.pop();
    while (words.length > 0 && LEADING_FILLER.has(words[0].toLowerCase())) words.shift();
    if (words.length > 0) return words.slice(-5).join(" ");
  }
  return "";
}

/** Every "A -> B unit" or "B unit instead of A unit" figure in `text`, deduplicated. */
function extractDeltas(text) {
  const flat = text.replace(/\n\s*[-*]\s+/g, ". ").replace(/\s*\n\s*/g, " ");
  const matches = [
    ...[...flat.matchAll(PAIR_RE)].map((m) => ({ m, a: 1, au: 2, b: 3, bu: 4 })),
    // "280 ms instead of 319 ms": the second figure is the old one. Same unit only, so
    // "2.5 s instead of 300 ms" (a bin edge) is not read as a timing.
    ...[...flat.matchAll(INSTEAD_RE)]
      .filter(({ 2: u1, 4: u2 }) => u1 === u2)
      .map((m) => ({ m, a: 3, au: 4, b: 1, bu: 2 })),
  ].sort((x, y) => x.m.index - y.m.index);
  const found = [];
  let end = 0;
  let previous = null;
  for (const { m, a: ai, au, b: bi, bu } of matches) {
    const bUnit = m[bu];
    const [kind, bFactor] = UNITS[bUnit];
    let a = toNumber(m[ai]);
    const b = toNumber(m[bi]);
    const aUnit = m[au];
    if (aUnit && aUnit !== bUnit) {
      const [aKind, aFactor] = UNITS[aUnit];
      if (aKind !== kind) continue;
      a = (a * aFactor) / bFactor;
    }
    if (!(a > 0) || !(b > 0) || a === b) continue;
    let label = labelBefore(flat, end, m.index);
    // "869 -> 460 ms / 901 -> 469 MB": the second figure belongs to the first one's label.
    if (!label && previous && /^[\s/,;]*$/.test(flat.slice(end, m.index))) label = previous.label;
    const delta = { label, a: round(a, 3), b, unit: bUnit, kind };
    found.push(delta);
    previous = delta;
    end = m.index + m[0].length;
  }
  const seen = new Set();
  return found.filter((d) => {
    const key = `${d.a}|${d.b}|${d.unit}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// ---------------------------------------------------------------------------------------
// Commits

const CONVENTIONAL = {
  perf: "perf",
  feat: "feature",
  fix: "fix",
  docs: "docs",
  chore: "maintenance",
  style: "maintenance",
  refactor: "maintenance",
  build: "maintenance",
  test: "maintenance",
  ci: "maintenance",
};
const PERF_WORDS =
  /\b(speed|faster|fast|quicker|cheaper|cut|reduce|lower|shrink|optimi[sz]e|throughput|latency|memory|rss|parallel|simd|zero-copy|shards?|sub-1s|ms)\b/i;

function classify(subject, parents, deltas) {
  if (parents > 1 || /^Merge\b/.test(subject)) return "merge";
  const prefix = /^(\w+)(?:\([^)]*\))?!?:/.exec(subject)?.[1]?.toLowerCase();
  if (prefix && CONVENTIONAL[prefix]) return CONVENTIONAL[prefix];
  if (/^(docs?|document)\b|\bREADME\b/i.test(subject)) return "docs";
  if (PERF_WORDS.test(subject) || deltas.length > 0) return "perf";
  if (/\b(fix(es|ed)?|correct|repair|wrong|broken|crash)\b/i.test(subject)) return "fix";
  if (
    /^(add|show|support|restore|redesign|rebuild|rework|allow|let|introduce|replace|open|accept|keep|make|close|count|report|narrow|remove|drop|load|use|put|improve|identify|compact|check)\b/i.test(
      subject,
    )
  )
    return "feature";
  return "maintenance";
}

function readCommits() {
  const raw = git([
    "log",
    "--reverse",
    "--shortstat",
    "--format=%x1e%H%x1f%h%x1f%aI%x1f%P%x1f%s%x1f%b%x1f",
  ]);
  const commits = [];
  for (const record of raw.split("\x1e")) {
    if (!record.trim()) continue;
    const [hash, short, date, parents, subject, body, stat = ""] = record.split("\x1f");
    const files = /(\d+) files? changed/.exec(stat);
    const added = /(\d+) insertions?\(\+\)/.exec(stat);
    const removed = /(\d+) deletions?\(-\)/.exec(stat);
    const text = scrub(
      body
        .split("\n")
        .filter((line) => !/^\s*(co-authored-by|signed-off-by):/i.test(line))
        .join("\n")
        .trim(),
    );
    const deltas = extractDeltas(`${subject}. ${text}`);
    commits.push({
      h: hash,
      s: short,
      t: date,
      subject: scrub(subject),
      body: text,
      kind: classify(subject, parents.trim().split(/\s+/).filter(Boolean).length, deltas),
      files: files ? Number(files[1]) : 0,
      add: added ? Number(added[1]) : 0,
      del: removed ? Number(removed[1]) : 0,
      deltas,
    });
  }
  return commits;
}

// ---------------------------------------------------------------------------------------
// Bench sessions

/** Canonical metric -> the keys the bench scripts have used for it. `*Sec` keys are seconds. */
const METRIC_KEYS = {
  ready: ["uploadToReadySec", "uiReadyMs", "uploadToReadyMs"],
  parse: ["parseWallSec"],
  native: ["nativeMs"],
  extract: ["extractWallSec", "extractWallMs"],
  throughput: ["throughputMBps"],
  memory: ["browserRssPeakMB", "peakRssMB", "rssPeakMB"],
  reagg: ["reaggAvgMs"],
  wasmHeap: ["workerWasmHeapMB"],
  heap: ["jsHeapPeakMB"],
};

function stat(value, key) {
  const scale = key.endsWith("Sec") ? 1000 : 1;
  if (typeof value === "number" && Number.isFinite(value)) return [round(value * scale)];
  if (value && typeof value.avg === "number" && Number.isFinite(value.avg)) {
    const out = [round(value.avg * scale)];
    if (typeof value.min === "number" && typeof value.max === "number")
      out.push(round(value.min * scale), round(value.max * scale));
    return out;
  }
  return null;
}

function metricsOf(summary) {
  const m = {};
  if (!summary) return m;
  for (const [metric, keys] of Object.entries(METRIC_KEYS)) {
    for (const key of keys) {
      const value = stat(summary[key], key);
      if (value) {
        m[metric] = value;
        break;
      }
    }
  }
  return m;
}

function numericFields(object) {
  if (!object || typeof object !== "object") return undefined;
  const out = {};
  for (const [key, value] of Object.entries(object))
    if (typeof value === "number" && Number.isFinite(value)) out[key] = round(value);
  return Object.keys(out).length > 0 ? out : undefined;
}

/** What a session is about. The file tells it for the sessions before December 2026. */
function appOf(file, entry) {
  if (entry.loaded) {
    if (entry.inputs.length > 1) return "batch";
    if (/\.(zip|rar|7z|tar|t?gz|t?xz|t?bz2)$/i.test(entry.inputs[0].name)) return "archive";
    const [kind] = Object.keys(entry.loaded);
    return kind === "mongo" ? "mongodb" : kind;
  }
  const stem = basename(file, ".json").replace(/_?history$/, "");
  if (stem === "") return "pm2";
  if (stem.includes("batch")) return "batch";
  if (stem.includes("mongo") || entry.app === "mongodb") return "mongodb";
  if (stem.includes("nginx") || entry.app === "nginx") return "nginx";
  if (stem.includes("zip") || entry.app === "zip-archive") return "archive";
  return entry.app ?? stem;
}

function readSessions() {
  const dir = join(ROOT, "scripts/bench");
  const files = existsSync(dir)
    ? readdirSync(dir)
        .filter((f) => /history.*\.json$|_history\.json$/.test(f))
        .sort()
    : [];
  const sessions = [];
  for (const file of files) {
    let entries;
    try {
      entries = JSON.parse(readFileSync(join(dir, file), "utf8"));
    } catch {
      continue;
    }
    if (!Array.isArray(entries)) continue;
    for (const e of entries) {
      const at = e.id ?? e.at;
      if (!at || !e.summary) continue;
      const app = appOf(file, e);
      const commit = e.git?.commit ?? e.gitCommit ?? null;
      const base = {
        source: file,
        app,
        t: at,
        c: commit,
        dirty: e.git?.dirty ?? null,
        branch: e.git?.branch ?? null,
        note: e.note ? scrub(String(e.note)) : null,
        runs: e.runs ?? null,
      };
      if (Array.isArray(e.inputs)) {
        // Batch imports: several inputs, and one summary per target.
        const names = e.inputs.map((i) => scrub(i.name));
        const corpus = names.length === 1 ? names[0] : `${names.length} files`;
        const key = [...names].sort().join("|");
        const mb = round((e.inputBytes ?? 0) / 1048576, 1);
        for (const target of ["browser", "native"]) {
          const m = metricsOf(e.summary[target]);
          const wall = stat(e.summary[target]?.wallMs, "wallMs");
          if (wall) m[target === "native" ? "native" : "parse"] = wall;
          if (Object.keys(m).length === 0) continue;
          sessions.push({ ...base, target, corpus, key, mb, inputs: names, m });
        }
        continue;
      }
      const corpus = scrub(basename(String(e.file ?? "unknown").replaceAll("\\", "/")));
      const target = /native|tauri|desktop/i.test(e.method ?? "") ? "native" : "browser";
      sessions.push({
        ...base,
        target,
        corpus,
        key: corpus,
        mb: typeof e.fileMB === "number" ? round(e.fileMB, 1) : null,
        m: metricsOf(e.summary),
        res: numericFields(e.result),
      });
    }
  }
  sessions.sort((a, b) => a.t.localeCompare(b.t));
  return sessions;
}

// ---------------------------------------------------------------------------------------
// Before -> after tables in README.md and docs/*.md

const MONTHS =
  "January|February|March|April|May|June|July|August|September|October|November|December";
const DATE_RES = [
  new RegExp(String.raw`\b(${MONTHS}) (\d{1,2})(?:[–-]\d{1,2})?, (\d{4})`),
  /\b(20\d\d)-(\d\d)-(\d\d)\b/,
];

function findDate(text) {
  const long = DATE_RES[0].exec(text);
  const iso = DATE_RES[1].exec(text);
  const candidates = [];
  if (long) {
    const month = MONTHS.split("|").indexOf(long[1]) + 1;
    candidates.push({
      index: long.index,
      date: `${long[3]}-${String(month).padStart(2, "0")}-${long[2].padStart(2, "0")}`,
    });
  }
  if (iso) candidates.push({ index: iso.index, date: iso[0] });
  candidates.sort((a, b) => a.index - b.index);
  return candidates[0]?.date ?? null;
}

const cleanCell = (cell) =>
  cell
    .replace(/\*\*/g, "")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .trim();

const TABLE_UNIT = String.raw`MiB\/s|MB\/s|ms|s|MiB|MB|GiB|GB|KB|KiB|bytes|crates`;
const CELL_PAIR_RE = new RegExp(
  String.raw`(?<![\d,.–-])~?(${NUM})\s?(${TABLE_UNIT})?\s*→\s*~?(${NUM})(?![\d–-])\s?(${TABLE_UNIT})?\b`,
  "g",
);

function headerUnit(header) {
  return (
    new RegExp(String.raw`\b(${TABLE_UNIT})\b|\((${TABLE_UNIT})\)`)
      .exec(header)
      ?.slice(1)
      .find(Boolean) ?? ""
  );
}

function parseCell(cell, header) {
  const pairs = [];
  let last = 0;
  for (const m of cell.matchAll(CELL_PAIR_RE)) {
    const unit = m[4] ?? m[2] ?? headerUnit(header);
    const label = cell
      .slice(last, m.index)
      .replace(/[;,]\s*$/, "")
      .replace(/^[;,]\s*/, "")
      .trim();
    pairs.push({ label, a: toNumber(m[1]), b: toNumber(m[3]), unit });
    last = m.index + m[0].length;
  }
  return pairs;
}

function splitRow(line) {
  const cells = line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|");
  return cells.map((c) => c.trim());
}

function readStudies() {
  const docs = existsSync(join(ROOT, "docs"))
    ? readdirSync(join(ROOT, "docs"))
        .filter((f) => f.endsWith(".md"))
        .sort()
        .map((f) => `docs/${f}`)
    : [];
  const studies = [];
  for (const file of ["README.md", ...docs]) {
    const path = join(ROOT, file);
    if (!existsSync(path)) continue;
    const lines = readFileSync(path, "utf8").split(/\r?\n/);
    const docTitle = cleanCell(lines.find((l) => /^#\s/.test(l))?.replace(/^#\s+/, "") ?? file);
    const fileDate = git(["log", "-1", "--format=%aI", "--", file]).trim().slice(0, 10) || null;
    let heading = "";
    let headingLine = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const h = /^(#{1,6})\s+(.*)$/.exec(line);
      if (h) {
        heading = cleanCell(h[2]);
        headingLine = i;
        continue;
      }
      if (!line.startsWith("|") || !/^\|\s*:?-{3,}/.test(lines[i + 1] ?? "")) continue;
      const header = splitRow(line).map(cleanCell);
      const rows = [];
      let j = i + 2;
      for (; j < lines.length && lines[j].startsWith("|"); j++) rows.push(splitRow(lines[j]));
      const columns = [];
      for (let c = 1; c < header.length; c++) {
        if (/range/i.test(header[c])) continue;
        const cells = rows.map((r) => parseCell(cleanCell(r[c] ?? ""), header[c]));
        if (!cells.some((p) => p.length > 0)) continue;
        const name = header[c]
          .replace(/\s*before\s*→\s*after\s*/i, " ")
          .replace(/\s*→\s*now\b/i, "")
          .replace(/\s+/g, " ")
          .trim();
        const rate = /\/s\b|throughput/i.test(header[c]);
        columns.push({ name, rate, cells });
      }
      if (columns.length > 0) {
        let end = j;
        while (end < lines.length && !/^#{1,6}\s/.test(lines[end])) end++;
        const section = lines.slice(headingLine, end).join("\n");
        studies.push({
          file,
          doc: docTitle,
          heading,
          date: findDate(section) ?? findDate(lines.slice(0, 12).join("\n")) ?? fileDate,
          rows: rows.map((r) => cleanCell(r[0] ?? "")),
          columns,
        });
      }
      i = j - 1;
    }
  }
  // The same measurements are often tabled twice (README summary, docs detail): keep the
  // fuller table.
  const keys = studies.map(
    (s) => new Set(s.columns.flatMap((c) => c.cells.flat().map((p) => `${p.a}>${p.b}`))),
  );
  return studies.filter(
    (_, i) =>
      !keys.some(
        (other, j) =>
          j !== i &&
          (other.size > keys[i].size || (other.size === keys[i].size && j < i)) &&
          [...keys[i]].every((k) => other.has(k)),
      ),
  );
}

// ---------------------------------------------------------------------------------------
// Lessons: the dated Project Learnings in AGENTS.md

function readLessons() {
  const path = join(ROOT, "AGENTS.md");
  if (!existsSync(path)) return [];
  const text = readFileSync(path, "utf8");
  const start = text.search(/^##\s.*Learnings/m);
  if (start < 0) return [];
  const rest = text.slice(start);
  const next = rest.slice(3).search(/^##\s/m);
  const section = next < 0 ? rest : rest.slice(0, next + 3);
  const items = [];
  for (const line of section.split(/\r?\n/)) {
    if (line.startsWith("- ")) items.push(line.slice(2));
    else if (/^\s+\S/.test(line) && items.length > 0) items[items.length - 1] += ` ${line.trim()}`;
  }
  return items.map((item) => {
    const m = /^(.+?)\s\((\d{4}-\d{2}-\d{2})([^)]*)\):\s*([\s\S]*)$/.exec(item);
    const title = m ? m[1] : item.split(/[.:]\s/)[0];
    const body = scrub(m ? m[4] : item);
    return {
      title: scrub(cleanCell(title)),
      date: m ? m[2] : null,
      extra: m && m[3].trim() ? m[3].replace(/^[,;]\s*/, "").trim() : null,
      body,
      deltas: extractDeltas(body),
    };
  });
}

// ---------------------------------------------------------------------------------------
// Origin: how the README describes the state before the first fix

function readOrigin() {
  const path = join(ROOT, "README.md");
  if (!existsSync(path)) return null;
  const m = /Historical context:\s*([^\n]+?)\*?\s*$/m.exec(readFileSync(path, "utf8"));
  return m ? cleanCell(m[1].replace(/\*$/, "")) : null;
}

function readProject() {
  const path = join(ROOT, "README.md");
  if (!existsSync(path)) return null;
  const m = /^#\s+(.+)$/m.exec(readFileSync(path, "utf8"));
  return m ? cleanCell(m[1]) : null;
}

// ---------------------------------------------------------------------------------------
// Fonts: the app's self-hosted IBM Plex, inlined so the page works offline as one file

function fontFaces() {
  const faces = [
    ["IBM Plex Sans", "100 700", "ibm-plex-sans-latin-wght-normal.woff2"],
    ["IBM Plex Mono", "400", "ibm-plex-mono-latin-400-normal.woff2"],
    ["IBM Plex Mono", "500", "ibm-plex-mono-latin-500-normal.woff2"],
    ["IBM Plex Mono", "600", "ibm-plex-mono-latin-600-normal.woff2"],
  ];
  return faces
    .map(([family, weight, file]) => {
      const path = join(ROOT, "public/fonts", file);
      if (!existsSync(path)) return "";
      const data = readFileSync(path).toString("base64");
      return `@font-face{font-family:"${family}";font-style:normal;font-display:swap;font-weight:${weight};src:url(data:font/woff2;base64,${data}) format("woff2")}`;
    })
    .join("\n");
}

// ---------------------------------------------------------------------------------------

const head = git(["rev-parse", "--short", "HEAD"]).trim();
const branch = git(["rev-parse", "--abbrev-ref", "HEAD"]).trim();
const dirty = git(["status", "--porcelain"]).trim().length > 0;

const data = {
  generated: { at: new Date().toISOString(), head, branch, dirty },
  project: readProject(),
  origin: readOrigin(),
  commits: readCommits(),
  sessions: readSessions(),
  studies: readStudies(),
  lessons: readLessons(),
};

const template = readFileSync(join(HERE, "template.html"), "utf8");
// JSON inside <script>: "<" escaped so no string in the data can close the tag.
const json = JSON.stringify(data).replace(/</g, "\\u003c");
const html = template
  .replace("/*__FONTS__*/", () => fontFaces())
  .replace("__JOURNEY_DATA__", () => json);
writeFileSync(OUT, html);

const kb = (Buffer.byteLength(html) / 1024).toFixed(0);
console.log(
  `Wrote ${OUT} (${kb} KB): ${data.commits.length} commits, ${data.sessions.length} bench sessions, ` +
    `${data.studies.length} before/after tables, ${data.lessons.length} lessons.`,
);
