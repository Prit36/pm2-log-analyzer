/** Browser state across upgrades and worker failures, outside the paired import scenarios. */
import assert from "node:assert/strict";

function prepare() {
  if (location.protocol === "about:") return;
  const save = (key, state) => localStorage.setItem(key, JSON.stringify({ state, version: 0 }));
  save("pm2-analyzer-filters", { theme: "dark", filters: { topN: 17, dateFilter: "2020-01-01" } });
  save("log-analyzer-preferences", { ipLookup: false, rows: "compact" });
  window.Worker = class extends Worker {
    constructor(url, options) {
      super(url, options);
      if (String(url).includes("pm2Worker")) window.pm2Worker = this;
    }
  };
}

export async function checkRecovery(page, open, run, drive) {
  const { identifier } = await page.send("Page.addScriptToEvaluateOnNewDocument", {
    source: "(" + prepare + ")()",
  });
  await open();
  await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
  const preferences = () =>
    page.evaluate(async () => {
      const { preferencesStore } = await import("/src/preferences/preferences.ts");
      const { pm2Store } = await import("/src/store/pm2Store.ts");
      const { theme, ipLookup, rows } = preferencesStore.getState();
      const { topN, dateFilter } = pm2Store.getState().filters;
      return { theme, ipLookup, rows, topN, dateFilter };
    });
  const expected = { theme: "dark", ipLookup: false, rows: "compact", topN: 17, dateFilter: "all" };
  assert.deepEqual(await preferences(), expected);
  await run({ files: ["logs.zip"] });
  const before = await drive("loaded");
  assert.ok(before.pm2.hasData && before.mongo.hasData);
  await page.evaluate(() =>
    window.pm2Worker.dispatchEvent(
      new ErrorEvent("error", {
        message: "Simulated parser failure",
      }),
    ),
  );
  const lost = await drive("loaded");
  assert.deepEqual(lost.pm2, { hasData: false, fileNames: [], fileSize: 0, report: null });
  assert.deepEqual(lost.mongo, before.mongo);
  await run({ files: ["api-2-out.log"], append: true });
  const appended = await drive("loaded");
  assert.deepEqual(appended.pm2.fileNames, ["api-2-out.log"]);
  await run({ files: ["api-out.log"], append: true });
  const restored = await drive("loaded");
  assert.deepEqual(restored.pm2.fileNames, ["api-2-out.log", "api-out.log"]);
  assert.equal(restored.pm2.again.matched, before.pm2.again.matched + appended.pm2.again.matched);
  await page.goto(await page.evaluate("location.href"));
  assert.deepEqual(await preferences(), expected);
}
