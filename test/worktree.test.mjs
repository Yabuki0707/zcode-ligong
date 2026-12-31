import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  cleanupManagedWorktree,
  collectWorktreeDiffAudit,
  createManagedWorktree,
  matchesPathPatterns,
  resolveRepoInfo,
  runGateCommand,
  sanitizeWorktreeSegment,
} from "../src/worktree.mjs";

function makeTempDir(prefix = "zcl-wt-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeGitEnv() {
  return {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
}

function git(args, cwd) {
  const res = spawnSync("git", args, {
    cwd,
    env: makeGitEnv(),
    encoding: "utf8",
    windowsHide: true,
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

function initTempRepo({ commit = true } = {}) {
  const dir = makeTempDir("zcl-repo-");
  git(["init"], dir);
  git(["config", "user.name", "Test User"], dir);
  git(["config", "user.email", "test@example.invalid"], dir);
  git(["config", "core.autocrlf", "false"], dir);
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.mkdirSync(path.join(dir, "docs"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "app.mjs"), "export const value = 1;\n", "utf8");
  fs.writeFileSync(path.join(dir, "src", "secret.env"), "TOKEN=placeholder\n", "utf8");
  fs.writeFileSync(path.join(dir, "docs", "readme.md"), "hello\n", "utf8");
  if (commit) {
    git(["add", "-A"], dir);
    git(["commit", "-m", "initial commit"], dir);
  }
  return dir;
}

test("sanitizeWorktreeSegment cleans valid values and rejects unsafe segments", () => {
  assert.equal(sanitizeWorktreeSegment("slot-1.alpha_2"), "slot-1.alpha_2");
  assert.equal(sanitizeWorktreeSegment("feature: test!"), "feature-test");
  assert.equal(sanitizeWorktreeSegment("a".repeat(80)).length, 48);
  assert.equal(sanitizeWorktreeSegment("foo.lock"), "foo");

  for (const bad of ["", "   ", ".", "..", "a..b", "a/b", "a\\b", "../escape", null, undefined]) {
    assert.throws(
      () => sanitizeWorktreeSegment(bad),
      (err) => err?.code === "INVALID_WORKTREE_SEGMENT"
    );
  }
});

test("resolveRepoInfo rejects non-git directories and unborn repositories", () => {
  const plainDir = makeTempDir("zcl-nogit-");
  try {
    assert.throws(
      () => resolveRepoInfo(plainDir),
      (err) => err?.code === "NOT_GIT_REPO"
    );
  } finally {
    fs.rmSync(plainDir, { recursive: true, force: true });
  }

  const unbornRepo = initTempRepo({ commit: false });
  try {
    assert.throws(
      () => resolveRepoInfo(unbornRepo),
      (err) => err?.code === "NO_HEAD_COMMIT"
    );
  } finally {
    fs.rmSync(unbornRepo, { recursive: true, force: true });
  }
});

test("matchesPathPatterns supports globs, directory prefixes, and normalization", () => {
  assert.equal(matchesPathPatterns("src\\app.mjs", ["src/**"]), true);
  assert.equal(matchesPathPatterns("src/sub/file.mjs", ["src/**"]), true);
  assert.equal(matchesPathPatterns("src", ["src/**"]), true);
  assert.equal(matchesPathPatterns("src/app.mjs", ["src"]), true);
  assert.equal(matchesPathPatterns("docs/readme.md", ["src/**"]), false);
  assert.equal(matchesPathPatterns("nested/dir/secret.env", ["**/secret.env"]), true);
  assert.equal(matchesPathPatterns("secret.env", ["**/secret.env"]), true);
  assert.equal(matchesPathPatterns("src/a.mjs", ["src/*.mjs"]), true);
  assert.equal(matchesPathPatterns("src/nested/a.mjs", ["src/*.mjs"]), false);
  assert.equal(matchesPathPatterns("src/a.mjs", ["src/?.mjs"]), true);
  assert.equal(matchesPathPatterns("src/ab.mjs", ["src/?.mjs"]), false);
  if (process.platform === "win32") {
    assert.equal(matchesPathPatterns("SRC/App.MJS", ["src/app.mjs"]), true);
  }
});

test("createManagedWorktree isolates changes on clean and dirty repos", () => {
  const repo = initTempRepo();
  const rootDir = makeTempDir("zcl-wtroot-");
  let wtClean;
  let wtDirty;
  try {
    const initialBranch = git(["branch", "--show-current"], repo);
    wtClean = createManagedWorktree({ cwd: repo, slot: "clean-1", rootDir });
    assert.equal(wtClean.created, true);
    assert.equal(wtClean.dirtySource, false);
    assert.equal(wtClean.branchName.startsWith("zcl/clean-1-"), true);
    assert.equal(
      wtClean.worktreePath.startsWith(path.join(path.resolve(rootDir), "worktrees") + path.sep),
      true
    );
    assert.equal(fs.existsSync(path.join(wtClean.worktreePath, "src", "app.mjs")), true);
    assert.equal(git(["branch", "--show-current"], repo), initialBranch);

    fs.writeFileSync(path.join(repo, "src", "app.mjs"), "export const value = 99;\n", "utf8");
    wtDirty = createManagedWorktree({ cwd: repo, slot: "dirty-1", rootDir });
    assert.equal(wtDirty.dirtySource, true);
    assert.equal(
      fs.readFileSync(path.join(repo, "src", "app.mjs"), "utf8"),
      "export const value = 99;\n"
    );
    assert.equal(
      fs.readFileSync(path.join(wtDirty.worktreePath, "src", "app.mjs"), "utf8"),
      "export const value = 1;\n"
    );
  } finally {
    if (wtClean) {
      cleanupManagedWorktree({
        repoRoot: wtClean.repoRoot,
        worktreePath: wtClean.worktreePath,
        branchName: wtClean.branchName,
      });
    }
    if (wtDirty) {
      cleanupManagedWorktree({
        repoRoot: wtDirty.repoRoot,
        worktreePath: wtDirty.worktreePath,
        branchName: wtDirty.branchName,
      });
    }
    fs.rmSync(rootDir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("collectWorktreeDiffAudit classifies modified, untracked, deleted, denied, and out-of-scope files", () => {
  const repo = initTempRepo();
  const rootDir = makeTempDir("zcl-audit-");
  let wt;
  try {
    wt = createManagedWorktree({ cwd: repo, slot: "audit", rootDir });
    fs.writeFileSync(path.join(wt.worktreePath, "src", "app.mjs"), "export const value = 2;\n", "utf8");
    fs.writeFileSync(path.join(wt.worktreePath, "src", "new.mjs"), "export const added = true;\n", "utf8");
    fs.writeFileSync(path.join(wt.worktreePath, "src", "secret.env"), "TOKEN=changed\n", "utf8");
    fs.unlinkSync(path.join(wt.worktreePath, "docs", "readme.md"));

    const audit = collectWorktreeDiffAudit({
      worktreePath: wt.worktreePath,
      baseCommit: wt.baseCommit,
      allowPaths: ["src/**"],
      denyPaths: ["**/*.env"],
    });

    assert.equal(audit.ok, false);
    assert.equal(audit.baseCommit, wt.baseCommit);
    assert.deepEqual(audit.changedFiles, [
      "docs/readme.md",
      "src/app.mjs",
      "src/new.mjs",
      "src/secret.env",
    ]);
    assert.deepEqual(audit.untrackedFiles, ["src/new.mjs"]);
    assert.deepEqual(audit.deniedFiles, ["src/secret.env"]);
    assert.deepEqual(audit.outOfScopeFiles, ["docs/readme.md"]);
    assert.match(audit.diffStat, /src\/app\.mjs/);

    const scopedOk = collectWorktreeDiffAudit({
      worktreePath: wt.worktreePath,
      baseCommit: wt.baseCommit,
      allowPaths: ["src/**", "docs/**"],
      denyPaths: [],
    });
    assert.equal(scopedOk.ok, true);
    assert.deepEqual(scopedOk.deniedFiles, []);
    assert.deepEqual(scopedOk.outOfScopeFiles, []);
  } finally {
    if (wt) {
      cleanupManagedWorktree({
        repoRoot: wt.repoRoot,
        worktreePath: wt.worktreePath,
        branchName: wt.branchName,
      });
    }
    fs.rmSync(rootDir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("collectWorktreeDiffAudit detects committed out-of-scope edits", () => {
  const repo = initTempRepo();
  const rootDir = makeTempDir("zcl-audit-commit-");
  let wt;
  try {
    wt = createManagedWorktree({ cwd: repo, slot: "commit", rootDir });
    fs.writeFileSync(path.join(wt.worktreePath, "docs", "readme.md"), "modified\n", "utf8");
    git(["add", "docs/readme.md"], wt.worktreePath);
    git(["commit", "-m", "out of scope edit"], wt.worktreePath);

    const audit = collectWorktreeDiffAudit({
      worktreePath: wt.worktreePath,
      baseCommit: wt.baseCommit,
      allowPaths: ["src/**"],
      denyPaths: [],
    });

    assert.equal(audit.ok, false);
    assert.deepEqual(audit.changedFiles, ["docs/readme.md"]);
    assert.deepEqual(audit.outOfScopeFiles, ["docs/readme.md"]);
  } finally {
    if (wt) {
      cleanupManagedWorktree({
        repoRoot: wt.repoRoot,
        worktreePath: wt.worktreePath,
        branchName: wt.branchName,
      });
    }
    fs.rmSync(rootDir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("runGateCommand handles success, non-zero exit, bounded tails, and timeout", async () => {
  const cwd = makeTempDir("zcl-gate-");
  try {
    const okRes = await runGateCommand({
      command: `node -e "process.stdout.write('gate-ok')"`,
      cwd,
      timeoutMs: 10000,
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.exitCode, 0);
    assert.equal(okRes.timedOut, false);
    assert.equal(okRes.stdoutTail, "gate-ok");
    assert.equal(okRes.durationMs >= 0, true);

    const failRes = await runGateCommand({
      command: `node -e "process.stderr.write('gate-err'); process.exit(7)"`,
      cwd,
      timeoutMs: 10000,
    });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.exitCode, 7);
    assert.equal(failRes.timedOut, false);
    assert.equal(failRes.stderrTail, "gate-err");

    const bigRes = await runGateCommand({
      command: `node -e "process.stdout.write('A'.repeat(25000) + 'END')"`,
      cwd,
      timeoutMs: 10000,
    });
    assert.equal(bigRes.ok, true);
    assert.equal(Buffer.byteLength(bigRes.stdoutTail, "utf8") <= 16 * 1024, true);
    assert.equal(bigRes.stdoutTail.endsWith("END"), true);

    const timeoutRes = await runGateCommand({
      command: `node -e "setTimeout(() => {}, 30000)"`,
      cwd,
      timeoutMs: 300,
    });
    assert.equal(timeoutRes.ok, false);
    assert.equal(timeoutRes.timedOut, true);
    assert.equal(timeoutRes.durationMs < 10000, true);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("cleanupManagedWorktree removes managed resources, respects keep flags, and protects user branches", () => {
  const repo = initTempRepo();
  const rootDir = makeTempDir("zcl-clean-");
  try {
    git(["branch", "feature/keep-me"], repo);

    const wt1 = createManagedWorktree({ cwd: repo, slot: "rm", rootDir });
    const res1 = cleanupManagedWorktree({
      repoRoot: wt1.repoRoot,
      worktreePath: wt1.worktreePath,
      branchName: wt1.branchName,
    });
    assert.equal(res1.removedWorktree, true);
    assert.equal(res1.removedBranch, true);
    assert.deepEqual(res1.errors, []);
    assert.equal(fs.existsSync(wt1.worktreePath), false);
    assert.equal(git(["branch", "--list", wt1.branchName], repo), "");

    const wt2 = createManagedWorktree({ cwd: repo, slot: "keep", rootDir });
    const res2 = cleanupManagedWorktree({
      repoRoot: wt2.repoRoot,
      worktreePath: wt2.worktreePath,
      branchName: wt2.branchName,
      keepWorktree: true,
      keepBranch: true,
    });
    assert.equal(res2.removedWorktree, false);
    assert.equal(res2.removedBranch, false);
    assert.deepEqual(res2.errors, []);
    assert.equal(fs.existsSync(wt2.worktreePath), true);
    assert.notEqual(git(["branch", "--list", wt2.branchName], repo), "");

    const refuseRes = cleanupManagedWorktree({
      repoRoot: repo,
      worktreePath: null,
      branchName: "feature/keep-me",
    });
    assert.equal(refuseRes.removedBranch, false);
    assert.equal(refuseRes.errors.length, 1);
    assert.match(refuseRes.errors[0], /non-managed branch/);
    assert.notEqual(git(["branch", "--list", "feature/keep-me"], repo), "");

    cleanupManagedWorktree({
      repoRoot: wt2.repoRoot,
      worktreePath: wt2.worktreePath,
      branchName: wt2.branchName,
    });
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
