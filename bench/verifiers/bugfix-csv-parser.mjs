import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

const workspaceDir = process.argv[2] || process.cwd();
const mod = await import(pathToFileURL(path.join(workspaceDir, "src", "csv.mjs")).href);

assert.deepEqual(mod.parseCsvLine("a,b,c"), ["a", "b", "c"]);
assert.deepEqual(mod.parseCsvLine('a,"b,c",d'), ["a", "b,c", "d"]);
assert.deepEqual(mod.parseCsvLine('a,"b""c",d'), ["a", 'b"c', "d"]);
assert.deepEqual(mod.parseCsvLine("a,,c,"), ["a", "", "c", ""]);
assert.deepEqual(mod.parseCsvLine('"",x,""'), ["", "x", ""]);
assert.deepEqual(mod.parseCsvLine(""), [""]);
