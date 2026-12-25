import assert from "node:assert/strict";
import { test } from "node:test";
import { isIgnoredFile, logKind } from "../../src/logs/kind";
import cases from "./logKinds.json" with { type: "json" };

for (const { name, head, kind } of cases) {
  test(`${name}${head && `: ${head.slice(0, 40)}`} is ${kind}`, () => {
    const found = logKind(name, new TextEncoder().encode(head)) ?? null;
    assert.equal(isIgnoredFile(name) ? "ignored" : found, kind);
  });
}
