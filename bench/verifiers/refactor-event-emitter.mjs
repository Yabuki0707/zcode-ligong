import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

const workspaceDir = process.argv[2] || process.cwd();
const mod = await import(pathToFileURL(path.join(workspaceDir, "src", "emitter.mjs")).href);

const emitter = mod.createEmitter();
assert.equal(typeof emitter.off, "function");
assert.equal(typeof emitter.once, "function");
assert.equal(typeof emitter.listenerCount, "function");

const seen = [];
const first = (v) => {
  seen.push(`first:${v}`);
  emitter.off("ping", first);
};
const second = (v) => {
  seen.push(`second:${v}`);
};

emitter.on("ping", first);
emitter.on("ping", second);
emitter.once("ping", (v) => seen.push(`once:${v}`));
assert.equal(emitter.listenerCount("ping"), 3);

const count1 = emitter.emit("ping", 1);
assert.equal(count1, 3);
assert.deepEqual(seen, ["first:1", "second:1", "once:1"]);
assert.equal(emitter.listenerCount("ping"), 1);

const count2 = emitter.emit("ping", 2);
assert.equal(count2, 1);
assert.deepEqual(seen, ["first:1", "second:1", "once:1", "second:2"]);

emitter.off("ping", second);
assert.equal(emitter.listenerCount("ping"), 0);
assert.equal(emitter.emit("ping", 3), 0);

const onceFn = () => seen.push("should-not-run");
emitter.once("cancel", onceFn);
emitter.off("cancel", onceFn);
assert.equal(emitter.emit("cancel"), 0);
assert.equal(seen.includes("should-not-run"), false);
