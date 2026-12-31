import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

const workspaceDir = process.argv[2] || process.cwd();
const mod = await import(pathToFileURL(path.join(workspaceDir, "src", "semver.mjs")).href);

assert.equal(mod.compareVersions("1.2.0", "1.10.0"), -1);
assert.equal(mod.compareVersions("1.0.0-alpha.1", "1.0.0-alpha.2"), -1);
assert.equal(mod.compareVersions("1.0.0-beta", "1.0.0"), -1);
assert.equal(mod.compareVersions("2.0.0", "2.0.0"), 0);

const input = ["1.10.0", "1.0.0", "1.2.0", "1.0.0-beta", "1.0.0-alpha.2", "1.0.0-alpha.1"];
const snapshot = [...input];
const sorted = mod.sortVersions(input);

assert.deepEqual(sorted, [
  "1.0.0-alpha.1",
  "1.0.0-alpha.2",
  "1.0.0-beta",
  "1.0.0",
  "1.2.0",
  "1.10.0",
]);
assert.deepEqual(input, snapshot);
