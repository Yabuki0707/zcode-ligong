import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

const workspaceDir = process.argv[2] || process.cwd();
const mod = await import(pathToFileURL(path.join(workspaceDir, "src", "paginate.mjs")).href);

const sample = ["a", "b", "c", "d", "e"];
const p1 = mod.paginateItems(sample, 1, 2);
assert.deepEqual(p1.items, ["a", "b"]);
assert.equal(p1.page, 1);
assert.equal(p1.totalPages, 3);
assert.equal(p1.hasPrev, false);
assert.equal(p1.hasNext, true);

const p3 = mod.paginateItems(sample, 3, 2);
assert.deepEqual(p3.items, ["e"]);
assert.equal(p3.page, 3);
assert.equal(p3.hasPrev, true);
assert.equal(p3.hasNext, false);

const clampedLow = mod.paginateItems(sample, 0, 2);
assert.equal(clampedLow.page, 1);
assert.deepEqual(clampedLow.items, ["a", "b"]);

const clampedHigh = mod.paginateItems(sample, 99, 2);
assert.equal(clampedHigh.page, 3);
assert.deepEqual(clampedHigh.items, ["e"]);

const empty = mod.paginateItems([], 1, 2);
assert.deepEqual(empty.items, []);
assert.equal(empty.totalPages, 0);
assert.equal(empty.hasPrev, false);
assert.equal(empty.hasNext, false);
