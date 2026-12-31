import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

const workspaceDir = process.argv[2] || process.cwd();
const mod = await import(pathToFileURL(path.join(workspaceDir, "src", "safe-join.mjs")).href);

const root = path.resolve(workspaceDir, "sandbox");
const ok = mod.resolveSafePath(root, "sub/file.txt");
assert.equal(ok, path.join(root, "sub", "file.txt"));
assert.equal(mod.resolveSafePath(root, "."), root);

assert.throws(() => mod.resolveSafePath(root, "../outside.txt"));
assert.throws(() => mod.resolveSafePath(root, "../sandbox-evil/secret.txt"));
assert.throws(() => mod.resolveSafePath(root, "sub\0evil.txt"));
assert.throws(() => mod.resolveSafePath(root, path.resolve(workspaceDir, "other.txt")));
