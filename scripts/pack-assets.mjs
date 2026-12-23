/**
 * Deflates every file of `dist` for the desktop build (`desktop/build.rs`), which embeds them.
 * Usage: node scripts/pack-assets.mjs <output folder>
 * Writes the packed files and `assets.rs`, a table of each file's path, unpacked size and bytes.
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";

const dist = join(import.meta.dirname, "../dist");
const [, , out] = process.argv;

const rows = readdirSync(dist, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile())
  .map((entry, index) => {
    const path = join(entry.parentPath, entry.name);
    const bytes = readFileSync(path);
    writeFileSync(join(out, `asset${index}`), deflateRawSync(bytes, { level: 9, memLevel: 9 }));
    const name = path.slice(dist.length).replaceAll("\\", "/");
    return `(${JSON.stringify(name)}, ${bytes.length}, include_bytes!("asset${index}")),\n`;
  });
writeFileSync(
  join(out, "assets.rs"),
  `static ASSETS: &[(&str, usize, &[u8])] = &[\n${rows.join("")}];\n`,
);
