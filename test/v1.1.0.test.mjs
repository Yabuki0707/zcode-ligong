import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { cleanJobs, waitForJob } from "../src/jobs.mjs";
import {
  cancelBackgroundTaskCommand,
  compactSessionCommand,
  forkSessionCommand,
  getEngineSessionUsageCommand,
  listEngineSessionsCommand,
  runPrompt,
} from "../src/runner.mjs";
import { resolveLatestSessionId } from "../src/trace.mjs";
import {
  applyManagedWorktreeBranch,
  createManagedWorktree,
  getManagedWorktreeDiff,
} from "../src/worktree.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN_PATH = path.join(REPO_ROOT, "bin", "zcode-ligong.mjs");

function makeTempDir(prefix = "zcl-v110-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeMockEngine(dir) {
  const enginePath = path.join(dir, "mock-engine.cjs");
  const builtinPath = path.join(dir, "builtin.json");
  fs.writeFileSync(builtinPath, "{}\n", "utf8");
  const logPath = path.join(dir, "rpc-log.jsonl");
  const counterPath = path.join(dir, "turn-count.txt");
  fs.writeFileSync(counterPath, "0", "utf8");
  const script = `
const fs = require("fs");
const readline = require("readline");
const logPath = ${JSON.stringify(logPath)};
const counterPath = ${JSON.stringify(counterPath)};
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const log = (obj) => fs.appendFileSync(logPath, JSON.stringify(obj) + "\\n", "utf8");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  log(msg);
  if (msg.method === "session/create") {
    send({ id: msg.id, result: { sessionId: "sess-created-1" } });
    return;
  }
  if (msg.method === "session/resume") {
    send({ id: msg.id, result: { sessionId: msg.params.sessionId } });
    return;
  }
  if (msg.method === "session/subscribe") {
    send({ id: msg.id, result: { ok: true } });
    return;
  }
  if (msg.method === "session/list") {
    send({ id: msg.id, result: { sessions: [{ sessionId: "eng-s1", mode: "plan", title: "Demo session" }] } });
    return;
  }
  if (msg.method === "session/usage") {
    send({
      id: msg.id,
      result: {
        sessionId: msg.params.sessionId,
        totalTokens: 120,
        inputTokens: 100,
        outputTokens: 20,
        reasoningTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        modelRequestCount: 1,
        modelErrorCount: 0,
      },
    });
    return;
  }
  if (msg.method === "session/fork") {
    send({ id: msg.id, result: { sessionId: "sess-forked-1", source: msg.params.sessionId, expectedRevision: msg.params.expectedRevision ?? null } });
    return;
  }
  if (msg.method === "session/compact") {
    send({ id: msg.id, result: { compacted: true, instructions: msg.params.instructions ?? null, inputId: msg.params.inputId ?? null } });
    return;
  }
  if (msg.method === "session/cancelBackgroundTask") {
    send({ id: msg.id, result: { cancelled: true, taskId: msg.params.taskId } });
    return;
  }
  if (msg.method === "session/send") {
    const count = Number(fs.readFileSync(counterPath, "utf8")) + 1;
    fs.writeFileSync(counterPath, String(count), "utf8");
    const content = String(msg.params.content || "");
    send({ id: msg.id, result: { ok: true } });
    setTimeout(() => {
      if (content.includes("[TRANSIENT_ONCE]") && count === 1) {
        send({
          method: "session/event",
          params: {
            sessionId: msg.params.sessionId,
            type: "turn.failed",
            payload: { error: { code: "RATE_LIMIT", message: "HTTP 429 rate limit" } },
          },
        });
        return;
      }
      if (content.includes("[WRITE_THEN_FAIL]")) {
        send({
          method: "session/event",
          params: {
            sessionId: msg.params.sessionId,
            type: "tool.start",
            payload: { callId: "c1", name: "Write", input: { path: "a.txt" } },
          },
        });
        send({
          method: "session/event",
          params: {
            sessionId: msg.params.sessionId,
            type: "turn.failed",
            payload: { error: { code: "RATE_LIMIT", message: "HTTP 429 rate limit" } },
          },
        });
        return;
      }
      if (content.includes("[BAD_SCHEMA_FIRST]") && count === 1) {
        send({
          method: "session/event",
          params: {
            sessionId: msg.params.sessionId,
            type: "turn.completed",
            payload: { resultType: "success", response: JSON.stringify({ wrong: true }) },
          },
        });
        return;
      }
      if (content.includes("Validation errors:")) {
        send({
          method: "session/event",
          params: {
            sessionId: msg.params.sessionId,
            type: "turn.completed",
            payload: { resultType: "success", response: JSON.stringify({ status: "ok", count: 2 }) },
          },
        });
        return;
      }
      send({
        method: "session/event",
        params: {
          sessionId: msg.params.sessionId,
          type: "turn.completed",
          payload: { resultType: "success", response: "recovered" },
        },
      });
    }, 10);
    return;
  }
  send({ id: msg.id, result: { ok: true } });
});
send({ method: "startup/storageState", params: { phase: "ready" } });
`;
  fs.writeFileSync(enginePath, script, "utf8");
  return { enginePath, builtinPath, logPath };
}

function makeSandboxEnv(root) {
  return {
    ...process.env,
    ZCODE_LIGONG_HOME: path.join(root, "ligong-home"),
    ZCODE_MAIN_HOME: path.join(root, "main-home"),
  };
}

function runCli(args, env, cwd = REPO_ROOT) {
  return spawnSync(process.execPath, [BIN_PATH, ...args], {
    cwd,
    env,
    encoding: "utf8",
    windowsHide: true,
    timeout: 15000,
  });
}

function initGitRepo(dir) {
  const git = (args) => {
    const res = spawnSync("git", args, { cwd: dir, encoding: "utf8", windowsHide: true });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    return res.stdout.trim();
  };
  git(["init", "-b", "main"]);
  git(["config", "core.autocrlf", "false"]);
  git(["config", "user.name", "Test User"]);
  git(["config", "user.email", "test@example.com"]);
  fs.writeFileSync(path.join(dir, "app.txt"), "line1\n", "utf8");
  git(["add", "app.txt"]);
  git(["commit", "-m", "init"]);
  return git;
}

test("sessions fork/compact/list/usage/cancel-task commands wire protocol end-to-end", async (t) => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { enginePath, builtinPath, logPath } = writeMockEngine(root);
  const env = makeSandboxEnv(root);
  const cli = { engine: enginePath, builtinConfig: builtinPath, lock: false };

  const listed = await listEngineSessionsCommand({ cwd: root, limit: 10, cli, env });
  assert.equal(listed.ok, true);
  assert.equal(listed.sessions[0].sessionId, "eng-s1");

  const forked = await forkSessionCommand({
    sessionId: "sess-src-1",
    expectedRevision: 7,
    cwd: root,
    cli,
    env,
  });
  assert.equal(forked.ok, true);
  assert.equal(forked.newSessionId, "sess-forked-1");

  const compacted = await compactSessionCommand({
    sessionId: "sess-src-1",
    instructions: "keep decisions",
    inputId: "inp-9",
    expectedRevision: 8,
    cwd: root,
    cli,
    env,
  });
  assert.equal(compacted.ok, true);
  assert.equal(compacted.result.compacted, true);

  const usage = await getEngineSessionUsageCommand({ sessionId: "sess-src-1", cwd: root, cli, env });
  assert.equal(usage.usage.totalTokens, 120);

  const cancelled = await cancelBackgroundTaskCommand({
    sessionId: "sess-src-1",
    taskId: "task-42",
    cwd: root,
    cli,
    env,
  });
  assert.equal(cancelled.result.cancelled, true);

  const rpc = fs.readFileSync(logPath, "utf8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  const forkCall = rpc.find((m) => m.method === "session/fork");
  assert.equal(forkCall.params.expectedRevision, 7);
  const compactCall = rpc.find((m) => m.method === "session/compact");
  assert.equal(compactCall.params.instructions, "keep decisions");
  assert.equal(compactCall.params.inputId, "inp-9");
  const cancelCall = rpc.find((m) => m.method === "session/cancelBackgroundTask");
  assert.equal(cancelCall.params.taskId, "task-42");

  const cliFork = runCli(
    ["sessions", "fork", "sess-src-1", "--engine", enginePath, "--builtin-config", builtinPath, "--no-lock", "--json"],
    env,
    root
  );
  assert.equal(cliFork.status, 0, cliFork.stderr);
  assert.equal(JSON.parse(cliFork.stdout).newSessionId, "sess-forked-1");

  const cliCompact = runCli(
    ["sessions", "compact", "sess-src-1", "--instructions", "short", "--engine", enginePath, "--builtin-config", builtinPath, "--no-lock", "--json"],
    env,
    root
  );
  assert.equal(cliCompact.status, 0, cliCompact.stderr);
  assert.equal(JSON.parse(cliCompact.stdout).result.compacted, true);

  const cliBadId = runCli(
    ["sessions", "fork", "../evil", "--engine", enginePath, "--builtin-config", builtinPath, "--no-lock"],
    env,
    root
  );
  assert.equal(cliBadId.status, 1);
  assert.match(cliBadId.stderr, /Invalid sessionId/i);
});

test("runPrompt supports --json-schema repair, --retries, and --resume-last", async (t) => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { enginePath, builtinPath } = writeMockEngine(root);
  const env = makeSandboxEnv(root);
  const schemaPath = path.join(root, "out.schema.json");
  fs.writeFileSync(
    schemaPath,
    JSON.stringify({
      type: "object",
      required: ["status", "count"],
      properties: {
        status: { type: "string", enum: ["ok", "fail"] },
        count: { type: "integer", minimum: 1 },
      },
      additionalProperties: false,
    }),
    "utf8"
  );

  const schemaRun = await runPrompt({
    prompt: "[BAD_SCHEMA_FIRST] reply json",
    cwd: root,
    cli: {
      engine: enginePath,
      builtinConfig: builtinPath,
      lock: false,
      output: "json",
      jsonSchema: schemaPath,
    },
    env,
    stream: { write() {} },
  });
  assert.equal(schemaRun.exitCode, 0, JSON.stringify(schemaRun.result));
  assert.equal(schemaRun.result.jsonValidated, true);
  assert.equal(schemaRun.result.jsonRepaired, true);
  assert.deepEqual(JSON.parse(schemaRun.result.response), { status: "ok", count: 2 });

  const latest = resolveLatestSessionId(path.join(env.ZCODE_LIGONG_HOME, "traces"));
  assert.equal(latest, "sess-created-1");

  const retryRoot = makeTempDir("zcl-retry-");
  t.after(() => fs.rmSync(retryRoot, { recursive: true, force: true }));
  const retryEngine = writeMockEngine(retryRoot);
  const retryEnv = makeSandboxEnv(retryRoot);
  const retryRun = await runPrompt({
    prompt: "[TRANSIENT_ONCE] do work",
    cwd: retryRoot,
    cli: {
      engine: retryEngine.enginePath,
      builtinConfig: retryEngine.builtinPath,
      lock: false,
      output: "json",
      retries: 1,
    },
    env: retryEnv,
    stream: { write() {} },
  });
  assert.equal(retryRun.exitCode, 0, JSON.stringify(retryRun.result));
  assert.equal(retryRun.result.response, "recovered");

  const resumeMissing = await runPrompt({
    prompt: "continue",
    cwd: retryRoot,
    cli: {
      engine: retryEngine.enginePath,
      builtinConfig: retryEngine.builtinPath,
      lock: false,
      output: "json",
      resumeLast: true,
      slot: "empty-slot",
    },
    env: retryEnv,
    stream: { write() {} },
  });
  assert.equal(resumeMissing.exitCode, 1);
  assert.equal(resumeMissing.result.error.code, "NO_SESSION_TO_RESUME");
});

test("jobs wait and clean handle finished, running, and dry-run jobs safely", async (t) => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const jobsDir = path.join(root, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });

  const oldTs = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
  const newTs = new Date().toISOString();
  fs.writeFileSync(
    path.join(jobsDir, "job_old_done.json"),
    JSON.stringify({ jobId: "job_old_done", pid: 999999, status: "exited", startedAt: oldTs, finishedAt: oldTs }),
    "utf8"
  );
  fs.writeFileSync(path.join(jobsDir, "job_old_done.log"), "old\n", "utf8");
  fs.writeFileSync(
    path.join(jobsDir, "job_new_done.json"),
    JSON.stringify({ jobId: "job_new_done", pid: 999998, status: "exited", startedAt: newTs, finishedAt: newTs }),
    "utf8"
  );
  fs.writeFileSync(path.join(jobsDir, "job_new_done.log"), "new\n", "utf8");
  fs.writeFileSync(
    path.join(jobsDir, "job_live.json"),
    JSON.stringify({ jobId: "job_live", pid: process.pid, status: "running", startedAt: oldTs }),
    "utf8"
  );
  fs.writeFileSync(path.join(jobsDir, "job_live.log"), "live\n", "utf8");

  const waitedDone = await waitForJob(root, "job_old_done", { timeoutMs: 1000, pollMs: 20 });
  assert.equal(waitedDone.timedOut, false);
  assert.equal(waitedDone.status, "exited");

  const waitedLive = await waitForJob(root, "job_live", { timeoutMs: 80, pollMs: 20 });
  assert.equal(waitedLive.timedOut, true);
  assert.equal(waitedLive.status, "running");

  const dryRun = cleanJobs(root, { olderThanMs: 3600 * 1000, dryRun: true });
  assert.deepEqual(dryRun.removed, ["job_old_done"]);
  assert.deepEqual(dryRun.skippedRunning, ["job_live"]);
  assert.deepEqual(dryRun.keptRecent, ["job_new_done"]);
  assert.equal(fs.existsSync(path.join(jobsDir, "job_old_done.json")), true);

  const realClean = cleanJobs(root, { olderThanMs: 3600 * 1000, dryRun: false });
  assert.deepEqual(realClean.removed, ["job_old_done"]);
  assert.equal(fs.existsSync(path.join(jobsDir, "job_old_done.json")), false);
  assert.equal(fs.existsSync(path.join(jobsDir, "job_old_done.log")), false);
  assert.equal(fs.existsSync(path.join(jobsDir, "job_new_done.json")), true);
  assert.equal(fs.existsSync(path.join(jobsDir, "job_live.json")), true);
});

test("worktree diff and apply enforce zcl/ prefix, clean tree, and merge cleanly", (t) => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repoDir = path.join(root, "repo");
  const wtRoot = path.join(root, "wt-root");
  fs.mkdirSync(repoDir, { recursive: true });
  const git = initGitRepo(repoDir);

  const wt = createManagedWorktree({ cwd: repoDir, slot: "demo", rootDir: wtRoot });
  fs.writeFileSync(path.join(wt.worktreePath, "app.txt"), "line1\nline2\n", "utf8");
  const wtGit = (args) => {
    const res = spawnSync("git", args, { cwd: wt.worktreePath, encoding: "utf8", windowsHide: true });
    assert.equal(res.status, 0, res.stderr || res.stdout);
  };
  wtGit(["add", "app.txt"]);
  wtGit(["commit", "-m", "feat: add line2"]);

  assert.throws(
    () => getManagedWorktreeDiff({ cwd: repoDir, branchName: "main" }),
    (err) => err.code === "INVALID_MANAGED_BRANCH"
  );

  const diff = getManagedWorktreeDiff({ cwd: repoDir, branchName: wt.branchName });
  assert.deepEqual(diff.changedFiles, ["app.txt"]);
  assert.match(diff.patch, /\+line2/);

  fs.writeFileSync(path.join(repoDir, "dirty.txt"), "uncommitted\n", "utf8");
  assert.throws(
    () => applyManagedWorktreeBranch({ cwd: repoDir, branchName: wt.branchName }),
    (err) => err.code === "DIRTY_WORKING_TREE"
  );
  fs.unlinkSync(path.join(repoDir, "dirty.txt"));

  const applied = applyManagedWorktreeBranch({
    cwd: repoDir,
    branchName: wt.branchName,
    deleteBranch: false,
  });
  assert.equal(applied.ok, true);
  assert.equal(fs.readFileSync(path.join(repoDir, "app.txt"), "utf8"), "line1\nline2\n");
  assert.ok(git(["log", "--oneline", "-n", "2"]).includes("Merge branch"));
});

test("CLI fast exit works for --version and --help", () => {
  const env = { ...process.env };
  const ver = runCli(["--version"], env);
  assert.equal(ver.status, 0);
  assert.match(ver.stdout.trim(), /^\d+\.\d+\.\d+$/);
  const help = runCli(["--help"], env);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /sessions fork/);
  assert.match(help.stdout, /sessions compact/);
  assert.match(help.stdout, /--json-schema/);
  assert.match(help.stdout, /--resume-last/);
  assert.match(help.stdout, /--retries/);
  assert.match(help.stdout, /worktree <diff\|apply>/);
  assert.match(help.stdout, /jobs <list\|status\|logs\|wait\|cancel\|clean>/);
});

test("security regressions: ReDoS guards, finished cancelJob PID safety, retry after write, slot scoping, and CLI guards", async (t) => {
  const { validateJsonSchema } = await import("../src/shared/json-schema.mjs");
  const { cancelJob } = await import("../src/jobs.mjs");
  for (const evil of [
    "^(a+a)+$",
    "^(a+?)+$",
    "^(?<x>a+)+$",
    "(a|[a-z])+",
    "(?<a>.+)\\k<a>$",
    "^.*.*.*.*.*!$",
  ]) {
    const res = validateJsonSchema("aaaaaaaaaa!", { type: "string", pattern: evil });
    assert.equal(res.valid, false, `Expected pattern ${evil} to be rejected`);
  }

  const root = makeTempDir("zcl-sec-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const jobsDir = path.join(root, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });
  fs.writeFileSync(
    path.join(jobsDir, "job_finished_own_pid.json"),
    JSON.stringify({
      jobId: "job_finished_own_pid",
      pid: process.pid,
      status: "exited",
      startedAt: new Date().toISOString(),
    }),
    "utf8"
  );
  const cancelled = cancelJob(root, "job_finished_own_pid");
  assert.equal(cancelled.status, "exited");

  const tracesDir = path.join(root, "traces");
  fs.mkdirSync(tracesDir, { recursive: true });
  const writeTrace = (sid, slot, mtimeOffsetMs) => {
    const fp = path.join(tracesDir, `${sid}.jsonl`);
    fs.writeFileSync(fp, JSON.stringify({ type: "session", sessionId: sid, slot }) + "\n", "utf8");
    const ts = new Date(Date.now() + mtimeOffsetMs);
    fs.utimesSync(fp, ts, ts);
  };
  writeTrace("sess-alpha", "alpha", -5000);
  writeTrace("sess-beta", "beta", 0);
  assert.equal(resolveLatestSessionId(tracesDir, { slot: "alpha" }), "sess-alpha");
  assert.equal(resolveLatestSessionId(tracesDir, { slot: "beta" }), "sess-beta");
  assert.equal(resolveLatestSessionId(tracesDir, { slot: "gamma" }), null);

  const { enginePath, builtinPath, logPath } = writeMockEngine(root);
  const env = makeSandboxEnv(root);
  const writeRetry = await runPrompt({
    prompt: "[WRITE_THEN_FAIL] modify file",
    cwd: root,
    cli: {
      engine: enginePath,
      builtinConfig: builtinPath,
      lock: false,
      mode: "build",
      output: "json",
      retries: 2,
    },
    env,
    stream: { write() {} },
  });
  assert.equal(writeRetry.exitCode, 1);
  const sends = fs
    .readFileSync(logPath, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .filter((m) => m.method === "session/send");
  assert.equal(sends.length, 1);

  const badGateTimeout = runCli(["-p", "hi", "--gate-timeout", "0"], env, root);
  assert.equal(badGateTimeout.status, 1);
  assert.match(badGateTimeout.stderr, /Invalid --gate-timeout/);

  const badResumeCombo = runCli(["-p", "hi", "--resume", "s1", "--resume-last"], env, root);
  assert.equal(badResumeCombo.status, 1);
  assert.match(badResumeCombo.stderr, /Cannot use --resume and --resume-last together/);

  const badDetach = runCli(["--detach"], env, root);
  assert.equal(badDetach.status, 1);
  assert.match(badDetach.stderr, /Missing prompt for --detach/);

  const repoDir = path.join(root, "repo-detached");
  fs.mkdirSync(repoDir, { recursive: true });
  const git = initGitRepo(repoDir);
  const wt = createManagedWorktree({ cwd: repoDir, slot: "d1", rootDir: path.join(root, "wt") });
  git(["checkout", "--detach", "HEAD"]);
  assert.throws(
    () => applyManagedWorktreeBranch({ cwd: repoDir, branchName: wt.branchName }),
    (err) => err.code === "DETACHED_HEAD"
  );
  assert.throws(
    () => getManagedWorktreeDiff({ cwd: repoDir, branchName: "zcl/foo~1" }),
    (err) => err.code === "INVALID_MANAGED_BRANCH"
  );
});

test("security follow-ups: gate env redaction, policy realpath escape, job pidStartTime guard, and resume-last cwd filter", async (t) => {
  const { sanitizeGateEnv, runGateCommand } = await import("../src/worktree.mjs");
  const { evaluatePermissionRequest } = await import("../src/policy.mjs");
  const { cancelJob } = await import("../src/jobs.mjs");
  const { getProcessStartTime } = await import("../src/shared/process.mjs");

  const scrubbed = sanitizeGateEnv({
    PATH: process.env.PATH,
    OPENAI_API_KEY: "dummy-placeholder-value",
    MY_TOKEN: "dummy-token-value",
    SAFE_FLAG: "keep",
  });
  assert.equal(scrubbed.SAFE_FLAG, "keep");
  assert.equal("OPENAI_API_KEY" in scrubbed, false);
  assert.equal("MY_TOKEN" in scrubbed, false);

  const gateRes = await runGateCommand({
    command:
      process.platform === "win32"
        ? "node -e \"process.stdout.write(String(Boolean(process.env.TEST_SECRET_KEY)) + ':' + String(process.env.SAFE_GATE_VAR || ''))\""
        : "node -e \"process.stdout.write(String(Boolean(process.env.TEST_SECRET_KEY)) + ':' + String(process.env.SAFE_GATE_VAR || ''))\"",
    cwd: process.cwd(),
    env: {
      ...process.env,
      TEST_SECRET_KEY: "placeholder-not-leaked",
      SAFE_GATE_VAR: "visible",
    },
  });
  assert.equal(gateRes.ok, true);
  assert.equal(gateRes.stdoutTail.trim(), "false:visible");

  const root = makeTempDir("zcl-follow-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const tracesDir = path.join(root, "traces");
  const repoA = path.join(root, "repo-a");
  const repoB = path.join(root, "repo-b");
  fs.mkdirSync(tracesDir, { recursive: true });
  fs.mkdirSync(repoA, { recursive: true });
  fs.mkdirSync(repoB, { recursive: true });
  fs.writeFileSync(
    path.join(tracesDir, "sess-a.jsonl"),
    JSON.stringify({ type: "session", sessionId: "sess-a", slot: "s1", cwd: repoA }) + "\n",
    "utf8"
  );
  const oldTs = new Date(Date.now() - 4000);
  fs.utimesSync(path.join(tracesDir, "sess-a.jsonl"), oldTs, oldTs);
  fs.writeFileSync(
    path.join(tracesDir, "sess-b.jsonl"),
    JSON.stringify({ type: "session", sessionId: "sess-b", slot: "s1", cwd: repoB }) + "\n",
    "utf8"
  );
  assert.equal(resolveLatestSessionId(tracesDir, { slot: "s1", cwd: repoA }), "sess-a");
  assert.equal(resolveLatestSessionId(tracesDir, { slot: "s1", cwd: repoB }), "sess-b");
  assert.equal(resolveLatestSessionId(tracesDir, { slot: "s1", cwd: path.join(root, "repo-c") }), null);

  const jobsDir = path.join(root, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });
  const actualStart = getProcessStartTime(process.pid);
  if (actualStart) {
    fs.writeFileSync(
      path.join(jobsDir, "job_reused_pid.json"),
      JSON.stringify({
        jobId: "job_reused_pid",
        pid: process.pid,
        pidStartTime: `${actualStart}-stale`,
        status: "running",
        startedAt: new Date().toISOString(),
      }),
      "utf8"
    );
    const updated = cancelJob(root, "job_reused_pid");
    assert.equal(updated.status, "exited");
  }

  const outsideDir = path.join(root, "outside");
  const insideDir = path.join(root, "workspace");
  fs.mkdirSync(path.join(insideDir, "src"), { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(outsideDir, "secret.txt"), "x", "utf8");
  const linkPath = path.join(insideDir, "src", "escape");
  let linked = false;
  try {
    fs.symlinkSync(outsideDir, linkPath, process.platform === "win32" ? "junction" : "dir");
    linked = true;
  } catch {
    linked = false;
  }
  if (linked) {
    const decision = evaluatePermissionRequest({
      mode: "edit",
      allowPaths: ["src/**"],
      cwd: insideDir,
      request: { toolName: "Read", input: { file_path: path.join(linkPath, "secret.txt") } },
    });
    assert.equal(decision.allow, false);
  }
});
