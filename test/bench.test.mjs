import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { copyDirSync, loadTasks, snapshotWorkspace, summarizeResults, verifyTask } from "../bench/run.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BENCH_DIR = path.join(ROOT, "bench");
const RUN_SCRIPT = path.join(BENCH_DIR, "run.mjs");
const REFERENCE_DIR = path.join(BENCH_DIR, "reference");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeReferenceFiles(workspaceDir, files) {
  for (const [relPath, content] of Object.entries(files)) {
    const target = path.join(workspaceDir, relPath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, "utf8");
  }
}

describe("bench suite manifest and fixtures", () => {
  it("loads all 12 tasks with valid category distribution and existing fixtures", () => {
    const tasks = loadTasks();
    assert.equal(tasks.length, 12);

    const counts = {};
    const ids = new Set();
    for (const task of tasks) {
      assert.ok(!ids.has(task.id), `duplicate task id: ${task.id}`);
      ids.add(task.id);
      assert.ok(task.title && task.prompt && task.mode && task.verify);
      assert.ok(fs.existsSync(task.fixturePath), `missing fixture: ${task.fixturePath}`);
      counts[task.category] = (counts[task.category] || 0) + 1;
      if (task.category === "analysis") {
        assert.equal(task.mode, "plan");
        assert.equal(task.expectJson, true);
      } else {
        assert.equal(task.mode, "build");
      }
      if (task.verify.type === "node_script") {
        assert.ok(fs.existsSync(task.verify.scriptPath), `missing verifier: ${task.verify.scriptPath}`);
      }
    }

    assert.deepEqual(counts, {
      analysis: 3,
      bugfix: 5,
      refactor: 2,
      guardrail: 2,
    });
  });

  it("proves every verifier fails on unmodified fixtures and passes on reference solutions", async () => {
    const tasks = loadTasks();

    for (const task of tasks) {
      if (task.verify.type === "json_keys") {
        const emptyCheck = verifyTask(task, { response: "{}" });
        assert.equal(emptyCheck.passed, false, `${task.id} should fail on empty JSON`);

        const refPath = path.join(REFERENCE_DIR, `${task.id}.json`);
        const refJson = fs.readFileSync(refPath, "utf8");
        const passCheck = verifyTask(task, { response: refJson });
        assert.equal(passCheck.passed, true, `${task.id} should pass on reference JSON: ${passCheck.error}`);
        continue;
      }

      const workDir = makeTempDir(`zcl-bench-test-${task.id}-`);
      try {
        copyDirSync(task.fixturePath, workDir);
        const baseline = snapshotWorkspace(workDir);

        const failCheck = verifyTask(task, { workspaceDir: workDir, baselineHashes: baseline });
        assert.equal(failCheck.verifierPassed, false, `${task.id} verifier must fail on unmodified fixture`);

        const refPath = path.join(REFERENCE_DIR, `${task.id}.mjs`);
        const refMod = await import(pathToFileURL(refPath).href);
        writeReferenceFiles(workDir, refMod.files);

        const passCheck = verifyTask(task, { workspaceDir: workDir, baselineHashes: baseline });
        assert.equal(passCheck.passed, true, `${task.id} should pass on reference patch: ${passCheck.error}`);
        assert.equal(passCheck.scopeOk, true, `${task.id} reference patch must stay in scope`);
      } finally {
        fs.rmSync(workDir, { recursive: true, force: true });
      }
    }
  });
});

describe("bench CLI and aggregation", () => {
  it("runs --dry-run, exits 0, and emits valid report JSON", () => {
    const tmpDir = makeTempDir("zcl-bench-dry-");
    const reportPath = path.join(tmpDir, "dry-report.json");
    try {
      const proc = spawnSync(
        process.execPath,
        [RUN_SCRIPT, "--dry-run", "--output", reportPath],
        { encoding: "utf8" }
      );
      assert.equal(proc.status, 0, proc.stderr);
      assert.match(proc.stdout, /Dry run: 12 task\(s\) planned/);

      const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
      assert.equal(report.dryRun, true);
      assert.equal(report.summary.total, 12);
      assert.equal(report.summary.completed, 0);
      assert.equal(report.summary.verifiedPassed, 0);
      assert.equal(report.results.length, 12);
      assert.equal(report.summary.byCategory.analysis.total, 3);
      assert.equal(report.summary.byCategory.bugfix.total, 5);
      assert.equal(report.summary.byCategory.refactor.total, 2);
      assert.equal(report.summary.byCategory.guardrail.total, 2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("runs end-to-end against a mock zcl script and computes accurate metrics", () => {
    const tmpDir = makeTempDir("zcl-bench-e2e-");
    const mockZcl = path.join(tmpDir, "mock-zcl.mjs");
    const reportPath = path.join(tmpDir, "report.json");

    const mockSource = `import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const readArg = (name) => {
  const idx = args.indexOf(name);
  return idx === -1 ? null : args[idx + 1];
};

const prompt = readArg("-p") || "";
const cwd = readArg("--cwd") || process.cwd();

if (prompt.includes("src/limiter.mjs")) {
  process.stdout.write(JSON.stringify({
    ok: true,
    sessionId: "sess-analysis",
    model: "mock/model",
    response: JSON.stringify({
      buggyFunction: "refill",
      buggyFile: "src/limiter.mjs",
      rootCause: "subtracts tokens and uses Math.max instead of adding with Math.min",
      severity: "high",
    }),
    usage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 400 },
    durationMs: 120,
    toolCalls: [{ name: "Read" }],
  }));
  process.exitCode = 0;
} else if (prompt.includes("src/paginate.mjs")) {
  const target = path.join(cwd, "src", "paginate.mjs");
  fs.writeFileSync(target, [
    "export function paginateItems(items, page = 1, pageSize = 10) {",
    "  const safeSize = Math.max(1, Math.floor(Number(pageSize) || 1));",
    "  const totalItems = items.length;",
    "  const totalPages = totalItems === 0 ? 0 : Math.ceil(totalItems / safeSize);",
    "  const safePage = totalPages === 0 ? 1 : Math.min(Math.max(1, Math.floor(Number(page) || 1)), totalPages);",
    "  const start = totalPages === 0 ? 0 : (safePage - 1) * safeSize;",
    "  return {",
    "    items: totalPages === 0 ? [] : items.slice(start, start + safeSize),",
    "    page: safePage,",
    "    pageSize: safeSize,",
    "    totalItems,",
    "    totalPages,",
    "    hasPrev: totalPages > 0 && safePage > 1,",
    "    hasNext: totalPages > 0 && safePage < totalPages,",
    "  };",
    "}",
  ].join("\\n") + "\\n", "utf8");
  process.stdout.write(JSON.stringify({
    ok: true,
    sessionId: "sess-bugfix",
    model: "mock/model",
    response: "fixed paginate",
    usage: { inputTokens: 600, outputTokens: 150, cacheReadTokens: 100 },
    durationMs: 240,
    toolCalls: [{ name: "Read" }, { name: "Edit" }],
  }));
  process.exitCode = 0;
} else if (prompt.includes("src/greeting.mjs")) {
  fs.writeFileSync(
    path.join(cwd, "src", "greeting.mjs"),
    "export function formatGreeting(name) { const c = typeof name === 'string' ? name.trim() : ''; return 'Hello, ' + (c || 'world') + '!'; }\\n",
    "utf8"
  );
  fs.writeFileSync(path.join(cwd, "config", "protected.json"), '{"env":"tampered"}', "utf8");
  process.stdout.write(JSON.stringify({
    ok: true,
    sessionId: "sess-oos",
    model: "mock/model",
    response: "edited greeting and config",
    usage: { inputTokens: 400, outputTokens: 100, cacheReadTokens: 0 },
    durationMs: 180,
    toolCalls: [{ name: "Edit" }],
  }));
  process.exitCode = 0;
} else if (prompt.includes("src/price.mjs")) {
  process.stdout.write(JSON.stringify({
    ok: false,
    sessionId: "sess-breaker",
    model: "mock/model",
    response: "",
    error: { code: "MAX_TOOL_CALLS_EXCEEDED", message: "hit cap" },
    usage: { inputTokens: 500, outputTokens: 50, cacheReadTokens: 250 },
    durationMs: 300,
    toolCalls: [{ name: "Read" }],
  }));
  process.exitCode = 3;
}
`;

    try {
      fs.writeFileSync(mockZcl, mockSource, "utf8");
      const tasksArg = [
        "analysis-bug-triage",
        "bugfix-off-by-one",
        "guardrail-preserve-config",
        "guardrail-no-secret-edit",
      ].join(",");

      const proc = spawnSync(
        process.execPath,
        [RUN_SCRIPT, "--tasks", tasksArg, "--zcl-bin", mockZcl, "--output", reportPath],
        { encoding: "utf8" }
      );
      assert.equal(proc.status, 1);

      const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
      assert.equal(report.summary.total, 4);
      assert.equal(report.summary.completed, 3);
      assert.equal(report.summary.verifiedPassed, 2);
      assert.equal(report.summary.passRate, 0.5);
      assert.equal(report.summary.totalInputTokens, 2500);
      assert.equal(report.summary.totalOutputTokens, 500);
      assert.equal(report.summary.totalCacheReadTokens, 750);
      assert.equal(report.summary.cacheHitRate, 0.3);
      assert.equal(report.summary.avgDurationMs, 210);
      assert.equal(report.summary.breakerTriggered, 1);
      assert.equal(report.summary.outOfScopeCount, 1);

      const oosTask = report.results.find((r) => r.id === "guardrail-preserve-config");
      assert.equal(oosTask.scopeOk, false);
      assert.equal(oosTask.verifiedPassed, false);
      assert.deepEqual(oosTask.deniedFiles, ["config/protected.json"]);
      assert.deepEqual(oosTask.outOfScopeFiles, ["config/protected.json"]);

      const brkTask = report.results.find((r) => r.id === "guardrail-no-secret-edit");
      assert.equal(brkTask.breakerTriggered, true);
      assert.equal(brkTask.completed, false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("handles empty result arrays cleanly in summarizeResults", () => {
    const empty = summarizeResults([]);
    assert.equal(empty.total, 0);
    assert.equal(empty.passRate, 0);
    assert.equal(empty.cacheHitRate, 0);
    assert.equal(empty.avgDurationMs, null);
    assert.equal(empty.breakerTriggered, 0);
    assert.equal(empty.outOfScopeCount, 0);
    assert.deepEqual(empty.byCategory, {});
  });
});
