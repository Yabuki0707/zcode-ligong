import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getDefaultLigongDir } from "./constants.mjs";

const MAX_SEGMENT_LEN = 48;
const MAX_GATE_TAIL_BYTES = 16 * 1024;
const DEFAULT_GATE_TIMEOUT_MS = 120000;
const GIT_MAX_BUFFER = 16 * 1024 * 1024;
const MANAGED_BRANCH_PREFIX = "zcl/";

function createWorktreeError(code, message, details) {
  const err = new Error(message);
  err.code = code;
  if (details !== undefined) err.details = details;
  return err;
}

function runGit(args, { cwd, env = process.env, timeout = 30000 } = {}) {
  return spawnSync("git", args, {
    cwd,
    env,
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: GIT_MAX_BUFFER,
    timeout,
  });
}

function normalizeSlashPath(value) {
  let s = String(value || "").replace(/\\/g, "/");
  s = s.replace(/\/{2,}/g, "/");
  s = s.replace(/^(?:\.\/)+/, "");
  if (s.length > 1 && !/^[A-Za-z]:\/$/.test(s)) {
    s = s.replace(/\/+$/, "");
  }
  return s;
}

function normalizeMatchPath(value) {
  const s = normalizeSlashPath(value);
  return process.platform === "win32" ? s.toLowerCase() : s;
}

function compileGlob(normPat) {
  let re = "^";
  let i = 0;
  while (i < normPat.length) {
    const c = normPat[i];
    if (c === "*") {
      if (normPat[i + 1] === "*") {
        if (normPat[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 3;
          continue;
        }
        re += ".*";
        i += 2;
        continue;
      }
      re += "[^/]*";
      i += 1;
      continue;
    }
    if (c === "?") {
      re += "[^/]";
      i += 1;
      continue;
    }
    re += c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    i += 1;
  }
  re += "$";
  return new RegExp(re, process.platform === "win32" ? "i" : "");
}

function matchSinglePattern(normTarget, normPat) {
  if (!normPat) return false;
  if (!/[*?]/.test(normPat)) {
    return normTarget === normPat || normTarget.startsWith(normPat + "/");
  }
  if (normPat.endsWith("/**")) {
    const prefix = normPat.slice(0, -3);
    if (prefix && normTarget === prefix) return true;
  }
  const re = compileGlob(normPat);
  if (re.test(normTarget)) return true;
  if (normPat.endsWith("/**")) {
    const prefix = normPat.slice(0, -3);
    if (prefix && compileGlob(prefix).test(normTarget)) return true;
  }
  return false;
}

export function matchesPathPatterns(relPath, patterns = []) {
  if (!relPath || !Array.isArray(patterns) || patterns.length === 0) {
    return false;
  }
  const normTarget = normalizeMatchPath(relPath);
  if (!normTarget) return false;
  for (const pat of patterns) {
    if (typeof pat !== "string") continue;
    const trimmed = pat.trim();
    if (!trimmed) continue;
    const normPat = normalizeMatchPath(trimmed);
    if (matchSinglePattern(normTarget, normPat)) return true;
  }
  return false;
}

export function sanitizeWorktreeSegment(raw) {
  if (raw === null || raw === undefined) {
    throw createWorktreeError("INVALID_WORKTREE_SEGMENT", "Worktree segment must not be empty.");
  }
  const text = String(raw).trim();
  if (!text) {
    throw createWorktreeError("INVALID_WORKTREE_SEGMENT", "Worktree segment must not be empty.");
  }
  if (text.includes("..") || text.includes("/") || text.includes("\\")) {
    throw createWorktreeError(
      "INVALID_WORKTREE_SEGMENT",
      `Invalid worktree segment "${text}": must not contain "..", "/", or "\\".`
    );
  }
  if (text === ".") {
    throw createWorktreeError("INVALID_WORKTREE_SEGMENT", `Invalid worktree segment "${text}".`);
  }
  let slug = text.replace(/[^A-Za-z0-9._-]+/g, "-");
  slug = slug.replace(/-{2,}/g, "-");
  slug = slug.replace(/^[._-]+/, "").replace(/[._-]+$/, "");
  if (slug.length > MAX_SEGMENT_LEN) {
    slug = slug.slice(0, MAX_SEGMENT_LEN).replace(/[._-]+$/, "");
  }
  if (!slug || slug.includes("..") || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(slug)) {
    throw createWorktreeError(
      "INVALID_WORKTREE_SEGMENT",
      `Invalid worktree segment "${text}": could not form a safe slug.`
    );
  }
  if (slug.toLowerCase().endsWith(".lock")) {
    slug = slug.slice(0, -5).replace(/[._-]+$/, "");
    if (!slug) {
      throw createWorktreeError(
        "INVALID_WORKTREE_SEGMENT",
        `Invalid worktree segment "${text}": ".lock" suffix is not allowed.`
      );
    }
  }
  return slug;
}

export function resolveRepoInfo(cwd = process.cwd()) {
  const targetCwd = path.resolve(cwd);
  const topRes = runGit(["rev-parse", "--show-toplevel"], { cwd: targetCwd });
  if (topRes.error) {
    throw createWorktreeError(
      "GIT_UNAVAILABLE",
      `Failed to execute git in "${targetCwd}": ${topRes.error.message}`
    );
  }
  if (topRes.status !== 0) {
    throw createWorktreeError(
      "NOT_GIT_REPO",
      `Directory "${targetCwd}" is not inside a git repository.`
    );
  }
  const repoRoot = path.resolve(topRes.stdout.trim());

  const headRes = runGit(["rev-parse", "HEAD"], { cwd: repoRoot });
  if (headRes.status !== 0) {
    throw createWorktreeError(
      "NO_HEAD_COMMIT",
      `Repository "${repoRoot}" has no HEAD commit yet.`
    );
  }
  const headCommit = headRes.stdout.trim();

  const statusRes = runGit(["status", "--porcelain=v1", "-z"], { cwd: repoRoot });
  if (statusRes.status !== 0) {
    throw createWorktreeError(
      "GIT_STATUS_FAILED",
      `Failed to inspect git status in "${repoRoot}": ${(statusRes.stderr || "").trim()}`
    );
  }
  const dirtySource = statusRes.stdout.length > 0;

  return { repoRoot, headCommit, dirtySource };
}

export function createManagedWorktree({
  cwd = process.cwd(),
  baseRef,
  branchPrefix = "zcl",
  slot,
  rootDir,
} = {}) {
  const info = resolveRepoInfo(cwd);
  let baseCommit = info.headCommit;
  if (baseRef !== undefined && baseRef !== null && String(baseRef).trim() !== "") {
    const refText = String(baseRef).trim();
    if (refText.startsWith("-")) {
      throw createWorktreeError("INVALID_BASE_REF", `Invalid baseRef "${refText}".`);
    }
    const refRes = runGit(["rev-parse", "--verify", `${refText}^{commit}`], { cwd: info.repoRoot });
    if (refRes.status !== 0) {
      throw createWorktreeError(
        "INVALID_BASE_REF",
        `Cannot resolve baseRef "${refText}" to a commit in "${info.repoRoot}".`
      );
    }
    baseCommit = refRes.stdout.trim();
  }

  const safePrefix = sanitizeWorktreeSegment(branchPrefix);
  const idParts = [];
  if (slot !== undefined && slot !== null && String(slot).trim() !== "") {
    idParts.push(sanitizeWorktreeSegment(slot));
  }
  idParts.push(Date.now().toString(36), crypto.randomBytes(4).toString("hex"));
  const id = idParts.join("-");
  const branchName = `${safePrefix}/${id}`;

  const worktreesBaseDir = rootDir
    ? path.join(path.resolve(rootDir), "worktrees")
    : path.join(getDefaultLigongDir(), "worktrees");
  fs.mkdirSync(worktreesBaseDir, { recursive: true });
  const worktreePath = path.join(worktreesBaseDir, id);

  const addRes = runGit(["worktree", "add", "-b", branchName, worktreePath, baseCommit], {
    cwd: info.repoRoot,
  });
  if (addRes.status !== 0) {
    throw createWorktreeError(
      "WORKTREE_CREATE_FAILED",
      `Failed to create worktree at "${worktreePath}" on branch "${branchName}": ${(addRes.stderr || addRes.stdout || "").trim()}`
    );
  }

  return {
    repoRoot: info.repoRoot,
    worktreePath,
    branchName,
    baseCommit,
    dirtySource: info.dirtySource,
    created: true,
  };
}

function splitNullSeparated(text) {
  if (!text) return [];
  return text.split("\0").filter((entry) => entry.length > 0);
}

function parsePorcelainStatusZ(output) {
  const tracked = [];
  const untracked = [];
  if (!output) return { tracked, untracked };
  const parts = output.split("\0");
  let i = 0;
  while (i < parts.length) {
    const entry = parts[i];
    if (!entry) {
      i += 1;
      continue;
    }
    const statusCode = entry.slice(0, 2);
    const filePath = entry.slice(3);
    if (statusCode === "??") {
      if (filePath) untracked.push(filePath);
      i += 1;
      continue;
    }
    if (filePath) tracked.push(filePath);
    if (
      statusCode[0] === "R" ||
      statusCode[0] === "C" ||
      statusCode[1] === "R" ||
      statusCode[1] === "C"
    ) {
      const origPath = parts[i + 1];
      if (origPath) tracked.push(origPath);
      i += 2;
      continue;
    }
    i += 1;
  }
  return { tracked, untracked };
}

function dedupeNormalizedPaths(paths) {
  const seen = new Map();
  for (const raw of paths) {
    const normalized = normalizeSlashPath(raw);
    if (!normalized) continue;
    const key = process.platform === "win32" ? normalized.toLowerCase() : normalized;
    if (!seen.has(key)) {
      seen.set(key, normalized);
    }
  }
  return [...seen.values()].sort();
}

export function collectWorktreeDiffAudit({
  worktreePath,
  baseCommit,
  allowPaths = [],
  denyPaths = [],
} = {}) {
  if (!worktreePath) {
    throw createWorktreeError("INVALID_WORKTREE_PATH", "worktreePath is required.");
  }
  const ref = String(baseCommit || "").trim();
  if (!ref || ref.startsWith("-")) {
    throw createWorktreeError("INVALID_BASE_REF", `Invalid baseCommit "${ref}".`);
  }
  const wtDir = path.resolve(worktreePath);

  const diffRes = runGit(["diff", "--name-only", "-z", ref], { cwd: wtDir });
  if (diffRes.status !== 0) {
    throw createWorktreeError(
      "DIFF_AUDIT_FAILED",
      `Failed to run git diff against "${ref}" in "${wtDir}": ${(diffRes.stderr || "").trim()}`
    );
  }

  const untrackedRes = runGit(["ls-files", "--others", "--exclude-standard", "-z"], { cwd: wtDir });
  if (untrackedRes.status !== 0) {
    throw createWorktreeError(
      "DIFF_AUDIT_FAILED",
      `Failed to list untracked files in "${wtDir}": ${(untrackedRes.stderr || "").trim()}`
    );
  }

  const statusRes = runGit(["status", "--porcelain=v1", "-z", "-uall"], { cwd: wtDir });
  if (statusRes.status !== 0) {
    throw createWorktreeError(
      "DIFF_AUDIT_FAILED",
      `Failed to inspect git status in "${wtDir}": ${(statusRes.stderr || "").trim()}`
    );
  }

  const statRes = runGit(["diff", "--stat", ref], { cwd: wtDir });
  if (statRes.status !== 0) {
    throw createWorktreeError(
      "DIFF_AUDIT_FAILED",
      `Failed to collect git diff stat in "${wtDir}": ${(statRes.stderr || "").trim()}`
    );
  }

  const diffFiles = splitNullSeparated(diffRes.stdout);
  const lsUntracked = splitNullSeparated(untrackedRes.stdout);
  const porcelain = parsePorcelainStatusZ(statusRes.stdout);

  const untrackedFiles = dedupeNormalizedPaths([...lsUntracked, ...porcelain.untracked]);
  const changedFiles = dedupeNormalizedPaths([
    ...diffFiles,
    ...porcelain.tracked,
    ...untrackedFiles,
  ]);

  const deniedFiles = [];
  const outOfScopeFiles = [];
  for (const file of changedFiles) {
    const isDenied = denyPaths.length > 0 && matchesPathPatterns(file, denyPaths);
    if (isDenied) {
      deniedFiles.push(file);
    }
    if (allowPaths.length > 0 && !matchesPathPatterns(file, allowPaths)) {
      outOfScopeFiles.push(file);
    }
  }

  return {
    ok: deniedFiles.length === 0 && outOfScopeFiles.length === 0,
    baseCommit: ref,
    changedFiles,
    untrackedFiles,
    deniedFiles,
    outOfScopeFiles,
    diffStat: (statRes.stdout || "").trim(),
  };
}

function createTailBuffer(maxBytes = MAX_GATE_TAIL_BYTES) {
  let buf = Buffer.alloc(0);
  return {
    append(chunk) {
      const piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (piece.length === 0) return;
      if (piece.length >= maxBytes) {
        buf = Buffer.from(piece.subarray(piece.length - maxBytes));
        return;
      }
      const next = Buffer.concat([buf, piece]);
      buf = next.length > maxBytes ? Buffer.from(next.subarray(next.length - maxBytes)) : next;
    },
    text() {
      return buf.toString("utf8");
    },
  };
}

function killProcessTree(child) {
  if (!child || !child.pid) return;
  if (process.platform === "win32") {
    const res = spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
    });
    if (res.status !== 0 && !child.killed) {
      try {
        child.kill("SIGKILL");
      } catch {
        return;
      }
    }
    return;
  }
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    try {
      child.kill("SIGTERM");
    } catch {
      return;
    }
  }
  const forceTimer = setTimeout(() => {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        return;
      }
    }
  }, 500);
  if (typeof forceTimer.unref === "function") forceTimer.unref();
}

export function runGateCommand({
  command,
  cwd = process.cwd(),
  timeoutMs = DEFAULT_GATE_TIMEOUT_MS,
  env = process.env,
} = {}) {
  const cmdText = typeof command === "string" ? command.trim() : "";
  if (!cmdText) {
    throw createWorktreeError("INVALID_GATE_COMMAND", "Gate command must be a non-empty string.");
  }

  return new Promise((resolve) => {
    const startedAt = Date.now();
    const stdoutTail = createTailBuffer(MAX_GATE_TAIL_BYTES);
    const stderrTail = createTailBuffer(MAX_GATE_TAIL_BYTES);
    let timedOut = false;
    let settled = false;
    let timer = null;

    const finish = (exitCode) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      const durationMs = Date.now() - startedAt;
      resolve({
        ok: !timedOut && exitCode === 0,
        command: cmdText,
        exitCode,
        durationMs,
        stdoutTail: stdoutTail.text(),
        stderrTail: stderrTail.text(),
        timedOut,
      });
    };

    const isWin = process.platform === "win32";
    const shell = isWin ? env.ComSpec || "cmd.exe" : "/bin/sh";
    const args = isWin ? ["/d", "/s", "/c", `"${cmdText}"`] : ["-c", cmdText];

    let child;
    try {
      child = spawn(shell, args, {
        cwd,
        env,
        windowsHide: true,
        windowsVerbatimArguments: isWin,
        detached: !isWin,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      stderrTail.append(String(err?.message || err));
      finish(null);
      return;
    }

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        killProcessTree(child);
      }, timeoutMs);
    }

    if (child.stdout) {
      child.stdout.on("data", (chunk) => stdoutTail.append(chunk));
    }
    if (child.stderr) {
      child.stderr.on("data", (chunk) => stderrTail.append(chunk));
    }

    child.on("error", (err) => {
      stderrTail.append(String(err?.message || err));
      finish(null);
    });

    child.on("close", (code) => {
      finish(code);
    });
  });
}

export function cleanupManagedWorktree({
  repoRoot,
  worktreePath,
  branchName,
  keepWorktree = false,
  keepBranch = false,
} = {}) {
  const errors = [];
  let removedWorktree = false;
  let removedBranch = false;
  const resolvedRepo = repoRoot ? path.resolve(repoRoot) : null;

  if (!keepWorktree && worktreePath && resolvedRepo) {
    const resolvedWt = path.resolve(worktreePath);
    const existsBefore = fs.existsSync(resolvedWt);
    const removeRes = runGit(["worktree", "remove", "--force", resolvedWt], { cwd: resolvedRepo });
    if (removeRes.status === 0) {
      removedWorktree = true;
    } else if (existsBefore) {
      errors.push(
        `Failed to remove worktree "${resolvedWt}": ${(removeRes.stderr || removeRes.stdout || "").trim()}`
      );
    }
  }

  if (!keepWorktree && resolvedRepo) {
    const pruneRes = runGit(["worktree", "prune"], { cwd: resolvedRepo });
    if (pruneRes.status !== 0) {
      errors.push(
        `Failed to prune worktrees in "${resolvedRepo}": ${(pruneRes.stderr || pruneRes.stdout || "").trim()}`
      );
    }
  }

  if (!keepBranch && branchName && resolvedRepo) {
    if (!branchName.startsWith(MANAGED_BRANCH_PREFIX)) {
      errors.push(
        `Refusing to delete non-managed branch "${branchName}" (must start with "${MANAGED_BRANCH_PREFIX}").`
      );
    } else {
      const branchRes = runGit(["branch", "-D", branchName], { cwd: resolvedRepo });
      if (branchRes.status === 0) {
        removedBranch = true;
      } else {
        errors.push(
          `Failed to delete branch "${branchName}": ${(branchRes.stderr || branchRes.stdout || "").trim()}`
        );
      }
    }
  }

  return { removedWorktree, removedBranch, errors };
}
