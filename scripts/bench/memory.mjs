/** Samples how much memory a program and the ones it started use. */
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

const isWindows = process.platform === "win32";
const POWERSHELL = ["-NoProfile", "-NonInteractive", "-Command"];

/** A line per process: its id, that of its parent, and when it started. */
const [LIST, LIST_ARGS] = isWindows
  ? [
      "powershell.exe",
      [
        ...POWERSHELL,
        'Get-CimInstance Win32_Process | % { "$($_.ProcessId) $($_.ParentProcessId) $($_.CreationDate.Ticks)" }',
      ],
    ]
  : ["ps", ["-eo", "pid=,ppid="]];

/** Writes the bytes that processes use, ten times a second. */
const watchCommand = (ids) =>
  isWindows
    ? [
        "powershell.exe",
        [
          ...POWERSHELL,
          `while ($true) {
            $sum = (Get-Process -Id ${ids} -ErrorAction SilentlyContinue | Measure-Object WorkingSet64 -Sum).Sum
            [Console]::Out.WriteLine($sum)
            Start-Sleep -Milliseconds 100
          }`,
        ],
      ]
    : [
        "sh",
        [
          "-c",
          `while sleep 0.1; do ps -o rss= -p ${ids} | awk '{ sum += $1 } END { print sum * 1024 }'; done`,
        ],
      ];

async function processTree(root) {
  const { stdout } = await promisify(execFile)(LIST, LIST_ARGS, { windowsHide: true });
  const rows = stdout
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number));
  // Windows gives the id of a process that ended to a new one, which then seems to be the parent.
  const startOf = new Map(rows.map(([id, , start = 0]) => [id, start]));
  const tree = new Set([root]);
  for (let size = 0; size < tree.size;) {
    size = tree.size;
    for (const [id, parent, start = 0] of rows) {
      if (tree.has(parent) && start >= startOf.get(parent)) tree.add(id);
    }
  }
  return [...tree];
}

/** Starts to sample. `stop` gives the first, the largest and the last sample, in MB. */
export async function watchMemory(pid) {
  const ids = await processTree(pid);
  const [command, args] = watchCommand(ids.join(","));
  const child = spawn(command, args, { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  const samples = [];
  const lines = createInterface(child.stdout);
  lines.on("line", (line) => {
    const megabytes = Number(line) / 1024 / 1024;
    if (megabytes > 0) samples.push(megabytes);
  });
  await once(lines, "line");
  return {
    stop() {
      child.kill();
      return { before: samples[0], peak: Math.max(...samples), after: samples.at(-1) };
    },
  };
}
