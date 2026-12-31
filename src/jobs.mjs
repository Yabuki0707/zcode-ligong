import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getProcessStartTime, isPidAlive, terminatePidTreeSync } from "./shared/process.mjs";
import { redactSecrets } from "./shared/redact.mjs";
import { createCodedError } from "./shared/values.mjs";

const SAFE_JOB_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const DEFAULT_TAIL_BYTES = 16384;
const MAX_TAIL_BYTES = 16 * 1024 * 1024;
const MAX_JOB_META_BYTES = 1024 * 1024;
const MAX_WAIT_TIMEOUT_MS = 2147483000;
const MAX_JOB_ID_ATTEMPTS = 16;

export { isPidAlive };

export function assertSafeJobId(jobId) {
  if (typeof jobId !== "string" || !SAFE_JOB_ID_REGEX.test(jobId)) {
    throw createCodedError(
      "INVALID_JOB_ID",
      `Invalid job ID "${String(jobId)}": must match ${SAFE_JOB_ID_REGEX.source}.`
    );
  }
  if (jobId.includes("..") || jobId.includes("/") || jobId.includes("\\")) {
    throw createCodedError(
      "INVALID_JOB_ID",
      `Invalid job ID "${jobId}": must not contain "..", "/", or "\\".`
    );
  }
  return jobId;
}

export function getJobsDir(rootDir) {
  if (typeof rootDir !== "string" || !rootDir.trim()) {
    throw createCodedError("INVALID_ROOT_DIR", "rootDir must be a non-empty string.");
  }
  return path.join(rootDir, "jobs");
}

function generateJobId() {
  return `job_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
}

function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  const tmpFile = path.join(
    dir,
    `.${path.basename(filePath)}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`
  );
  const payload = JSON.stringify(data, null, 2) + "\n";
  let created = false;
  try {
    fs.writeFileSync(tmpFile, payload, { encoding: "utf8", mode: 0o600, flag: "wx" });
    created = true;
    fs.renameSync(tmpFile, filePath);
    created = false;
  } finally {
    if (created) {
      try {
        fs.unlinkSync(tmpFile);
      } catch {
        created = false;
      }
    }
  }
}

function openUniqueLogFile(jobsDir) {
  for (let attempt = 0; attempt < MAX_JOB_ID_ATTEMPTS; attempt += 1) {
    const jobId = generateJobId();
    assertSafeJobId(jobId);
    const logFile = path.join(jobsDir, `${jobId}.log`);
    try {
      const logFd = fs.openSync(logFile, "wx", 0o600);
      return { jobId, logFile, logFd };
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
    }
  }
  throw createCodedError("JOB_ID_COLLISION", "Failed to allocate a unique job ID.");
}

function assertJobsDirSafe(jobsDir) {
  let dirStat;
  try {
    dirStat = fs.lstatSync(jobsDir);
  } catch (err) {
    if (err?.code === "ENOENT") return false;
    throw err;
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw createCodedError("INVALID_JOBS_DIR", `Jobs directory is not a regular directory: ${jobsDir}`);
  }
  return true;
}

function readJobRecordSafe(filePath, expectedJobId = null) {
  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch {
    return null;
  }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_JOB_META_BYTES) return null;

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  try {
    assertSafeJobId(parsed.jobId);
  } catch {
    return null;
  }
  if (expectedJobId !== null && parsed.jobId !== expectedJobId) return null;
  return parsed;
}

function refreshRecord(metaFile, record) {
  if (record.status === "running" && !isPidAlive(record.pid)) {
    const updated = {
      ...record,
      status: "exited",
      finishedAt: record.finishedAt || new Date().toISOString(),
    };
    try {
      atomicWriteJson(metaFile, updated);
    } catch {
      return updated;
    }
    return updated;
  }
  return record;
}

export function startDetachedJob({
  rootDir,
  nodeExecutable = process.execPath,
  binPath,
  args = [],
  cwd = process.cwd(),
  env = process.env,
  slot = null,
  meta = {},
} = {}) {
  const jobsDir = getJobsDir(rootDir);
  if (typeof binPath !== "string" || !binPath.trim()) {
    throw createCodedError("INVALID_BIN_PATH", "binPath must be a non-empty string.");
  }
  if (!Array.isArray(args)) {
    throw createCodedError("INVALID_ARGS", "args must be an array.");
  }

  fs.mkdirSync(jobsDir, { recursive: true, mode: 0o700 });
  const { jobId, logFile, logFd } = openUniqueLogFile(jobsDir);
  const metaFile = path.join(jobsDir, `${jobId}.json`);
  const spawnArgs = [binPath, ...args.map((item) => String(item))];
  let child;

  try {
    child = spawn(nodeExecutable, spawnArgs, {
      cwd,
      env,
      detached: true,
      windowsHide: true,
      stdio: ["ignore", logFd, logFd],
    });
    child.on("error", () => {});
    if (typeof child.unref === "function") {
      child.unref();
    }
  } finally {
    try {
      fs.closeSync(logFd);
    } catch {
      child = child || null;
    }
  }

  if (!Number.isInteger(child?.pid)) {
    throw createCodedError("JOB_SPAWN_FAILED", `Failed to spawn detached job "${jobId}".`);
  }

  const safeMeta =
    meta && typeof meta === "object" && !Array.isArray(meta) ? { ...meta } : {};

  const pidStartTime = getProcessStartTime(child.pid);
  const record = {
    jobId,
    pid: child.pid,
    ...(pidStartTime ? { pidStartTime } : {}),
    status: "running",
    slot: slot ?? null,
    cwd,
    args: args.map((item) => redactSecrets(String(item))),
    startedAt: new Date().toISOString(),
    logFile,
    meta: redactSecrets(safeMeta),
  };

  atomicWriteJson(metaFile, record);
  return record;
}

export function listJobs(rootDir) {
  const jobsDir = getJobsDir(rootDir);
  if (!assertJobsDirSafe(jobsDir)) return [];

  let entries;
  try {
    entries = fs.readdirSync(jobsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const jobs = [];
  for (const entry of entries) {
    if (!entry.name.endsWith(".json")) continue;
    if (entry.isSymbolicLink() || !entry.isFile()) continue;
    const jobId = entry.name.slice(0, -5);
    try {
      assertSafeJobId(jobId);
    } catch {
      continue;
    }
    const metaFile = path.join(jobsDir, entry.name);
    const record = readJobRecordSafe(metaFile, jobId);
    if (!record) continue;
    jobs.push(refreshRecord(metaFile, record));
  }

  jobs.sort((a, b) => {
    const timeA = Date.parse(a.startedAt || "");
    const timeB = Date.parse(b.startedAt || "");
    const validA = Number.isFinite(timeA);
    const validB = Number.isFinite(timeB);
    if (validA && validB && timeB !== timeA) return timeB - timeA;
    if (validA !== validB) return validB ? 1 : -1;
    return String(b.jobId).localeCompare(String(a.jobId));
  });

  return jobs;
}

export function getJobStatus(rootDir, jobId) {
  assertSafeJobId(jobId);
  const jobsDir = getJobsDir(rootDir);
  if (!assertJobsDirSafe(jobsDir)) {
    throw createCodedError("JOB_NOT_FOUND", `Job "${jobId}" was not found.`);
  }
  const metaFile = path.join(jobsDir, `${jobId}.json`);
  const record = readJobRecordSafe(metaFile, jobId);
  if (!record) {
    throw createCodedError("JOB_NOT_FOUND", `Job "${jobId}" was not found.`);
  }
  return refreshRecord(metaFile, record);
}

export function readJobLogs(rootDir, jobId, { tailBytes = DEFAULT_TAIL_BYTES } = {}) {
  assertSafeJobId(jobId);
  const jobsDir = getJobsDir(rootDir);
  if (!assertJobsDirSafe(jobsDir)) return "";
  const rawMax =
    Number.isFinite(tailBytes) && tailBytes >= 0 ? Math.floor(tailBytes) : DEFAULT_TAIL_BYTES;
  const maxBytes = Math.min(rawMax, MAX_TAIL_BYTES);
  if (maxBytes === 0) return "";

  const logFile = path.join(jobsDir, `${jobId}.log`);
  let stat;
  try {
    stat = fs.lstatSync(logFile);
  } catch (err) {
    if (err?.code === "ENOENT") return "";
    throw err;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw createCodedError("INVALID_JOB_FILE", `Log file for job "${jobId}" is not a regular file.`);
  }

  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  const fd = fs.openSync(logFile, openFlags);
  try {
    const fileStat = fs.fstatSync(fd);
    if (!fileStat.isFile() || fileStat.ino !== stat.ino || fileStat.dev !== stat.dev) {
      throw createCodedError("INVALID_JOB_FILE", `Log file for job "${jobId}" changed during open.`);
    }
    const size = fileStat.size;
    if (size <= 0) return "";
    const readLen = Math.min(size, maxBytes);
    const start = size - readLen;
    const buffer = Buffer.allocUnsafe(readLen);
    let offset = 0;
    while (offset < readLen) {
      const bytesRead = fs.readSync(fd, buffer, offset, readLen - offset, start + offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    return redactSecrets(buffer.subarray(0, offset).toString("utf8"));
  } finally {
    fs.closeSync(fd);
  }
}

export async function waitForJob(
  rootDir,
  jobId,
  { timeoutMs = 300000, pollMs = 250 } = {}
) {
  assertSafeJobId(jobId);
  const clampedTimeout =
    Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.min(Math.floor(timeoutMs), MAX_WAIT_TIMEOUT_MS)
      : 300000;
  const clampedPoll =
    Number.isFinite(pollMs) && pollMs >= 10 ? Math.min(Math.floor(pollMs), 60000) : 250;
  const deadline = Date.now() + clampedTimeout;

  while (true) {
    const job = getJobStatus(rootDir, jobId);
    if (job.status !== "running") {
      return { ...job, timedOut: false };
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return { ...job, timedOut: true };
    }
    const delay = Math.min(clampedPoll, remaining);
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
}

export function cleanJobs(rootDir, { olderThanMs = 0, dryRun = false } = {}) {
  const jobsDir = getJobsDir(rootDir);
  if (!assertJobsDirSafe(jobsDir)) {
    return { removed: [], skippedRunning: [], keptRecent: [], dryRun: Boolean(dryRun) };
  }
  const hasCutoff = Number.isFinite(olderThanMs) && olderThanMs > 0;
  const cutoff = hasCutoff ? Date.now() - olderThanMs : Number.POSITIVE_INFINITY;
  const items = listJobs(rootDir);
  const removed = [];
  const skippedRunning = [];
  const keptRecent = [];

  for (const job of items) {
    if (job.status === "running") {
      skippedRunning.push(job.jobId);
      continue;
    }
    const refTs = Date.parse(job.finishedAt || job.cancelledAt || job.startedAt || "");
    if (hasCutoff && (!Number.isFinite(refTs) || refTs > cutoff)) {
      keptRecent.push(job.jobId);
      continue;
    }
    if (!dryRun) {
      for (const ext of [".json", ".log"]) {
        const candidate = path.join(jobsDir, `${job.jobId}${ext}`);
        try {
          const stat = fs.lstatSync(candidate);
          if (!stat.isSymbolicLink() && stat.isFile()) {
            fs.unlinkSync(candidate);
          }
        } catch (err) {
          if (err?.code !== "ENOENT") throw err;
        }
      }
    }
    removed.push(job.jobId);
  }

  return { removed, skippedRunning, keptRecent, dryRun: Boolean(dryRun) };
}

export function cancelJob(rootDir, jobId) {
  assertSafeJobId(jobId);
  const jobsDir = getJobsDir(rootDir);
  if (!assertJobsDirSafe(jobsDir)) {
    throw createCodedError("JOB_NOT_FOUND", `Job "${jobId}" was not found.`);
  }
  const metaFile = path.join(jobsDir, `${jobId}.json`);
  const record = readJobRecordSafe(metaFile, jobId);
  if (!record) {
    throw createCodedError("JOB_NOT_FOUND", `Job "${jobId}" was not found.`);
  }
  if (record.status !== "running") {
    return record;
  }

  if (isPidAlive(record.pid)) {
    const currentStart = record.pidStartTime ? getProcessStartTime(record.pid) : null;
    if (record.pidStartTime && currentStart && currentStart !== record.pidStartTime) {
      const exited = {
        ...record,
        status: "exited",
        finishedAt: record.finishedAt || new Date().toISOString(),
      };
      atomicWriteJson(metaFile, exited);
      return exited;
    }
    terminatePidTreeSync(record.pid);
  }

  const cancelledAt = record.cancelledAt || new Date().toISOString();
  const updated = {
    ...record,
    status: "cancelled",
    cancelledAt,
  };
  atomicWriteJson(metaFile, updated);
  return updated;
}

export class SessionQueue {
  constructor() {
    this._tails = new Map();
    this._pending = new Map();
  }

  enqueue(sessionId, taskFn) {
    if (typeof taskFn !== "function") {
      throw createCodedError("INVALID_TASK", "taskFn must be a function.");
    }
    const key = String(sessionId ?? "");
    const nextPending = (this._pending.get(key) || 0) + 1;
    this._pending.set(key, nextPending);

    const prev = this._tails.get(key) || Promise.resolve();
    const run = prev.then(() => taskFn());

    const holder = { tail: null };
    const finish = () => {
      const remaining = (this._pending.get(key) || 1) - 1;
      if (remaining <= 0) {
        this._pending.delete(key);
      } else {
        this._pending.set(key, remaining);
      }
      if (this._tails.get(key) === holder.tail) {
        this._tails.delete(key);
      }
    };

    const settled = run.then(
      (value) => {
        finish();
        return value;
      },
      (err) => {
        finish();
        throw err;
      }
    );

    holder.tail = settled.catch(() => {});
    this._tails.set(key, holder.tail);
    return settled;
  }

  pendingCount(sessionId) {
    return this._pending.get(String(sessionId ?? "")) || 0;
  }
}
