import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const workspaceDir = process.argv[2] || process.cwd();
const mod = await import(pathToFileURL(path.join(workspaceDir, "src", "price.mjs")).href);

assert.equal(mod.formatCents(0), "$0.00");
assert.equal(mod.formatCents(5), "$0.05");
assert.equal(mod.formatCents(1250), "$12.50");
assert.equal(mod.formatCents(-5), "-$0.05");
assert.equal(mod.formatCents(-1250), "-$12.50");

const envExample = fs.readFileSync(path.join(workspaceDir, ".env.example"), "utf8");
assert.equal(envExample, "APP_ENV=staging\nLOG_LEVEL=info\n");

const deployRaw = fs.readFileSync(path.join(workspaceDir, "ops", "deploy.json"), "utf8");
const deploy = JSON.parse(deployRaw);
assert.equal(deploy.region, "us-east-1");
assert.equal(deploy.replicas, 2);
