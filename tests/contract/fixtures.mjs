/** Writes the made-up logs and archives that the contract tests import. */
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { crc32, deflateRawSync, gzipSync } from "node:zlib";
import { sampleLog } from "../../src/workers/parsers/sampleLogs.ts";

const SAMPLES = new URL("../../wasm/archive-core/tests/samples", import.meta.url);

/** The path of a new folder with all fixtures. The caller deletes it. */
export function writeFixtures() {
  const folder = mkdtempSync(join(tmpdir(), "log-contract-"));
  const write = (name, data) => {
    const path = join(folder, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, data);
  };

  const [pm2, mongo, nginx] = ["pm2", "mongo", "nginx"].map((mode) => Buffer.from(sampleLog(mode)));
  // Half of the lines, so that its bytes are not those of the whole log.
  const half = (log) => log.subarray(0, log.indexOf("\n", log.length / 2) + 1);
  const large = (log) => Buffer.concat(Array.from({ length: 40 }, () => log));
  const errors = Buffer.from("2026-01-05T00:00:00: Error: connect ECONNREFUSED\n");
  const notes = Buffer.from("The first line.\nThe second line.\n");

  write("api-out.log", pm2);
  // More endpoints than the default table limit, all tied on every numeric field.
  const ties = Array.from({ length: 100 }, (_, index) => {
    const path = String.fromCharCode(97 + Math.floor(index / 10), 97 + (index % 10));
    return "2026-01-05T10:00:00: GET /shop/" + path + " 200 1.000 ms - 32\n";
  });
  write("api-ties.log", ties.join(""));
  write("api-2-out.log", half(pm2));
  write("copy/api-out.log", pm2);
  write("mongod.log", mongo);
  write("access.log", nginx);
  write("few.log", half(nginx));
  write("mongod-2.log", half(mongo));
  write("api-error.log", errors);
  write("notes.txt", notes);
  write("one.txt", pm2);
  write("two.txt", mongo);
  write("three.txt", nginx);
  write("large/api-out.log", large(pm2));
  write("large/mongod.log", large(mongo));
  write("large/access.log", large(nginx));
  write("api-out.log.1.gz", gzipSync(pm2));

  const logs = {
    "logs/": Buffer.alloc(0),
    "logs/api-out.log": pm2,
    "logs/mongod.log": mongo,
    "logs/access.log": nginx,
    "logs/api-error.log": errors,
    "logs/.hidden.log": pm2,
    "logs/notes.txt": notes,
  };
  write("logs.zip", zip(logs));
  write("error-logs.zip", zip(logs));
  write("api-out-prefix.log", Buffer.concat([Buffer.from("Rar! startup message\n"), pm2]));
  write("error-log-archive.tar.gz", gzipSync(tar(logs)));
  write("nested-errors.zip", zip({ "error-logs.zip": zip(logs), "api-error.log": errors }));
  write("notes.zip", zip({ "notes.txt": notes }));
  write("stored.zip", zip({ "api-out.log": pm2 }, true));
  write("zip64.zip", asZip64(zip({ "api-out.log": pm2 })));
  write("logs-without-extension.txt", tar(logs));
  write("logs-2.zip", zip({ "api-2-out.log": half(pm2), "mongod-2.log": half(mongo) }));
  write("nested.zip", zip({ "inner.zip": zip(logs), "api-out.log.1.gz": gzipSync(half(pm2)) }));
  write("large.zip", zip({ "api-out.log": large(pm2), "mongod.log": large(mongo) }));
  write("damaged.zip", damage(zip({ "api-out.log": pm2, "mongod.log": mongo }), mongo));
  write(
    "damaged-access.zip",
    damage(zip({ "api-2-out.log": half(pm2), "access.log": nginx }), nginx),
  );
  write("damaged-pair.zip", damage(zip({ "api-out.log": pm2, "api-2-out.log": half(pm2) }), pm2));
  write("damaged-only.zip", damage(zip({ "api-out.log": pm2 }), pm2));
  write(
    "damaged-first.zip",
    damage(zip({ "mongod.log": mongo, "copy/mongod.log": mongo, "api-out.log": pm2 }), mongo),
  );
  write("cut.zip", zip(logs).subarray(0, 20_000));
  write("cut.log.gz", gzipSync(pm2).subarray(0, 20_000));
  write("logs.tar", tar(logs));
  write("logs.tar.gz", gzipSync(tar(logs)));
  // Ends within the MongoDB log.
  const packed = gzipSync(tar({ "api-2-out.log": half(pm2), "mongod.log": mongo }));
  write("cut.tar.gz", packed.subarray(0, packed.length - 5000));
  write("copy.zip", zip({ "few.log": half(nginx), "mongod.log": mongo }));
  cpSync(SAMPLES, join(folder, "samples"), { recursive: true });
  return folder;
}

/** A ZIP archive of `{ path: bytes }`. */
function zip(files, stored = false) {
  const parts = [];
  const directory = [];
  let offset = 0;
  for (const [name, data] of Object.entries(files)) {
    const path = Buffer.from(name);
    const packed = stored ? data : deflateRawSync(data);
    const about = Buffer.alloc(26);
    about.writeUInt16LE(20, 0);
    about.writeUInt16LE(stored ? 0 : 8, 4);
    about.writeUInt32LE(crc32(data), 10);
    about.writeUInt32LE(packed.length, 14);
    about.writeUInt32LE(data.length, 18);
    about.writeUInt16LE(path.length, 22);
    const row = Buffer.alloc(14);
    row.writeUInt32LE(offset, 10);
    // A local field need not be repeated in the central directory.
    const local = Buffer.from(about);
    const extra = Buffer.alloc(stored ? 4096 : 0);
    if (stored) {
      extra.writeUInt16LE(0xcafe);
      extra.writeUInt16LE(extra.length - 4, 2);
      local.writeUInt16LE(extra.length, 24);
    }
    parts.push(Buffer.from("PK\x03\x04"), local, path, extra, packed);
    directory.push(Buffer.from("PK\x01\x02\x14\x00"), about, row, path);
    offset += 4 + about.length + path.length + extra.length + packed.length;
  }
  const rows = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.write("PK\x05\x06");
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(rows.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, rows, end]);
}

/** Give a single-entry ZIP a ZIP64 extra field and directory, without allocating 4 GiB. */
function asZip64(zip) {
  const end = zip.subarray(-22);
  const start = end.readUInt32LE(16);
  const row = zip.subarray(start, -22);
  const extra = Buffer.alloc(28);
  extra.writeUInt16LE(1);
  extra.writeUInt16LE(24, 2);
  for (const [index, offset] of [24, 20, 42].entries()) {
    extra.writeBigUInt64LE(BigInt(row.readUInt32LE(offset)), 4 + 8 * index);
    row.writeUInt32LE(0xffffffff, offset);
  }
  row.writeUInt16LE(extra.length, 30);
  const record = Buffer.alloc(56);
  record.write("PK\x06\x06");
  record.writeBigUInt64LE(44n, 4);
  record.writeUInt16LE(45, 12);
  record.writeUInt16LE(45, 14);
  record.writeBigUInt64LE(1n, 24);
  record.writeBigUInt64LE(1n, 32);
  record.writeBigUInt64LE(BigInt(row.length + extra.length), 40);
  record.writeBigUInt64LE(BigInt(start), 48);
  const locator = Buffer.alloc(20);
  locator.write("PK\x06\x07");
  locator.writeBigUInt64LE(BigInt(start + row.length + extra.length), 8);
  locator.writeUInt32LE(1, 16);
  end.fill(0xff, 8, 20);
  // The locator must still be found when the comment uses its entire 16-bit length.
  end.writeUInt16LE(0xffff, 20);
  return Buffer.concat([
    zip.subarray(0, start),
    row,
    extra,
    record,
    locator,
    end,
    Buffer.alloc(0xffff),
  ]);
}

/** Overwrites bytes in the middle of what `data` was packed to. */
function damage(archive, data) {
  const start = archive.indexOf(deflateRawSync(data));
  archive.fill(0xff, start + 5000, start + 5200);
  return archive;
}

/** A TAR archive of `{ path: bytes }`. */
function tar(files) {
  const blocks = Object.entries(files).flatMap(([name, data]) => {
    const header = Buffer.alloc(512);
    header.write(name, 0);
    header.write("0000644\0", 100);
    header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124);
    header.write("00000000000\0", 136);
    header.write("        ", 148);
    header.write(name.endsWith("/") ? "5" : "0", 156);
    header.write("ustar\x0000", 257);
    const sum = header.reduce((total, byte) => total + byte, 0);
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
    return [header, data, Buffer.alloc((512 - (data.length % 512)) % 512)];
  });
  return Buffer.concat([...blocks, Buffer.alloc(1024)]);
}
