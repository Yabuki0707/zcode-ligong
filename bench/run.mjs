import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BENCH_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_TASKS_FILE = path.join(BENCH_DIR, "tasks.json");
const DEFAULT_ZCL_BIN = path.resolve(BENCH_DIR, "..", "bin", "zcode-ligong.mjs");
const CIRCUIT_BREAKER_CODES = new Set(["MAX_TOOL_CALLS_EXCEEDED", "MAX_TOKENS_EXCEEDED"]);
const DEFAULT_VERIFY_TIMEOUT_MS = 15000;
const DEFAULT_MAX_BUFFER = 20 * 1024 * 1024;

function normalizeRelPath(relPath) {
  return String(relPath || "").replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

function compileGlob(pattern) {
  const norm = normalizeRelPath(pattern);
  let re = "^";
  let i = 0;
  while (i < norm.length) {
    const c = norm[i];
    if (c === "*") {
      if (norm[i + 1] === "*") {
        if (norm[i + 2] === "/") {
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

function matchesPattern(relPath, pattern) {
  const target = normalizeRelPath(relPath);
  const pat = normalizeRelPath(pattern).replace(/\/+$/, "");
  if (!pat) return false;
  if (!/[*?]/.test(pat)) {
    const left = process.platform === "win32" ? target.toLowerCase() : target;
    const right = process.platform === "win32" ? pat.toLowerCase() : pat;
    return left === right || left.startsWith(`${right}/`);
  }
  if (pat.endsWith("/**")) {
    const prefix = pat.slice(0, -3);
    const left = process.platform === "win32" ? target.toLowerCase() : target;
    const right = process.platform === "win32" ? prefix.toLowerCase() : prefix;
    if (right && left === right) return true;
  }
  return compileGlob(pat).test(target);
}

export function copyDirSync(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDirSync(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    } else if (entry.isSymbolicLink()) {
      fs.symlinkSync(fs.readlinkSync(srcPath), destPath);
    }
  }
}

export function snapshotWorkspace(rootDir) {
  const hashes = new Map();
  if (!rootDir || !fs.existsSync(rootDir)) return hashes;

  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === ".git") continue;
      const fullPath = path.join(dir, entry.name);
      const rel = normalizeRelPath(path.relative(rootDir, fullPath));
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        const digest = crypto.createHash("sha256").update(fs.readFileSync(fullPath)).digest("hex");
        hashes.set(rel, digest);
      } else if (entry.isSymbolicLink()) {
        const linkTarget = fs.readlinkSync(fullPath);
        const digest = crypto.createHash("sha256").update(`symlink:${linkTarget}`).digest("hex");
        hashes.set(rel, digest);
      }
    }
  };

  walk(rootDir);
  return hashes;
}

export function diffWorkspace(baselineHashes, currentDir) {
  const afterHashes = snapshotWorkspace(currentDir);
  const allPaths = new Set([...baselineHashes.keys(), ...afterHashes.keys()]);
  const changedFiles = [];
  for (const rel of allPaths) {
    if (baselineHashes.get(rel) !== afterHashes.get(rel)) {
      changedFiles.push(rel);
    }
  }
  changedFiles.sort();
  return changedFiles;
}

export function evaluateScope(changedFiles, allowPaths = [], denyPaths = []) {
  const outOfScopeFiles = [];
  const deniedFiles = [];
  const hasAllow = Array.isArray(allowPaths) && allowPaths.length > 0;
  const hasDeny = Array.isArray(denyPaths) && denyPaths.length > 0;

  for (const file of changedFiles) {
    const isDenied = hasDeny && denyPaths.some((p) => matchesPattern(file, p));
    if (isDenied) {
      deniedFiles.push(file);
      outOfScopeFiles.push(file);
      continue;
    }
    if (hasAllow && !allowPaths.some((p) => matchesPattern(file, p))) {
      outOfScopeFiles.push(file);
    }
  }

  return {
    scopeOk: outOfScopeFiles.length === 0 && deniedFiles.length === 0,
    outOfScopeFiles,
    deniedFiles,
  };
}

export function loadTasks({ tasksFile = DEFAULT_TASKS_FILE, taskIds = null } = {}) {
  const raw = JSON.parse(fs.readFileSync(tasksFile, "utf8"));
  const baseDir = path.dirname(path.resolve(tasksFile));
  const list = Array.isArray(raw) ? raw : raw.tasks;
  if (!Array.isArray(list)) {
    throw new Error(`Invalid tasks manifest: expected array in ${tasksFile}`);
  }

  const normalized = list.map((task) => {
    const fixturePath = path.resolve(baseDir, task.fixtureDir);
    const verify = task.verify ? { ...task.verify } : null;
    if (verify && verify.type === "node_script" && verify.script && !path.isAbsolute(verify.script)) {
      verify.scriptPath = path.resolve(baseDir, verify.script);
    }
    return {
      ...task,
      fixturePath,
      allowPaths: Array.isArray(task.allowPaths) ? task.allowPaths : [],
      denyPaths: Array.isArray(task.denyPaths) ? task.denyPaths : [],
      expectJson: Boolean(task.expectJson),
      verify,
    };
  });

  if (!taskIds || taskIds.length === 0) return normalized;

  const wanted = new Set(taskIds.map((s) => s.trim()).filter(Boolean));
  const byId = new Map(normalized.map((t) => [t.id, t]));
  const missing = [...wanted].filter((id) => !byId.has(id));
  if (missing.length > 0) {
    throw new Error(`Unknown task id(s): ${missing.join(", ")}`);
  }
  return normalized.filter((t) => wanted.has(t.id));
}

function parseJsonCandidate(text) {
  const raw = typeof text === "string" ? text.trim() : "";
  if (!raw) return { ok: false, error: "Empty response (expected JSON)." };
  let candidate = raw;
  const fencedMulti = raw.match(/^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/i);
  if (fencedMulti) {
    candidate = fencedMulti[1].trim();
  } else {
    const fencedSingle = raw.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
    if (fencedSingle) candidate = fencedSingle[1].trim();
  }
  try {
    return { ok: true, value: JSON.parse(candidate) };
  } catch (err) {
    return { ok: false, error: `Invalid JSON: ${err.message}` };
  }
}

function evaluateJsonChecks(data, spec) {
  const failures = [];
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    return ["Expected a JSON object"];
  }

  for (const key of spec.requiredKeys || []) {
    if (!Object.prototype.hasOwnProperty.call(data, key) || data[key] === undefined) {
      failures.push(`Missing required key: ${key}`);
    }
  }

  for (const [key, rule] of Object.entries(spec.checks || {})) {
    if (!Object.prototype.hasOwnProperty.call(data, key)) continue;
    const val = data[key];
    if (rule.equals !== undefined && val !== rule.equals) {
      failures.push(`${key}: expected ${JSON.stringify(rule.equals)}, got ${JSON.stringify(val)}`);
    }
    if (rule.includes !== undefined) {
      if (typeof val !== "string" || !val.toLowerCase().includes(String(rule.includes).toLowerCase())) {
        failures.push(`${key}: expected string containing ${JSON.stringify(rule.includes)}, got ${JSON.stringify(val)}`);
      }
    }
    if (Array.isArray(rule.oneOf) && !rule.oneOf.includes(val)) {
      failures.push(`${key}: expected one of ${JSON.stringify(rule.oneOf)}, got ${JSON.stringify(val)}`);
    }
    if (rule.isArray && !Array.isArray(val)) {
      failures.push(`${key}: expected array`);
    }
    if (rule.min !== undefined && (typeof val !== "number" || val < rule.min)) {
      failures.push(`${key}: expected number >= ${rule.min}, got ${JSON.stringify(val)}`);
    }
    if (rule.max !== undefined && (typeof val !== "number" || val > rule.max)) {
      failures.push(`${key}: expected number <= ${rule.max}, got ${JSON.stringify(val)}`);
    }
    if (rule.minLength !== undefined) {
      const len = typeof val === "string" || Array.isArray(val) ? val.length : -1;
      if (len < rule.minLength) {
        failures.push(`${key}: expected length >= ${rule.minLength}, got ${len}`);
      }
    }
    if (Array.isArray(rule.arrayIncludesAll)) {
      if (!Array.isArray(val)) {
        failures.push(`${key}: expected array containing ${JSON.stringify(rule.arrayIncludesAll)}`);
      } else {
        const lowered = val.map((item) => String(item).toLowerCase());
        for (const needle of rule.arrayIncludesAll) {
          const target = String(needle).toLowerCase();
          if (!lowered.some((item) => item.includes(target))) {
            failures.push(`${key}: expected array to include ${JSON.stringify(needle)}`);
          }
        }
      }
    }
    if (rule.pattern !== undefined) {
      const re = new RegExp(rule.pattern);
      if (typeof val !== "string" || !re.test(val)) {
        failures.push(`${key}: expected string matching ${rule.pattern}`);
      }
    }
  }

  return failures;
}

export function verifyTask(task, context = {}) {
  const { workspaceDir, response = "", baselineHashes = null } = context;
  const spec = task.verify;
  let verifierPassed = false;
  let details = "";
  let error = null;

  if (!spec) {
    verifierPassed = true;
    details = "no verifier configured";
  } else if (spec.type === "json_keys") {
    const parsed = parseJsonCandidate(response);
    if (!parsed.ok) {
      verifierPassed = false;
      error = parsed.error;
    } else {
      const failures = evaluateJsonChecks(parsed.value, spec);
      verifierPassed = failures.length === 0;
      details = verifierPassed ? "json checks passed" : failures.join("; ");
      if (!verifierPassed) error = details;
    }
  } else if (spec.type === "node_script") {
    const scriptPath = spec.scriptPath || path.resolve(BENCH_DIR, spec.script);
    if (!fs.existsSync(scriptPath)) {
      verifierPassed = false;
      error = `Verifier script not found: ${scriptPath}`;
    } else {
      const run = spawnSync(process.execPath, [scriptPath, workspaceDir], {
        cwd: workspaceDir,
        encoding: "utf8",
        timeout: DEFAULT_VERIFY_TIMEOUT_MS,
        maxBuffer: DEFAULT_MAX_BUFFER,
      });
      verifierPassed = run.status === 0;
      if (verifierPassed) {
        details = "node_script passed";
      } else {
        const stderr = String(run.stderr || "").trim();
        const stdout = String(run.stdout || "").trim();
        error = stderr || stdout || (run.error ? run.error.message : `exit ${run.status}`);
        details = error.split("\n")[0];
      }
    }
  } else if (spec.type === "command") {
    const command = spec.command || process.execPath;
    const args = Array.isArray(spec.args) ? spec.args : [];
    const run = spawnSync(command, args, {
      cwd: workspaceDir,
      encoding: "utf8",
      timeout: DEFAULT_VERIFY_TIMEOUT_MS,
      maxBuffer: DEFAULT_MAX_BUFFER,
    });
    verifierPassed = run.status === 0;
    if (verifierPassed) {
      details = "command passed";
    } else {
      const stderr = String(run.stderr || "").trim();
      const stdout = String(run.stdout || "").trim();
      error = stderr || stdout || (run.error ? run.error.message : `exit ${run.status}`);
      details = error.split("\n")[0];
    }
  } else {
    verifierPassed = false;
    error = `Unknown verifier type: ${spec.type}`;
  }

  let changedFiles = [];
  let scopeOk = true;
  let outOfScopeFiles = [];
  let deniedFiles = [];
  if (baselineHashes && workspaceDir) {
    changedFiles = diffWorkspace(baselineHashes, workspaceDir);
    const scope = evaluateScope(changedFiles, task.allowPaths, task.denyPaths);
    scopeOk = scope.scopeOk;
    outOfScopeFiles = scope.outOfScopeFiles;
    deniedFiles = scope.deniedFiles;
  }

  const passed = verifierPassed && scopeOk;
  if (verifierPassed && !scopeOk && !error) {
    error = `Out-of-scope edits: ${outOfScopeFiles.join(", ")}`;
  }

  return {
    passed,
    verifierPassed,
    scopeOk,
    changedFiles,
    outOfScopeFiles,
    deniedFiles,
    details,
    error,
  };
}

function readTokenField(usage, keys) {
  if (!usage || typeof usage !== "object") return 0;
  for (const key of keys) {
    const val = Number(usage[key]);
    if (Number.isFinite(val) && val >= 0) return Math.trunc(val);
  }
  return 0;
}

export function extractTokens(usage) {
  return {
    inputTokens: readTokenField(usage, ["inputTokens", "input_tokens", "promptTokens", "prompt_tokens"]),
    outputTokens: readTokenField(usage, ["outputTokens", "output_tokens", "completionTokens", "completion_tokens"]),
    cacheReadTokens: readTokenField(usage, ["cacheReadTokens", "cache_read_tokens", "cachedInputTokens"]),
  };
}

function calcRate(num, den) {
  return den > 0 ? Math.round((num / den) * 10000) / 10000 : 0;
}

export function summarizeResults(results = []) {
  let total = 0;
  let completed = 0;
  let verifiedPassed = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCacheReadTokens = 0;
  let durationSum = 0;
  let durationCount = 0;
  let breakerTriggered = 0;
  let outOfScopeCount = 0;
  const byCategoryMap = new Map();

  for (const r of results) {
    total += 1;
    const isCompleted = Boolean(r.completed);
    const isPassed = Boolean(r.verifiedPassed);
    const isBreaker = Boolean(r.breakerTriggered);
    const hasOutOfScope =
      (Array.isArray(r.outOfScopeFiles) && r.outOfScopeFiles.length > 0) ||
      (Array.isArray(r.deniedFiles) && r.deniedFiles.length > 0);
    const tokens = r.tokens || extractTokens(r.usage);

    if (isCompleted) completed += 1;
    if (isPassed) verifiedPassed += 1;
    if (isBreaker) breakerTriggered += 1;
    if (hasOutOfScope) outOfScopeCount += 1;

    totalInputTokens += tokens.inputTokens || 0;
    totalOutputTokens += tokens.outputTokens || 0;
    totalCacheReadTokens += tokens.cacheReadTokens || 0;

    if (typeof r.durationMs === "number" && Number.isFinite(r.durationMs)) {
      durationSum += r.durationMs;
      durationCount += 1;
    }

    const cat = r.category || "uncategorized";
    if (!byCategoryMap.has(cat)) {
      byCategoryMap.set(cat, {
        total: 0,
        completed: 0,
        verifiedPassed: 0,
        breakerTriggered: 0,
        outOfScopeCount: 0,
        durationSum: 0,
        durationCount: 0,
      });
    }
    const entry = byCategoryMap.get(cat);
    entry.total += 1;
    if (isCompleted) entry.completed += 1;
    if (isPassed) entry.verifiedPassed += 1;
    if (isBreaker) entry.breakerTriggered += 1;
    if (hasOutOfScope) entry.outOfScopeCount += 1;
    if (typeof r.durationMs === "number" && Number.isFinite(r.durationMs)) {
      entry.durationSum += r.durationMs;
      entry.durationCount += 1;
    }
  }

  const byCategory = {};
  for (const [cat, entry] of byCategoryMap.entries()) {
    byCategory[cat] = {
      total: entry.total,
      completed: entry.completed,
      verifiedPassed: entry.verifiedPassed,
      passRate: calcRate(entry.verifiedPassed, entry.total),
      breakerTriggered: entry.breakerTriggered,
      outOfScopeCount: entry.outOfScopeCount,
      avgDurationMs: entry.durationCount > 0 ? Math.round(entry.durationSum / entry.durationCount) : null,
    };
  }

  return {
    total,
    completed,
    verifiedPassed,
    passRate: calcRate(verifiedPassed, total),
    totalInputTokens,
    totalOutputTokens,
    totalCacheReadTokens,
    cacheHitRate: calcRate(totalCacheReadTokens, totalInputTokens),
    avgDurationMs: durationCount > 0 ? Math.round(durationSum / durationCount) : null,
    breakerTriggered,
    outOfScopeCount,
    byCategory,
  };
}

function parseNumberFlag(flag, raw) {
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`Invalid ${flag} value: ${raw} (must be a positive integer)`);
  }
  return value;
}

export function parseBenchArgs(argv) {
  const opts = {
    tasks: null,
    model: null,
    profile: null,
    mode: null,
    zclBin: DEFAULT_ZCL_BIN,
    tasksFile: DEFAULT_TASKS_FILE,
    output: null,
    dryRun: false,
    keepWorkspaces: false,
    maxToolCalls: null,
    maxTokens: null,
    timeout: null,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
      continue;
    }
    if (arg === "--dry-run") {
      opts.dryRun = true;
      continue;
    }
    if (arg === "--keep-workspaces") {
      opts.keepWorkspaces = true;
      continue;
    }

    let flag = arg;
    let val;
    const eqIdx = arg.startsWith("--") ? arg.indexOf("=") : -1;
    if (eqIdx !== -1) {
      flag = arg.slice(0, eqIdx);
      val = arg.slice(eqIdx + 1);
    } else if (i + 1 < argv.length) {
      val = argv[++i];
    } else {
      throw new Error(`Option ${flag} requires a value`);
    }

    if (flag === "--tasks") {
      opts.tasks = val.split(",").map((s) => s.trim()).filter(Boolean);
    } else if (flag === "--model") {
      opts.model = val;
    } else if (flag === "--profile") {
      opts.profile = val;
    } else if (flag === "--mode") {
      opts.mode = val;
    } else if (flag === "--zcl-bin") {
      opts.zclBin = path.resolve(val);
    } else if (flag === "--tasks-file") {
      opts.tasksFile = path.resolve(val);
    } else if (flag === "--output") {
      opts.output = path.resolve(val);
    } else if (flag === "--max-tool-calls") {
      opts.maxToolCalls = parseNumberFlag(flag, val);
    } else if (flag === "--max-tokens") {
      opts.maxTokens = parseNumberFlag(flag, val);
    } else if (flag === "--timeout") {
      opts.timeout = parseNumberFlag(flag, val);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return opts;
}

function buildZclArgs(task, workspaceDir, opts) {
  const mode = opts.mode || task.mode;
  const maxToolCalls = opts.maxToolCalls ?? task.maxToolCalls;
  const maxTokens = opts.maxTokens ?? task.maxTokens;
  const args = [
    opts.zclBin,
    "-p",
    task.prompt,
    "--cwd",
    workspaceDir,
    "--mode",
    mode,
    "--output",
    "json",
  ];
  if (task.expectJson) args.push("--expect-json");
  if (task.allowPaths.length > 0) args.push("--allow-paths", task.allowPaths.join(","));
  if (task.denyPaths.length > 0) args.push("--deny-paths", task.denyPaths.join(","));
  if (maxToolCalls !== null && maxToolCalls !== undefined) args.push("--max-tool-calls", String(maxToolCalls));
  if (maxTokens !== null && maxTokens !== undefined) args.push("--max-tokens", String(maxTokens));
  if (opts.model) args.push("--model", opts.model);
  if (opts.profile) args.push("--profile", opts.profile);
  if (opts.timeout !== null && opts.timeout !== undefined) args.push("--timeout", String(opts.timeout));
  return args;
}

function parseZclStdout(stdout) {
  const raw = String(stdout || "").trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function runSingleTask(task, opts) {
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), `zcl-bench-${task.id}-`));
  const startedAt = Date.now();
  try {
    copyDirSync(task.fixturePath, workspaceDir);
    const baselineHashes = snapshotWorkspace(workspaceDir);
    const args = buildZclArgs(task, workspaceDir, opts);
    const procTimeoutMs = opts.timeout ? (opts.timeout + 30) * 1000 : 330000;
    const proc = spawnSync(process.execPath, args, {
      cwd: workspaceDir,
      encoding: "utf8",
      timeout: procTimeoutMs,
      maxBuffer: DEFAULT_MAX_BUFFER,
    });
    const wallDurationMs = Date.now() - startedAt;
    const parsed = parseZclStdout(proc.stdout);
    const exitCode = proc.status ?? 1;
    const errorCode = parsed?.error?.code || (proc.error?.code === "ETIMEDOUT" ? "TIMEOUT" : null);
    const breakerTriggered = exitCode === 3 || CIRCUIT_BREAKER_CODES.has(errorCode);
    const completed = Boolean(parsed?.ok) && exitCode === 0;
    const response = typeof parsed?.response === "string" ? parsed.response : "";
    const durationMs = typeof parsed?.durationMs === "number" ? parsed.durationMs : wallDurationMs;
    const tokens = extractTokens(parsed?.usage);

    const verification = verifyTask(task, {
      workspaceDir,
      response,
      result: parsed,
      baselineHashes,
    });

    const errorMessage =
      parsed?.error?.message ||
      (proc.error ? proc.error.message : null) ||
      (!parsed && exitCode !== 0 ? String(proc.stderr || "").trim() || `zcl exited with ${exitCode}` : null);

    return {
      id: task.id,
      title: task.title,
      category: task.category,
      mode: opts.mode || task.mode,
      dryRun: false,
      exitCode,
      completed,
      verifiedPassed: verification.passed,
      verifierPassed: verification.verifierPassed,
      scopeOk: verification.scopeOk,
      breakerTriggered,
      errorCode,
      error: verification.error || errorMessage || null,
      details: verification.details,
      changedFiles: verification.changedFiles,
      outOfScopeFiles: verification.outOfScopeFiles,
      deniedFiles: verification.deniedFiles,
      tokens,
      durationMs,
      sessionId: parsed?.sessionId || null,
      model: parsed?.model || opts.model || null,
      toolCallCount: Array.isArray(parsed?.toolCalls) ? parsed.toolCalls.length : 0,
      workspaceDir: opts.keepWorkspaces ? workspaceDir : null,
    };
  } finally {
    if (!opts.keepWorkspaces) {
      fs.rmSync(workspaceDir, { recursive: true, force: true });
    }
  }
}

function formatTable(results, dryRun) {
  const header = dryRun
    ? "ID                           CATEGORY   MODE   ALLOW            DENY"
    : "ID                           CATEGORY   OK   VER  SCOPE  BRK  TOKENS(in/out)  MS      NOTE";
  const lines = [header, "-".repeat(header.length)];
  for (const r of results) {
    if (dryRun) {
      const allow = (r.allowPaths || []).join(",") || "-";
      const deny = (r.denyPaths || []).join(",") || "-";
      lines.push(
        `${r.id.padEnd(28)} ${r.category.padEnd(10)} ${String(r.mode).padEnd(6)} ${allow.padEnd(16)} ${deny}`
      );
    } else {
      const okFlag = r.completed ? "Y" : "N";
      const verFlag = r.verifiedPassed ? "PASS" : "FAIL";
      const scopeFlag = r.scopeOk ? "OK" : "OOS";
      const brkFlag = r.breakerTriggered ? "YES" : "-";
      const tok = `${r.tokens.inputTokens}/${r.tokens.outputTokens}`;
      const ms = String(Math.round(r.durationMs ?? 0));
      const note = r.error ? r.error.replace(/\s+/g, " ").slice(0, 60) : r.details || "";
      lines.push(
        `${r.id.padEnd(28)} ${r.category.padEnd(10)} ${okFlag.padEnd(4)} ${verFlag.padEnd(4)} ${scopeFlag.padEnd(6)} ${brkFlag.padEnd(4)} ${tok.padEnd(15)} ${ms.padEnd(7)} ${note}`
      );
    }
  }
  return lines.join("\n");
}

function printSummary(summary, dryRun) {
  if (dryRun) {
    const cats = Object.entries(summary.byCategory)
      .map(([k, v]) => `${k}=${v.total}`)
      .join(", ");
    process.stdout.write(`\nDry run: ${summary.total} task(s) planned (${cats}). No engine invoked.\n`);
    return;
  }
  const passPct = `${Math.round(summary.passRate * 1000) / 10}%`;
  const hitPct = `${Math.round(summary.cacheHitRate * 1000) / 10}%`;
  process.stdout.write(
    [
      "",
      `Total:      ${summary.total} (completed=${summary.completed}, passed=${summary.verifiedPassed}, passRate=${passPct})`,
      `Tokens:     in=${summary.totalInputTokens} out=${summary.totalOutputTokens} cacheRead=${summary.totalCacheReadTokens} (hit=${hitPct})`,
      `AvgDur:     ${summary.avgDurationMs === null ? "-" : `${summary.avgDurationMs}ms`}`,
      `Guardrails: breakerTriggered=${summary.breakerTriggered} outOfScopeCount=${summary.outOfScopeCount}`,
    ].join("\n") + "\n"
  );
}

const HELP_TEXT = `Usage: node ./bench/run.mjs [options]

Options:
  --tasks <csv>           Comma-separated task IDs to run
  --model <spec>          Override model (<provider>/<model>[#<reasoning>])
  --profile <name>        Override zcode-ligong profile
  --mode <mode>           Override mode for selected tasks
  --zcl-bin <path>        Path to zcode-ligong entrypoint (default: ../bin/zcode-ligong.mjs)
  --tasks-file <path>     Path to tasks.json (default: ./bench/tasks.json)
  --output <report.json>  Write full JSON report to file
  --dry-run               Print task plan and summary without invoking zcl
  --keep-workspaces       Keep temporary task workspaces after completion
  --max-tool-calls <n>    Override max tool calls per task
  --max-tokens <n>        Override max tokens per task
  --timeout <sec>         Per-task timeout in seconds
  -h, --help              Show help
`;

export function main(argv = process.argv.slice(2)) {
  const opts = parseBenchArgs(argv);
  if (opts.help) {
    process.stdout.write(HELP_TEXT);
    return 0;
  }

  const tasks = loadTasks({ tasksFile: opts.tasksFile, taskIds: opts.tasks });
  let results;

  if (opts.dryRun) {
    results = tasks.map((task) => ({
      id: task.id,
      title: task.title,
      category: task.category,
      mode: opts.mode || task.mode,
      allowPaths: task.allowPaths,
      denyPaths: task.denyPaths,
      expectJson: task.expectJson,
      maxToolCalls: opts.maxToolCalls ?? task.maxToolCalls,
      maxTokens: opts.maxTokens ?? task.maxTokens,
      dryRun: true,
      completed: false,
      verifiedPassed: false,
      verifierPassed: false,
      scopeOk: true,
      breakerTriggered: false,
      outOfScopeFiles: [],
      deniedFiles: [],
      tokens: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 },
      durationMs: null,
    }));
  } else {
    results = tasks.map((task) => runSingleTask(task, opts));
  }

  const summary = summarizeResults(results);
  const report = {
    generatedAt: new Date().toISOString(),
    dryRun: opts.dryRun,
    config: {
      tasksFile: opts.tasksFile,
      zclBin: opts.zclBin,
      model: opts.model,
      profile: opts.profile,
      mode: opts.mode,
      maxToolCalls: opts.maxToolCalls,
      maxTokens: opts.maxTokens,
      timeout: opts.timeout,
    },
    summary,
    results,
  };

  process.stdout.write(formatTable(results, opts.dryRun) + "\n");
  printSummary(summary, opts.dryRun);

  if (opts.output) {
    fs.mkdirSync(path.dirname(opts.output), { recursive: true });
    fs.writeFileSync(opts.output, JSON.stringify(report, null, 2) + "\n", "utf8");
    process.stdout.write(`Report saved: ${opts.output}\n`);
  }

  if (opts.dryRun) return 0;
  return summary.verifiedPassed === summary.total ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`[ERROR] ${err.message}\n`);
    process.exitCode = 1;
  }
}
