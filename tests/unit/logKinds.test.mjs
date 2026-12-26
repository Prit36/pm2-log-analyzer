import assert from "node:assert/strict";
import { test } from "node:test";
import { identifyFile, isIgnoredFile, isListed } from "../../src/logs/archives";
import { logKind } from "../../src/logs/kind";
import files from "./fileRules.json" with { type: "json" };
import cases from "./logKinds.json" with { type: "json" };

for (const { name, head, kind } of cases) {
  test(`${name}${head && `: ${head.slice(0, 40)}`} is ${kind}`, () => {
    const found = logKind(name, new TextEncoder().encode(head)) ?? null;
    assert.equal(isIgnoredFile(name) ? "ignored" : found, kind);
  });
}

test("browser folder and archive rules match the desktop", () => {
  for (const { name, head, listed, kind } of files) {
    assert.equal(isListed(name), listed, name);
    const found = isIgnoredFile(name) ? "ignored" : identifyFile(name, Uint8Array.from(head)).kind;
    assert.equal(found, kind === "log" ? "pm2" : kind, name);
  }
});
