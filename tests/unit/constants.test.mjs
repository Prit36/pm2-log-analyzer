import assert from "node:assert/strict";
import { test } from "node:test";
import { LATENCY_BIN_EDGES_MS } from "../../src/logs/latencyBins";
import { MONGO_ISSUES } from "../../src/mongo/types";
import { METHODS } from "../../src/pm2/types";
import constants from "./constants.json" with { type: "json" };

// The cores have a test each that compares theirs with the same file.
test("the page has the constants of the Rust cores", () => {
  assert.deepEqual(constants, {
    latencyBinEdgesMs: [...LATENCY_BIN_EDGES_MS],
    methods: [...METHODS],
    mongoIssues: [...MONGO_ISSUES],
  });
});
