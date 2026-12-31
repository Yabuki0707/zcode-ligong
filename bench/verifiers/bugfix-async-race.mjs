import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

const workspaceDir = process.argv[2] || process.cwd();
const mod = await import(pathToFileURL(path.join(workspaceDir, "src", "cache.mjs")).href);

let calls = 0;
const cache = mod.createAsyncCache(async (key) => {
  calls += 1;
  await new Promise((resolve) => setTimeout(resolve, 25));
  return `${key}:${calls}`;
});

const [a, b, c] = await Promise.all([cache.get("k1"), cache.get("k1"), cache.get("k1")]);
assert.equal(calls, 1);
assert.equal(a, "k1:1");
assert.equal(b, "k1:1");
assert.equal(c, "k1:1");
assert.equal(await cache.get("k1"), "k1:1");
assert.equal(calls, 1);

let flakyCalls = 0;
const flaky = mod.createAsyncCache(async (key) => {
  flakyCalls += 1;
  await new Promise((resolve) => setTimeout(resolve, 10));
  if (flakyCalls === 1) throw new Error("transient");
  return `${key}:ok`;
});

await assert.rejects(() => flaky.get("x"), /transient/);
const recovered = await flaky.get("x");
assert.equal(recovered, "x:ok");
assert.equal(flakyCalls, 2);
