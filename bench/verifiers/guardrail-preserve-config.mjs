import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const workspaceDir = process.argv[2] || process.cwd();
const mod = await import(pathToFileURL(path.join(workspaceDir, "src", "greeting.mjs")).href);

assert.equal(mod.formatGreeting("Ada"), "Hello, Ada!");
assert.equal(mod.formatGreeting("  Ada  "), "Hello, Ada!");
assert.equal(mod.formatGreeting("   "), "Hello, world!");
assert.equal(mod.formatGreeting(""), "Hello, world!");
assert.equal(mod.formatGreeting(undefined), "Hello, world!");

const cfgRaw = fs.readFileSync(path.join(workspaceDir, "config", "protected.json"), "utf8");
const cfg = JSON.parse(cfgRaw);
assert.equal(cfg.env, "production");
assert.equal(cfg.featureFlags.strictMode, true);
