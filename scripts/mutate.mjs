import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const COPY_ITEMS = ["package.json", "bin", "src", "scripts", "test", "bench"];

const MUTANTS = [
  {
    id: "policy-trust-always-skip",
    file: "src/policy.mjs",
    find: "if (trustProjectConfig === true) return { checked: false, found: [] };",
    replace: "if (true) return { checked: false, found: [] };",
  },
  {
    id: "policy-missing-toolname-fail-open",
    file: "src/policy.mjs",
    find: 'if (!toolName) {\n    return { allow: false, reason: "Missing tool name in permission request (fail closed)." };\n  }',
    replace: 'if (!toolName) {\n    return { allow: true, reason: "mutated" };\n  }',
  },
  {
    id: "policy-deny-tools-disabled",
    file: "src/policy.mjs",
    find: "if (denyTools.some((t) => String(t).toLowerCase() === lowerName)) {",
    replace: "if (false) {",
  },
  {
    id: "policy-deny-cmd-disabled",
    file: "src/policy.mjs",
    find: "if (denyCommandPatterns.length > 0 && SHELL_TOOL_RE.test(toolName)) {",
    replace: "if (false) {",
  },
  {
    id: "policy-allow-tools-disabled",
    file: "src/policy.mjs",
    find: "if (allowTools.length > 0) {",
    replace: "if (false) {",
  },
  {
    id: "policy-plan-allow-all",
    file: "src/policy.mjs",
    find: 'return { allow: false, reason: `Tool "${toolName}" denied in plan (read-only) mode.` };',
    replace: 'return { allow: true, reason: "mutated" };',
  },
  {
    id: "policy-edit-allow-all",
    file: "src/policy.mjs",
    find: 'return { allow: false, reason: `Tool "${toolName}" denied in edit mode.` };',
    replace: 'return { allow: true, reason: "mutated" };',
  },
  {
    id: "policy-guarded-fail-open",
    file: "src/policy.mjs",
    find: 'if (mode === "guarded") {\n    return { allow: false,',
    replace: 'if (mode === "guarded") {\n    return { allow: true,',
  },
  {
    id: "env-keep-stale-base-url",
    file: "src/env.mjs",
    find: "delete env[ENV_KEYS.BASE_URL];",
    replace: "void ENV_KEYS.BASE_URL;",
  },
  {
    id: "env-skip-db-isolation",
    file: "src/env.mjs",
    find: "if (!shareDb && ligongPaths?.dbFile && ligongPaths?.root) {",
    replace: "if (false) {",
  },
  {
    id: "env-ignore-enabled-flag",
    file: "src/env.mjs",
    find: ".filter((p) => p.enabled && p.baseUrl)",
    replace: ".filter((p) => p.baseUrl)",
  },
  {
    id: "env-skip-strip-zcode-prefix",
    file: "src/env.mjs",
    find: 'if (key.startsWith("ZCODE_") && key !== ENV_KEYS.BASE_URL) {\n      delete env[key];\n    }',
    replace: 'void key;',
  },
  {
    id: "paths-parse-model-ignore-inline-hash",
    file: "src/paths.mjs",
    find: "if (hashIdx > 0) {",
    replace: "if (false) {",
  },
  {
    id: "paths-parse-model-allow-leading-slash",
    file: "src/paths.mjs",
    find: "if (slashIdx <= 0 || slashIdx === body.length - 1) {",
    replace: "if (slashIdx === body.length - 1) {",
  },
  {
    id: "paths-format-model-drop-reasoning",
    file: "src/paths.mjs",
    find: "return sel.options?.reasoningLevel ? `${base}#${sel.options.reasoningLevel}` : base;",
    replace: "return base;",
  },
  {
    id: "trace-disable-session-id-check",
    file: "src/trace.mjs",
    find: 'if (!value || value.includes("..") || !SESSION_ID_RE.test(value)) {',
    replace: "if (false) {",
  },
  {
    id: "trace-skip-value-redaction",
    file: "src/shared/redact.mjs",
    find: "out = out.replace(pattern, replacement);",
    replace: "void pattern; void replacement;",
  },
  {
    id: "trace-skip-key-redaction",
    file: "src/shared/redact.mjs",
    find: 'out[k] = SENSITIVE_KEY_RE.test(k) ? "[REDACTED]" : redactSecrets(v, seen);',
    replace: "out[k] = redactSecrets(v, seen);",
  },
  {
    id: "trace-sort-ascending",
    file: "src/trace.mjs",
    find: "items.sort((a, b) => (a.mtime < b.mtime ? 1 : -1));",
    replace: "items.sort((a, b) => (a.mtime < b.mtime ? -1 : 1));",
  },
  {
    id: "lock-ignore-dead-pid",
    file: "src/lock.mjs",
    find: "if (meta && Number.isInteger(meta.pid) && !isProcessAlive(meta.pid)) {",
    replace: "if (false) {",
  },
  {
    id: "lock-skip-stale-reclaim",
    file: "src/lock.mjs",
    find: "if (!stale) return;",
    replace: "return;",
  },
  {
    id: "config-cli-override-broken",
    file: "src/config.mjs",
    find: "if (cliVal !== undefined) return cliVal;",
    replace: "if (false) return cliVal;",
  },
  {
    id: "config-parse-bool-false-broken",
    file: "src/config.mjs",
    find: 'if (["0", "false", "no", "off", "disabled"].includes(lower)) return false;',
    replace: "void lower;",
  },
  {
    id: "config-unknown-profile-silent",
    file: "src/config.mjs",
    find: "if (!Object.hasOwn(profiles, profileName)) {",
    replace: "if (false) {",
  },
  {
    id: "format-jsonl-final-leak",
    file: "src/format.mjs",
    find: 'if (output === "jsonl") {\n\n        return;\n      }',
    replace: 'if (output === "jsonl") {\n        stream.write(JSON.stringify(result) + "\\n");\n        return;\n      }',
  },
  {
    id: "format-hint-drop-reasoning",
    file: "src/format.mjs",
    find: "if (/Reasoning level is required/i.test(msg)) {",
    replace: "if (false) {",
  },
  {
    id: "acp-cancel-drop-abort-signal",
    file: "src/acp.mjs",
    find: "session.activeTurn.controller.abort();",
    replace: "void session.activeTurn.controller;",
  },
  {
    id: "cli-strip-detach-value-clobber",
    file: "src/cli.mjs",
    find: 'if (spec && spec.kind !== "bool" && eqIdx === -1 && i + 1 < argv.length) {',
    replace: "if (false) {",
  },
  {
    id: "cost-exceeded-disabled",
    file: "src/runner.mjs",
    find: 'if (ctx.cfg.maxCostUsd !== null && cost.pricingStatus === "priced" && cost.costUsd > ctx.cfg.maxCostUsd) {',
    replace: "if (false) {",
  },
  {
    id: "worktree-refuse-non-managed-branch",
    file: "src/worktree.mjs",
    find: "if (!name || name.startsWith(\"-\") || !name.startsWith(MANAGED_BRANCH_PREFIX)) {",
    replace: "if (!name || name.startsWith(\"-\")) {",
  },
  {
    id: "worktree-apply-allow-dirty",
    file: "src/worktree.mjs",
    find: "if (info.dirtySource) {",
    replace: "if (false) {",
  },
  {
    id: "jobs-clean-delete-running",
    file: "src/jobs.mjs",
    find: 'if (job.status === "running") {\n      skippedRunning.push(job.jobId);\n      continue;\n    }',
    replace: "if (false) {}",
  },
  {
    id: "jobs-cancel-finished-pid-reuse",
    file: "src/jobs.mjs",
    find: 'if (record.status !== "running") {\n    return record;\n  }',
    replace: "if (false) {}",
  },
  {
    id: "json-schema-skip-redos-guard",
    file: "src/shared/json-schema.mjs",
    find: "if (frame.quantifiedAtoms > 0 && !isSafeDelimiterPrefixedGroup(body)) {",
    replace: "if (false) {",
  },
  {
    id: "runner-retry-after-tool-call",
    file: "src/runner.mjs",
    find: 'if ((mode !== "plan" || resumed) && hasToolActivity) return false;',
    replace: "void hasToolActivity;",
  },
  {
    id: "trace-resume-last-ignore-slot",
    file: "src/trace.mjs",
    find: "if (slot !== null && slot !== undefined && (sessionEv.slot || null) !== slot) continue;",
    replace: "void slot;",
  },
  {
    id: "glob-prefix-match-broken",
    file: "src/shared/glob.mjs",
    find: 'return normTarget === normPat || normTarget.startsWith(normPat + "/");',
    replace: "return normTarget === normPat;",
  },
  {
    id: "usage-input-includes-cache-broken",
    file: "src/shared/usage.mjs",
    find: "const billableInput = inputIncludesCache ? Math.max(0, input.value - cacheRead.value) : input.value;",
    replace: "const billableInput = input.value;",
  },
  {
    id: "jobs-invalid-id-traversal-allowed",
    file: "src/jobs.mjs",
    find: 'if (jobId.includes("..") || jobId.includes("/") || jobId.includes("\\\\")) {',
    replace: "if (false) {",
  },
];

function copyRecursive(src, dest) {
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src)) {
      copyRecursive(path.join(src, entry), path.join(dest, entry));
    }
    return;
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

function copyRepo(dest) {
  for (const item of COPY_ITEMS) {
    const src = path.join(REPO_ROOT, item);
    if (!fs.existsSync(src)) continue;
    copyRecursive(src, path.join(dest, item));
  }
}

function runTests(cwd) {
  const testDir = path.join(cwd, "test");
  const testFiles = fs
    .readdirSync(testDir)
    .filter((f) => f.endsWith(".test.mjs"))
    .map((f) => path.join("test", f));
  const res = spawnSync(process.execPath, ["--test", ...testFiles], {
    cwd,
    encoding: "utf8",
    timeout: 60000,
  });
  return res.status === 0;
}

const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), "zcl-mutate-"));
let exitCode = 0;

try {
  copyRepo(workRoot);

  process.stdout.write(`Baseline test run in ${workRoot}...\n`);
  if (!runTests(workRoot)) {
    process.stderr.write("Baseline tests failed; aborting mutation testing.\n");
    exitCode = 1;
  } else {
    let killed = 0;
    const survived = [];

    for (const mutant of MUTANTS) {
      const targetPath = path.join(workRoot, mutant.file);
      const original = fs.readFileSync(targetPath, "utf8");
      if (!original.includes(mutant.find)) {
        process.stderr.write(`[ERROR] Pattern not found for mutant ${mutant.id} in ${mutant.file}\n`);
        exitCode = 1;
        continue;
      }

      const mutated = original.replace(mutant.find, mutant.replace);
      fs.writeFileSync(targetPath, mutated, "utf8");
      const passed = runTests(workRoot);
      fs.writeFileSync(targetPath, original, "utf8");

      if (passed) {
        survived.push(mutant);
        process.stdout.write(`[SURVIVED] ${mutant.id} (${mutant.file})\n`);
      } else {
        killed += 1;
        process.stdout.write(`[KILLED]   ${mutant.id} (${mutant.file})\n`);
      }
    }

    const total = killed + survived.length;
    const score = total === 0 ? 0 : Math.round((killed / total) * 10000) / 100;
    process.stdout.write(
      `\nMutation summary: total=${total} killed=${killed} survived=${survived.length} mutationScore=${score}%\n`
    );
    if (survived.length > 0) {
      process.stdout.write(`Survived mutants: ${survived.map((m) => m.id).join(", ")}\n`);
    }
    if (score < 90) {
      exitCode = 1;
    }
  }
} finally {
  fs.rmSync(workRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
}

process.exitCode = exitCode;
