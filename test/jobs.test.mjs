import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  SessionQueue,
  assertSafeJobId,
  cancelJob,
  getJobStatus,
  getJobsDir,
  isPidAlive,
  listJobs,
  readJobLogs,
  startDetachedJob,
} from "../src/jobs.mjs";

function makeTempDir(prefix = "zcl-jobs-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, { timeoutMs = 5000, intervalMs = 50 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(intervalMs);
  }
  return predicate();
}

test("assertSafeJobId accepts valid IDs and rejects traversal or malformed IDs", () => {
  assert.equal(assertSafeJobId("job_123_abcd"), "job_123_abcd");
  assert.equal(assertSafeJobId("A.b-c_1"), "A.b-c_1");
  assert.equal(assertSafeJobId("a".repeat(64)), "a".repeat(64));

  const badIds = [
    "",
    ".",
    "..",
    "../secret",
    "..\\secret",
    "job..1",
    "job/1",
    "job\\1",
    "-leading-dash",
    ".leading-dot",
    "_leading-underscore",
    "job with spaces",
    "a".repeat(65),
    null,
    undefined,
    123,
  ];
  for (const bad of badIds) {
    assert.throws(
      () => assertSafeJobId(bad),
      (err) => err?.code === "INVALID_JOB_ID"
    );
  }
});

test("startDetachedJob runs a short script, persists metadata without env secrets, lists newest-first, and reads logs", async () => {
  const rootDir = makeTempDir();
  const scriptDir = makeTempDir("zcl-job-script-");
  try {
    const scriptPath = path.join(scriptDir, "short.mjs");
    fs.writeFileSync(
      scriptPath,
      [
        "process.stdout.write('hello-out:' + (process.argv[2] || '') + '\\n');",
        "process.stderr.write('hello-err\\n');",
        "process.exit(0);",
      ].join("\n") + "\n",
      "utf8"
    );

    const secretValue = "dummy_env_value_not_persisted";
    const job1 = startDetachedJob({
      rootDir,
      binPath: scriptPath,
      args: ["first"],
      cwd: scriptDir,
      env: { ...process.env, TEST_SECRET_ENV: secretValue },
      slot: "alpha",
      meta: { label: "short-1" },
    });

    assert.equal(job1.status, "running");
    assert.equal(Number.isInteger(job1.pid), true);
    assert.equal(job1.slot, "alpha");
    assert.equal(job1.cwd, scriptDir);
    assert.deepEqual(job1.args, ["first"]);
    assert.deepEqual(job1.meta, { label: "short-1" });
    assert.equal(job1.logFile, path.join(getJobsDir(rootDir), `${job1.jobId}.log`));
    assert.equal("env" in job1, false);

    const metaRaw = fs.readFileSync(
      path.join(getJobsDir(rootDir), `${job1.jobId}.json`),
      "utf8"
    );
    assert.equal(metaRaw.includes(secretValue), false);

    await sleep(30);

    const job2 = startDetachedJob({
      rootDir,
      binPath: scriptPath,
      args: ["second"],
      cwd: scriptDir,
      slot: "beta",
      meta: { label: "short-2" },
    });

    const exited1 = await waitFor(
      () => getJobStatus(rootDir, job1.jobId).status === "exited"
    );
    const exited2 = await waitFor(
      () => getJobStatus(rootDir, job2.jobId).status === "exited"
    );
    assert.equal(exited1, true);
    assert.equal(exited2, true);

    const status1 = getJobStatus(rootDir, job1.jobId);
    assert.equal(status1.status, "exited");
    assert.equal(typeof status1.finishedAt, "string");

    const logs1 = readJobLogs(rootDir, job1.jobId);
    assert.match(logs1, /hello-out:first/);
    assert.match(logs1, /hello-err/);

    fs.writeFileSync(path.join(getJobsDir(rootDir), "corrupt.json"), "{not-json", "utf8");
    const targetFile = path.join(scriptDir, "outside.json");
    fs.writeFileSync(targetFile, JSON.stringify({ jobId: "symlinked", status: "running", pid: 999999 }), "utf8");
    try {
      fs.symlinkSync(targetFile, path.join(getJobsDir(rootDir), "symlinked.json"));
    } catch {
      void 0;
    }

    const jobs = listJobs(rootDir);
    assert.deepEqual(
      jobs.map((j) => j.jobId),
      [job2.jobId, job1.jobId]
    );
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
    fs.rmSync(scriptDir, { recursive: true, force: true });
  }
});

test("cancelJob terminates a long-running process and marks status cancelled", async () => {
  const rootDir = makeTempDir();
  const scriptDir = makeTempDir("zcl-job-long-");
  try {
    const scriptPath = path.join(scriptDir, "long.mjs");
    fs.writeFileSync(
      scriptPath,
      [
        "process.stdout.write('started\\n');",
        "setInterval(() => {}, 1000);",
      ].join("\n") + "\n",
      "utf8"
    );

    const job = startDetachedJob({
      rootDir,
      binPath: scriptPath,
      cwd: scriptDir,
      slot: "long-runner",
    });

    const sawOutput = await waitFor(() =>
      readJobLogs(rootDir, job.jobId).includes("started")
    );
    assert.equal(sawOutput, true);
    assert.equal(isPidAlive(job.pid), true);

    const cancelled = cancelJob(rootDir, job.jobId);
    assert.equal(cancelled.status, "cancelled");
    assert.equal(typeof cancelled.cancelledAt, "string");

    const dead = await waitFor(() => !isPidAlive(job.pid), { timeoutMs: 5000 });
    assert.equal(dead, true);

    const status = getJobStatus(rootDir, job.jobId);
    assert.equal(status.status, "cancelled");
    assert.equal(status.cancelledAt, cancelled.cancelledAt);
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
    fs.rmSync(scriptDir, { recursive: true, force: true });
  }
});

test("readJobLogs bounds output to tailBytes and handles missing logs", () => {
  const rootDir = makeTempDir();
  try {
    const jobsDir = getJobsDir(rootDir);
    fs.mkdirSync(jobsDir, { recursive: true });

    assert.equal(readJobLogs(rootDir, "job_missing_0001"), "");

    const jobId = "job_tail_0001";
    const logPath = path.join(jobsDir, `${jobId}.log`);
    const content = "X".repeat(20000) + "TAIL_MARKER_END";
    fs.writeFileSync(logPath, content, "utf8");

    const tail = readJobLogs(rootDir, jobId, { tailBytes: 100 });
    assert.equal(Buffer.byteLength(tail, "utf8"), 100);
    assert.equal(tail.endsWith("TAIL_MARKER_END"), true);

    const defaultTail = readJobLogs(rootDir, jobId);
    assert.equal(Buffer.byteLength(defaultTail, "utf8"), 16384);
    assert.equal(defaultTail.endsWith("TAIL_MARKER_END"), true);

    assert.equal(readJobLogs(rootDir, jobId, { tailBytes: 0 }), "");
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("SessionQueue serializes same-session tasks, runs different sessions concurrently, and isolates errors", async () => {
  const queue = new SessionQueue();
  const events = [];

  const s1a = queue.enqueue("sess-a", async () => {
    events.push("a1:start");
    await sleep(60);
    events.push("a1:end");
    return "res-a1";
  });

  const s1b = queue.enqueue("sess-a", async () => {
    events.push("a2:start");
    throw new Error("boom-a2");
  });

  const s1c = queue.enqueue("sess-a", async () => {
    events.push("a3:start");
    await sleep(10);
    events.push("a3:end");
    return "res-a3";
  });

  const s2a = queue.enqueue("sess-b", async () => {
    events.push("b1:start");
    await sleep(20);
    events.push("b1:end");
    return "res-b1";
  });

  assert.equal(queue.pendingCount("sess-a"), 3);
  assert.equal(queue.pendingCount("sess-b"), 1);
  assert.equal(queue.pendingCount("sess-missing"), 0);

  const [r1a, r1b, r1c, r2a] = await Promise.allSettled([s1a, s1b, s1c, s2a]);

  assert.equal(r1a.status, "fulfilled");
  assert.equal(r1a.value, "res-a1");
  assert.equal(r1b.status, "rejected");
  assert.match(r1b.reason.message, /boom-a2/);
  assert.equal(r1c.status, "fulfilled");
  assert.equal(r1c.value, "res-a3");
  assert.equal(r2a.status, "fulfilled");
  assert.equal(r2a.value, "res-b1");

  assert.equal(queue.pendingCount("sess-a"), 0);
  assert.equal(queue.pendingCount("sess-b"), 0);

  assert.equal(events.indexOf("a1:start") < events.indexOf("a1:end"), true);
  assert.equal(events.indexOf("a1:end") < events.indexOf("a2:start"), true);
  assert.equal(events.indexOf("a2:start") < events.indexOf("a3:start"), true);
  assert.equal(events.indexOf("b1:end") < events.indexOf("a1:end"), true);
});
