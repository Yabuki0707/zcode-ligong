import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { parseArgs } from "../src/cli.mjs";
import {
  DEFAULT_CONFIG,
  getLigongPaths,
  loadUserConfig,
  resolveEffectiveConfig,
  writeDefaultConfig,
} from "../src/config.mjs";
import { APP_VERSION, ENV_KEYS, getDefaultLigongDir, getDefaultMainZCodeDataDir } from "../src/constants.mjs";
import { buildEngineEnv, detectStaleBaseUrl } from "../src/env.mjs";
import { createOutputWriter, formatErrorHint } from "../src/format.mjs";
import { acquireLock } from "../src/lock.mjs";
import {
  formatModelString,
  parseModelString,
  readMainDefaultModelSelection,
  readSanitizedProviderSummary,
  resolveBuiltinConfigPath,
  resolveEnginePath,
  resolveMainZCodeFiles,
} from "../src/paths.mjs";
import {
  assertProjectConfigPolicy,
  evaluatePermissionRequest,
  findProjectZCodeConfigs,
  normalizeMode,
} from "../src/policy.mjs";
import { ZCodeAppServerClient } from "../src/protocol.mjs";
import { buildPromptWithHint, resolveRuntimeContext, runPrompt } from "../src/runner.mjs";
import {
  TraceRecorder,
  listTraces,
  readTraceEvents,
  redactSecrets,
  resolveTraceFile,
  summarizeTrace,
} from "../src/trace.mjs";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, "..");
const BIN_PATH = path.join(REPO_ROOT, "bin", "zcode-ligong.mjs");
const MOCK_ENGINE = path.join(TEST_DIR, "mock-app-server.mjs");

function makeTempDir(prefix = "zcl-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeSandboxEnv(root, extra = {}) {
  const ligongHome = path.join(root, "ligong-home");
  const mainHome = path.join(root, "main-home");
  const builtinPath = path.join(root, "zcode-builtin.json");
  const workDir = path.join(root, "workspace");
  fs.mkdirSync(path.join(mainHome, "v2"), { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(builtinPath, JSON.stringify({ providers: {} }), "utf8");
  fs.writeFileSync(
    path.join(mainHome, "v2", "provider_config.json"),
    JSON.stringify({
      config: {
        defaultModelSelection: {
          providerId: "demo",
          modelId: "model-x",
          options: { reasoningLevel: "medium" },
        },
        providerConfigRules: {
          providerRules: {
            demo: {
              label: "Demo Provider",
              kind: "openai",
              baseUrl: "https://proxy.example.com/v1",
              enabled: true,
            },
            disabledOne: {
              name: "Disabled Official",
              protocol: "anthropic",
              options: { baseURL: "https://api.z.ai/v1" },
              enabled: false,
            },
          },
        },
      },
    }),
    "utf8"
  );
  fs.writeFileSync(path.join(mainHome, "v2", "credentials.json"), JSON.stringify({}), "utf8");

  return {
    ligongHome,
    mainHome,
    builtinPath,
    workDir,
    env: {
      PATH: process.env.PATH,
      PATHEXT: process.env.PATHEXT,
      SystemRoot: process.env.SystemRoot,
      TEMP: process.env.TEMP,
      TMP: process.env.TMP,
      HOME: root,
      USERPROFILE: root,
      ZCODE_LIGONG_HOME: ligongHome,
      ZCODE_MAIN_HOME: mainHome,
      ZCODE_LIGONG_ENGINE: MOCK_ENGINE,
      ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: builtinPath,
      ...extra,
    },
  };
}

function makeMemoryStream() {
  let buf = "";
  const stream = new Writable({
    write(chunk, _enc, cb) {
      buf += chunk.toString();
      cb();
    },
  });
  return {
    stream,
    text: () => buf,
  };
}

function makeSecretKey() {
  return ["sk", "1234567890abcdefghij"].join("-");
}

function makeBearerToken() {
  return "Bearer " + ["tok", "ABCDEFGHIJKLMNOPQRST"].join("_");
}

function captureStderr(fn) {
  const orig = process.stderr.write.bind(process.stderr);
  let buf = "";
  process.stderr.write = (chunk) => {
    buf += String(chunk);
    return true;
  };
  try {
    fn();
  } finally {
    process.stderr.write = orig;
  }
  return buf;
}

function runCli(args, env, input) {
  return spawnSync(process.execPath, [BIN_PATH, ...args], {
    env,
    input,
    encoding: "utf8",
    timeout: 15000,
  });
}

function readEventLog(logPath) {
  if (!fs.existsSync(logPath)) return [];
  return fs
    .readFileSync(logPath, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test("constants honor env overrides and trim whitespace", () => {
  assert.equal(getDefaultLigongDir({ ZCODE_LIGONG_HOME: "  /custom/lg  " }), "/custom/lg");
  assert.equal(getDefaultMainZCodeDataDir({ ZCODE_MAIN_HOME: "  /custom/main  " }), "/custom/main");
  assert.equal(getDefaultLigongDir({ ZCODE_LIGONG_HOME: "   " }), path.join(os.homedir(), ".zcode-ligong"));
  assert.equal(getDefaultMainZCodeDataDir({}), path.join(os.homedir(), ".zcode"));
});

test("paths resolve engine, builtin config, and main files", (t) => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const appDir = path.join(root, "ZCodeApp");
  const engineFile = path.join(appDir, "resources", "glm", "zcode.cjs");
  const builtinFile = path.join(appDir, "resources", "config", "provider", "zcode-builtin.json");
  fs.mkdirSync(path.dirname(engineFile), { recursive: true });
  fs.mkdirSync(path.dirname(builtinFile), { recursive: true });
  fs.writeFileSync(engineFile, "", "utf8");
  fs.writeFileSync(builtinFile, "{}", "utf8");

  assert.equal(resolveEnginePath({ engine: path.join(root, "explicit.cjs"), env: {} }), path.join(root, "explicit.cjs"));
  assert.equal(resolveEnginePath({ env: { ZCODE_LIGONG_ENGINE: engineFile } }), path.resolve(engineFile));
  assert.equal(resolveEnginePath({ env: { ZCODE_CJS: engineFile } }), path.resolve(engineFile));
  assert.equal(resolveEnginePath({ env: { ZCODE_APP_DIR: appDir } }), engineFile);
  assert.equal(resolveEnginePath({ env: { ZCODE_APP_DIR: path.join(root, "missing"), LOCALAPPDATA: path.join(root, "none"), ProgramFiles: path.join(root, "none2") } }), null);

  assert.equal(resolveBuiltinConfigPath({ builtinConfig: builtinFile, env: {} }), path.resolve(builtinFile));
  assert.equal(resolveBuiltinConfigPath({ env: { ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: builtinFile } }), path.resolve(builtinFile));
  assert.equal(resolveBuiltinConfigPath({ enginePath: engineFile, env: {} }), path.resolve(builtinFile));
  assert.equal(resolveBuiltinConfigPath({ env: { ZCODE_APP_DIR: appDir } }), builtinFile);

  const mainFiles = resolveMainZCodeFiles({
    ZCODE_MAIN_HOME: path.join(root, "main"),
    ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: path.join(root, "p.json"),
    ZCODE_CREDENTIALS_FILE: path.join(root, "c.json"),
  });
  assert.equal(mainFiles.personalProviderConfig, path.join(root, "p.json"));
  assert.equal(mainFiles.credentialsFile, path.join(root, "c.json"));
  assert.equal(mainFiles.settingFile, path.join(root, "main", "v2", "setting.json"));
  assert.equal(mainFiles.mainSessionDb, path.join(root, "main", "cli", "db", "db.sqlite"));
});

test("paths readMainDefaultModelSelection and readSanitizedProviderSummary handle edge cases", (t) => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  assert.equal(readMainDefaultModelSelection(path.join(root, "nope.json")), null);

  const settingFile = path.join(root, "setting.json");
  fs.writeFileSync(settingFile, "{bad", "utf8");
  assert.equal(readMainDefaultModelSelection(settingFile), null);

  fs.writeFileSync(settingFile, JSON.stringify({ currentModelSelection: { providerId: "p1", modelId: "m1" } }), "utf8");
  assert.deepEqual(readMainDefaultModelSelection(settingFile), { providerId: "p1", modelId: "m1" });

  fs.writeFileSync(
    settingFile,
    JSON.stringify({
      currentModelSelection: { providerId: "p1", modelId: "m1", options: { reasoningLevel: "high" } },
    }),
    "utf8"
  );
  assert.deepEqual(readMainDefaultModelSelection(settingFile), {
    providerId: "p1",
    modelId: "m1",
    options: { reasoningLevel: "high" },
  });

  const missingSummary = readSanitizedProviderSummary(path.join(root, "missing.json"));
  assert.deepEqual(missingSummary, { exists: false, providers: [] });

  const badSummaryFile = path.join(root, "bad-provider.json");
  fs.writeFileSync(badSummaryFile, "{oops", "utf8");
  const badSummary = readSanitizedProviderSummary(badSummaryFile);
  assert.equal(badSummary.exists, true);
  assert.equal(typeof badSummary.error, "string");
  assert.deepEqual(badSummary.providers, []);

  const sandbox = makeSandboxEnv(root);
  const summary = readSanitizedProviderSummary(path.join(sandbox.mainHome, "v2", "provider_config.json"));
  assert.equal(summary.exists, true);
  assert.equal(summary.providers.length, 2);
  assert.deepEqual(summary.providers[0], {
    id: "demo",
    label: "Demo Provider",
    kind: "openai",
    baseUrl: "https://proxy.example.com/v1",
    enabled: true,
  });
  assert.deepEqual(summary.providers[1], {
    id: "disabledOne",
    label: "Disabled Official",
    kind: "anthropic",
    baseUrl: "https://api.z.ai/v1",
    enabled: false,
  });
});

test("paths formatModelString and parseModelString", () => {
  assert.equal(formatModelString(null), null);
  assert.equal(formatModelString({ providerId: "p", modelId: "m" }), "p/m");
  assert.equal(formatModelString({ providerId: "p", modelId: "m", options: { reasoningLevel: "max" } }), "p/m#max");

  assert.equal(parseModelString("", "low"), null);
  assert.equal(parseModelString(null, "low"), null);
  assert.deepEqual(parseModelString("p/m"), { providerId: "p", modelId: "m" });
  assert.deepEqual(parseModelString("p/m", "low"), {
    providerId: "p",
    modelId: "m",
    options: { reasoningLevel: "low" },
  });
  assert.deepEqual(parseModelString("p/m#high", "low"), {
    providerId: "p",
    modelId: "m",
    options: { reasoningLevel: "high" },
  });
  assert.deepEqual(parseModelString("p/org/model#medium"), {
    providerId: "p",
    modelId: "org/model",
    options: { reasoningLevel: "medium" },
  });

  assert.throws(() => parseModelString("noslash"), /Invalid model spec/);
  assert.throws(() => parseModelString("/nomodel"), /Invalid model spec/);
  assert.throws(() => parseModelString("noprov/"), /Invalid model spec/);
});

test("config load, write, paths, precedence, profiles, and list merging", (t) => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const paths = getLigongPaths({ ZCODE_LIGONG_HOME: root });
  assert.equal(paths.configFile, path.join(root, "config.json"));
  assert.equal(paths.dbFile, path.join(root, "db", "db.sqlite"));
  assert.equal(paths.tracesDir, path.join(root, "traces"));
  assert.equal(paths.lockFile, path.join(root, "run.lock"));

  assert.deepEqual(loadUserConfig(path.join(root, "absent.json")), {});

  const arrayConfig = path.join(root, "array.json");
  fs.writeFileSync(arrayConfig, "[]", "utf8");
  assert.throws(() => loadUserConfig(arrayConfig), /Invalid config file/);

  const wrote1 = writeDefaultConfig(paths.configFile);
  assert.equal(wrote1.created, true);
  assert.deepEqual(loadUserConfig(paths.configFile), DEFAULT_CONFIG);
  const wrote2 = writeDefaultConfig(paths.configFile);
  assert.equal(wrote2.created, false);
  fs.writeFileSync(paths.configFile, JSON.stringify({ mode: "build" }), "utf8");
  const wrote3 = writeDefaultConfig(paths.configFile, { force: true });
  assert.equal(wrote3.created, true);
  assert.equal(loadUserConfig(paths.configFile).mode, "plan");

  fs.writeFileSync(
    paths.configFile,
    JSON.stringify({
      mode: "edit",
      output: "json",
      timeoutSec: 120,
      shareDb: true,
      lock: false,
      trustProjectConfig: true,
      allowTools: ["Read", "Grep"],
      denyTools: ["WebFetch"],
      denyCommandPatterns: ["rm -rf"],
      defaultProfile: "custom",
      profiles: {
        custom: {
          mode: "build",
          timeoutSec: 60,
          allowTools: ["Grep", "Bash"],
          denyTools: ["WebSearch", "WebFetch"],
          denyCommandPatterns: ["git push --force"],
          systemHint: "Custom hint",
        },
      },
    }),
    "utf8"
  );

  const fromProfile = resolveEffectiveConfig({ env: { ZCODE_LIGONG_HOME: root } });
  assert.equal(fromProfile.profileName, "custom");
  assert.equal(fromProfile.mode, "build");
  assert.equal(fromProfile.timeoutSec, 60);
  assert.equal(fromProfile.output, "json");
  assert.equal(fromProfile.shareDb, true);
  assert.equal(fromProfile.lock, false);
  assert.equal(fromProfile.trustProjectConfig, true);
  assert.equal(fromProfile.systemHint, "Custom hint");
  assert.deepEqual(fromProfile.allowTools, ["Grep", "Bash"]);
  assert.deepEqual(fromProfile.denyTools, ["WebFetch", "WebSearch"]);
  assert.deepEqual(fromProfile.denyCommandPatterns, ["rm -rf", "git push --force"]);

  const fromEnv = resolveEffectiveConfig({
    env: {
      ZCODE_LIGONG_HOME: root,
      ZCODE_LIGONG_MODE: "guarded",
      ZCODE_LIGONG_TIMEOUT: "45",
      ZCODE_LIGONG_SHARE_DB: "false",
      ZCODE_LIGONG_LOCK: "yes",
      ZCODE_LIGONG_TRUST_PROJECT_CONFIG: "0",
      ZCODE_LIGONG_OUTPUT: "jsonl",
    },
  });
  assert.equal(fromEnv.mode, "guarded");
  assert.equal(fromEnv.timeoutSec, 45);
  assert.equal(fromEnv.shareDb, false);
  assert.equal(fromEnv.lock, true);
  assert.equal(fromEnv.trustProjectConfig, false);
  assert.equal(fromEnv.output, "jsonl");

  assert.throws(
    () =>
      resolveEffectiveConfig({
        env: {
          ZCODE_LIGONG_HOME: root,
          ZCODE_LIGONG_TIMEOUT: "-5",
        },
      }),
    /ZCODE_LIGONG_TIMEOUT/
  );

  const invalidEnv = resolveEffectiveConfig({
    env: {
      ZCODE_LIGONG_HOME: root,
      ZCODE_LIGONG_SHARE_DB: "maybe",
      ZCODE_LIGONG_LOCK: "notabool",
    },
  });
  assert.equal(invalidEnv.timeoutSec, 60);
  assert.equal(invalidEnv.shareDb, true);
  assert.equal(invalidEnv.lock, false);

  const fromCli = resolveEffectiveConfig({
    cli: {
      mode: "yolo",
      timeout: 10,
      shareDb: false,
      lock: true,
      allowTools: ["Read", " Read "],
      denyTools: ["Edit"],
      denyCommandPatterns: ["sudo"],
    },
    env: {
      ZCODE_LIGONG_HOME: root,
      ZCODE_LIGONG_MODE: "guarded",
      ZCODE_LIGONG_TIMEOUT: "99",
    },
  });
  assert.equal(fromCli.mode, "yolo");
  assert.equal(fromCli.timeoutSec, 10);
  assert.equal(fromCli.shareDb, false);
  assert.equal(fromCli.lock, true);
  assert.deepEqual(fromCli.allowTools, ["Read"]);
  assert.deepEqual(fromCli.denyTools, ["WebFetch", "WebSearch", "Edit"]);
  assert.deepEqual(fromCli.denyCommandPatterns, ["rm -rf", "git push --force", "sudo"]);

  assert.throws(
    () => resolveEffectiveConfig({ cli: { profile: "nonexistent" }, env: { ZCODE_LIGONG_HOME: root } }),
    /Unknown profile/
  );
});

test("env detectStaleBaseUrl and buildEngineEnv isolate DB and strip stale base URL", (t) => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const providerSummary = {
    providers: [
      { enabled: true, baseUrl: "https://open.bigmodel.cn/api/paas/v4" },
      { enabled: false, baseUrl: "https://api.z.ai/v1" },
    ],
  };

  assert.equal(detectStaleBaseUrl({}, providerSummary), null);
  assert.deepEqual(detectStaleBaseUrl({ ZCODE_BASE_URL: "not-a-url" }, providerSummary), {
    value: "not-a-url",
    reason: "invalid_url",
  });
  assert.equal(detectStaleBaseUrl({ ZCODE_BASE_URL: "https://open.bigmodel.cn/v1" }, providerSummary), null);
  assert.deepEqual(detectStaleBaseUrl({ ZCODE_BASE_URL: "https://api.z.ai/v1" }, providerSummary), {
    value: "https://api.z.ai/v1",
    host: "api.z.ai",
    reason: "stale_official_endpoint",
  });
  assert.deepEqual(detectStaleBaseUrl({ ZCODE_BASE_URL: "https://zcode.z.ai" }, providerSummary), {
    value: "https://zcode.z.ai",
    host: "zcode.z.ai",
    reason: "stale_official_endpoint",
  });
  assert.equal(detectStaleBaseUrl({ ZCODE_BASE_URL: "https://my-proxy.local/v1" }, providerSummary), null);

  const ligongPaths = getLigongPaths({ ZCODE_LIGONG_HOME: path.join(root, "lg") });
  const baseEnv = {
    KEEP: "1",
    [ENV_KEYS.BASE_URL]: "https://zcode.z.ai",
    [ENV_KEYS.SESSION_DB_PATH]: "/old/db.sqlite",
  };
  const isolated = buildEngineEnv({
    baseEnv,
    builtinConfigPath: "/b/zcode-builtin.json",
    mainFiles: {
      personalProviderConfig: "/m/provider_config.json",
      credentialsFile: "/m/credentials.json",
    },
    ligongPaths,
    shareDb: false,
    providerSummary,
  });

  assert.equal(baseEnv[ENV_KEYS.BASE_URL], "https://zcode.z.ai");
  assert.equal(isolated.env[ENV_KEYS.BUILTIN_CONFIG], "/b/zcode-builtin.json");
  assert.equal(isolated.env[ENV_KEYS.BUILTIN_BUNDLED_CONFIG], "/b/zcode-builtin.json");
  assert.equal(isolated.env[ENV_KEYS.PERSONAL_CONFIG], "/m/provider_config.json");
  assert.equal(isolated.env[ENV_KEYS.CREDENTIALS_FILE], "/m/credentials.json");
  assert.equal(isolated.env[ENV_KEYS.DATA_BASE_DIR], ligongPaths.root);
  assert.equal(isolated.env[ENV_KEYS.SESSION_DB_PATH], ligongPaths.dbFile);
  assert.equal(fs.existsSync(path.dirname(ligongPaths.dbFile)), true);
  assert.equal(isolated.env[ENV_KEYS.BASE_URL], undefined);
  assert.equal(isolated.warnings.length, 1);
  assert.match(isolated.warnings[0], /stale_official_endpoint/);

  const shared = buildEngineEnv({
    baseEnv: {
      [ENV_KEYS.SESSION_DB_PATH]: "/inherited/db.sqlite",
      [ENV_KEYS.BASE_URL]: "https://my-proxy.local/v1",
    },
    builtinConfigPath: "/b/zcode-builtin.json",
    mainFiles: {},
    ligongPaths,
    shareDb: true,
    providerSummary,
  });
  assert.equal(shared.env[ENV_KEYS.SESSION_DB_PATH], undefined);
  assert.equal(shared.env[ENV_KEYS.BASE_URL], "https://my-proxy.local/v1");
  assert.equal(shared.warnings.length, 0);
});

test("policy project config detection stops at .git and fails closed", (t) => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const outerCfg = path.join(root, "zcode.json");
  fs.writeFileSync(outerCfg, "{}", "utf8");

  const repo = path.join(root, "repo");
  const sub = path.join(repo, "a", "b");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  fs.mkdirSync(sub, { recursive: true });

  assert.deepEqual(findProjectZCodeConfigs(sub), [outerCfg]);
  assert.throws(
    () => assertProjectConfigPolicy({ cwd: sub }),
    (err) => err.code === "PROJECT_CONFIG_REFUSED" && err.details.files.includes(outerCfg)
  );

  const innerCfg = path.join(repo, ".zcode", "config.json");
  fs.mkdirSync(path.dirname(innerCfg), { recursive: true });
  fs.writeFileSync(innerCfg, "{}", "utf8");
  assert.deepEqual(findProjectZCodeConfigs(sub), [innerCfg, outerCfg]);

  assert.throws(
    () => assertProjectConfigPolicy({ cwd: sub }),
    (err) => err.code === "PROJECT_CONFIG_REFUSED" && err.details.files.includes(innerCfg)
  );
  assert.deepEqual(assertProjectConfigPolicy({ cwd: sub, trustProjectConfig: true }), {
    checked: false,
    found: [],
  });

  const repoRootCfg = path.join(repo, "zcode.json");
  fs.writeFileSync(repoRootCfg, "{}", "utf8");
  assert.deepEqual(findProjectZCodeConfigs(repo), [repoRootCfg, innerCfg, outerCfg]);
});

test("policy normalizeMode and evaluatePermissionRequest cover all rules", () => {
  assert.equal(normalizeMode(undefined), "plan");
  assert.equal(normalizeMode("  YOLO "), "yolo");
  assert.throws(() => normalizeMode("invalid"), /Invalid mode/);

  assert.equal(
    evaluatePermissionRequest({
      mode: "yolo",
      allowTools: ["Bash"],
      denyTools: ["bash"],
      request: { toolName: "Bash" },
    }).allow,
    false
  );

  assert.equal(
    evaluatePermissionRequest({
      mode: "yolo",
      denyCommandPatterns: ["rm\\s+-rf"],
      request: { toolName: "Bash", input: { command: "rm -rf /tmp/x" } },
    }).allow,
    false
  );
  assert.equal(
    evaluatePermissionRequest({
      mode: "yolo",
      denyCommandPatterns: ["[invalid-regex"],
      request: { tool: "shell", input: { cmd: "run [invalid-regex now" } },
    }).allow,
    false
  );
  assert.equal(
    evaluatePermissionRequest({
      mode: "yolo",
      denyCommandPatterns: ["secret"],
      request: { name: "Read", input: { path: "secret.txt" } },
    }).allow,
    true
  );

  assert.equal(
    evaluatePermissionRequest({
      mode: "build",
      allowTools: ["Read"],
      request: { toolName: "Bash" },
    }).allow,
    false
  );
  assert.equal(
    evaluatePermissionRequest({
      mode: "plan",
      allowTools: ["Bash"],
      request: { toolName: "Bash" },
    }).allow,
    false
  );

  for (const toolName of ["Read", "Glob", "Grep", "TodoRead", "WebSearch", "WebFetch", "Skill", "ToolSearch"]) {
    assert.equal(evaluatePermissionRequest({ mode: "plan", request: { toolName } }).allow, true);
  }
  for (const toolName of ["Edit", "Write", "Bash", "UnknownTool", ""]) {
    assert.equal(evaluatePermissionRequest({ mode: "plan", request: { toolName } }).allow, false);
  }

  for (const toolName of ["Read", "Edit", "Write", "Glob", "Grep", "TodoRead", "TodoWrite", "Skill", "ToolSearch"]) {
    assert.equal(evaluatePermissionRequest({ mode: "edit", request: { toolName } }).allow, true);
  }
  for (const toolName of ["Bash", "UnknownTool"]) {
    assert.equal(evaluatePermissionRequest({ mode: "edit", request: { toolName } }).allow, false);
  }

  assert.equal(evaluatePermissionRequest({ mode: "guarded", request: { toolName: "Read" } }).allow, false);
  assert.equal(evaluatePermissionRequest({ mode: "build", request: { toolName: "Bash" } }).allow, true);
  assert.equal(evaluatePermissionRequest({ mode: "yolo", request: { toolName: "Bash" } }).allow, true);
});

test("lock acquires, releases, reclaims stale locks, and times out on live locks", async (t) => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const lockFile = path.join(root, "nested", "run.lock");
  const handle = await acquireLock(lockFile);
  assert.equal(fs.existsSync(lockFile), true);
  const meta = JSON.parse(fs.readFileSync(lockFile, "utf8"));
  assert.equal(meta.pid, process.pid);

  await assert.rejects(
    () => acquireLock(lockFile, { waitMs: 80, pollMs: 20 }),
    (err) => err.code === "LOCK_TIMEOUT"
  );

  handle.release();
  assert.equal(fs.existsSync(lockFile), false);
  handle.release();

  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, startedAt: "x" }), "utf8");
  const otherHandle = await acquireLock(lockFile, { waitMs: 200, pollMs: 20, staleMs: -1 });
  otherHandle.release();
  assert.equal(fs.existsSync(lockFile), false);

  fs.writeFileSync(lockFile, JSON.stringify({ pid: 99999999, startedAt: "x" }), "utf8");
  const deadPidHandle = await acquireLock(lockFile, { waitMs: 200, pollMs: 20 });
  assert.equal(JSON.parse(fs.readFileSync(lockFile, "utf8")).pid, process.pid);
  deadPidHandle.release();

  fs.writeFileSync(lockFile, "{corrupt", "utf8");
  const oldTime = new Date(Date.now() - 10000);
  fs.utimesSync(lockFile, oldTime, oldTime);
  const corruptHandle = await acquireLock(lockFile, { waitMs: 200, pollMs: 20 });
  corruptHandle.release();
});

test("trace redacts secrets, records, lists, resolves, reads, and summarizes", async (t) => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const secretKey = makeSecretKey();
  const bearer = makeBearerToken();
  const redacted = redactSecrets({
    apiKey: "plain",
    nested: {
      authorization: bearer,
      secret: "top-secret",
      text: `key=${secretKey} ${bearer} password=mysecretpassword api_key=abc123456`,
      arr: [secretKey, 42, null, true],
      safe: "hello world",
    },
  });
  assert.equal(redacted.apiKey, "[REDACTED]");
  assert.equal(redacted.nested.authorization, "[REDACTED]");
  assert.equal(redacted.nested.secret, "[REDACTED]");
  assert.equal(redacted.nested.text.includes(secretKey), false);
  assert.equal(redacted.nested.text.includes("ABCDEFGHIJKLMNOPQRST"), false);
  assert.equal(redacted.nested.text.includes("mysecretpassword"), false);
  assert.equal(redacted.nested.text.includes("abc123456"), false);
  assert.equal(redacted.nested.text.includes("[REDACTED_KEY]"), true);
  assert.equal(redacted.nested.text.includes("Bearer [REDACTED_TOKEN]"), true);
  assert.equal(redacted.nested.arr[0], "[REDACTED_KEY]");
  assert.equal(redacted.nested.arr[1], 42);
  assert.equal(redacted.nested.safe, "hello world");

  const tracesDir = path.join(root, "traces");
  assert.deepEqual(listTraces(tracesDir), []);
  assert.equal(resolveTraceFile(tracesDir, "abc"), null);

  const rec1 = new TraceRecorder(tracesDir, "sess-alpha-001");
  rec1.record({
    type: "session",
    sessionId: "sess-alpha-001",
    mode: "plan",
    model: "demo/m1#high",
    profile: "reviewer",
    cwd: root,
    isolatedDb: true,
    prompt: `Check ${secretKey}`,
  });
  rec1.record({ type: "thinking", delta: "First " });
  rec1.record({ type: "thinking", text: "second" });
  rec1.record({ type: "tool_start", callId: "c1", name: "Read", input: { path: "a.txt" } });
  rec1.record({ type: "tool_end", callId: "c1", name: "Read", output: "ok", status: "completed", durationMs: 12 });
  rec1.record({ type: "tool_start", callId: "c2", name: "Grep", input: { q: "x" } });
  rec1.record({ type: "tool_end", name: "Grep", output: "hit", status: "completed", durationMs: 5 });
  rec1.record({ type: "tool_end", callId: "orphan", name: "Stat", output: "done", status: "error", durationMs: 3 });
  rec1.record({ type: "permission", toolName: "Bash", decision: "deny", reason: "blocked" });
  rec1.record({ type: "text_delta", delta: "Hello " });
  rec1.record({ type: "text_delta", delta: "world" });
  rec1.record({ type: "turn_end", stopReason: "success", usage: { inputTokens: 10 }, durationMs: 50 });
  await rec1.close();
  await rec1.close();

  const rec2 = new TraceRecorder(tracesDir, "sess-beta-002");
  rec2.record({ type: "session", sessionId: "sess-beta-002", mode: "build", prompt: "fail test" });
  rec2.record({ type: "error", code: "BOOM", message: "boom" });
  await rec2.close();

  const raw1 = fs.readFileSync(rec1.filePath, "utf8");
  assert.equal(raw1.includes(secretKey), false);
  assert.equal(raw1.includes("[REDACTED_KEY]"), true);

  fs.appendFileSync(rec1.filePath, "{truncated line\n\n", "utf8");
  const events1 = readTraceEvents(rec1.filePath);
  const summary1 = summarizeTrace(events1);
  assert.equal(summary1.sessionId, "sess-alpha-001");
  assert.equal(summary1.reasoning, "First second");
  assert.equal(summary1.response, "Hello world");
  assert.equal(summary1.toolCalls.length, 3);
  assert.equal(summary1.toolCalls[0].output, "ok");
  assert.equal(summary1.toolCalls[1].output, "hit");
  assert.equal(summary1.toolCalls[2].status, "error");
  assert.equal(summary1.permissionDecisions.length, 1);
  assert.equal(summary1.stopReason, "success");
  assert.equal(summary1.isolatedDb, true);

  const fallbackSummary = summarizeTrace([
    { type: "turn_end", reasoning: "end-reason", response: "end-resp" },
  ]);
  assert.equal(fallbackSummary.reasoning, "end-reason");
  assert.equal(fallbackSummary.response, "end-resp");
  assert.equal(summarizeTrace([{ type: "error" }]).stopReason, "error");
  assert.equal(summarizeTrace([]).stopReason, "incomplete");

  assert.throws(() => resolveTraceFile(tracesDir, rec1.filePath), (err) => err.code === "INVALID_SESSION_ID");
  assert.throws(() => resolveTraceFile(tracesDir, "../outside"), (err) => err.code === "INVALID_SESSION_ID");
  assert.equal(resolveTraceFile(tracesDir, "sess-alpha-001"), rec1.filePath);
  assert.equal(resolveTraceFile(tracesDir, "sess-alpha"), rec1.filePath);
  assert.equal(resolveTraceFile(tracesDir, "no-such"), null);

  const olderTime = new Date(Date.now() - 5000);
  fs.utimesSync(rec1.filePath, olderTime, olderTime);
  const items = listTraces(tracesDir);
  assert.equal(items.length, 2);
  assert.equal(items[0].sessionId, "sess-beta-002");
  assert.equal(items[0].status, "error");
  assert.equal(items[1].sessionId, "sess-alpha-001");
  assert.equal(items[1].status, "success");
  assert.equal(items[1].toolCount, 2);
  assert.equal(items[1].thinkingChars, 12);
});

test("format output writer and error hints", () => {
  const jsonlOut = makeMemoryStream();
  const jsonlWriter = createOutputWriter({ output: "jsonl", stream: jsonlOut.stream });
  jsonlWriter.onEvent({ type: "thinking", delta: "t" });
  jsonlWriter.writeFinal({ ok: true, response: "ignored" });
  assert.equal(jsonlOut.text(), '{"type":"thinking","delta":"t"}\n');

  const jsonOut = makeMemoryStream();
  const jsonWriter = createOutputWriter({ output: "json", stream: jsonOut.stream });
  jsonWriter.onEvent({ type: "thinking", delta: "t" });
  jsonWriter.writeFinal({ ok: true, response: "hi" });
  assert.deepEqual(JSON.parse(jsonOut.text()), { ok: true, response: "hi" });

  const textOut = makeMemoryStream();
  const stderrThink = captureStderr(() => {
    const textWriter = createOutputWriter({ output: "text", showThinking: true, stream: textOut.stream });
    textWriter.onEvent({ type: "thinking", delta: "idea" });
    textWriter.writeFinal({ ok: true, response: "answer" });
    textWriter.writeFinal({ ok: true, response: "already\n" });
  });
  assert.equal(stderrThink, "idea");
  assert.equal(textOut.text(), "answer\nalready\n");

  const stderrFail = captureStderr(() => {
    const w = createOutputWriter({ output: "text", stream: textOut.stream });
    w.writeFinal({ ok: false, error: { code: "E1", message: "bad", hint: "fix it" } });
  });
  assert.match(stderrFail, /\[E1\] bad/);
  assert.match(stderrFail, /Hint: fix it/);

  assert.match(formatErrorHint({ message: "Reasoning level is required" }), /--reasoning/);
  assert.match(formatErrorHint({ message: "Built-in Provider Config missing" }), /--builtin-config/);
  assert.match(formatErrorHint({ message: "1113 余额不足" }), /insufficient quota/);
  assert.match(formatErrorHint({ code: "PROJECT_CONFIG_REFUSED" }), /--trust-project-config/);
  assert.equal(formatErrorHint({ message: "other error" }), null);
});

test("protocol client handles normal turn, resume, permission, user input, fail, and timeout", async (t) => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const eventLog = path.join(root, "mock.log");
  const events = [];
  const client = new ZCodeAppServerClient({
    enginePath: MOCK_ENGINE,
    cwd: root,
    env: { ...process.env, MOCK_EVENT_LOG: eventLog },
    mode: "plan",
    denyTools: ["Bash"],
    nativeSearchEnhancementsEnabled: true,
    onEvent: (ev) => events.push(ev),
  });

  client.start();
  try {
    await client.waitForStorageReady(5000);
    const created = await client.createSession({
      workspacePath: root,
      mode: "plan",
      model: { providerId: "demo", modelId: "m1", options: { reasoningLevel: "high" } },
    });
    await client.subscribe(created.sessionId);
    const normal = await client.sendTurn({
      sessionId: created.sessionId,
      content: "hello",
      modelSelection: { providerId: "demo", modelId: "m1", options: { reasoningLevel: "high" } },
      timeoutMs: 5000,
    });
    assert.equal(normal.ok, true);
    assert.equal(normal.reasoning, "Thinking step 1. Thinking step 2.");
    assert.match(normal.response, /^Mock reply: /);
    assert.equal(normal.usage.inputTokens, 20);
    assert.equal(normal.turnDurationMs, 42);
    assert.equal(events.some((e) => e.type === "tool_start" && e.name === "Read"), true);
    assert.equal(events.some((e) => e.type === "tool_end" && e.name === "Read"), true);

    const deniedPerm = await client.sendTurn({
      sessionId: created.sessionId,
      content: "[permission:Bash:echo hi]",
      timeoutMs: 5000,
    });
    assert.equal(deniedPerm.ok, true);
    assert.match(deniedPerm.response, /permission_decision=deny/);

    const allowedPerm = await client.sendTurn({
      sessionId: created.sessionId,
      content: "[permission:Read:README.md]",
      timeoutMs: 5000,
    });
    assert.equal(allowedPerm.ok, true);
    assert.match(allowedPerm.response, /permission_decision=allow/);

    const userInput = await client.sendTurn({
      sessionId: created.sessionId,
      content: "[user-input]",
      timeoutMs: 5000,
    });
    assert.equal(userInput.ok, true);
    assert.match(userInput.response, /user_input_action=cancel has_cancelled=false/);

    const resumed = await client.resumeSession({ sessionId: "existing-99", workspacePath: root });
    assert.equal(resumed.sessionId, "existing-99");
    await client.subscribe(resumed.sessionId);
    const resumedTurn = await client.sendTurn({ sessionId: resumed.sessionId, content: "hi again", timeoutMs: 5000 });
    assert.equal(resumedTurn.ok, true);
    assert.match(resumedTurn.response, /"resumed":true/);

    const failed = await client.sendTurn({ sessionId: created.sessionId, content: "[fail-1113]", timeoutMs: 5000 });
    assert.equal(failed.ok, false);
    assert.equal(failed.error.code, "1113");

    const timedOut = await client.sendTurn({ sessionId: created.sessionId, content: "[timeout]", timeoutMs: 250 });
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.error.code, "TURN_TIMEOUT");

    await assert.rejects(
      () => client.call("slow-rpc", {}, { timeoutMs: 80 }),
      (err) => err.code === "RPC_TIMEOUT"
    );

    await client.closeSession(created.sessionId);
    await client.closeSession(resumed.sessionId);
  } finally {
    await client.stop();
  }

  const logged = readEventLog(eventLog);
  assert.equal(logged.some((e) => e.type === "session_stop"), true);
  assert.equal(logged.some((e) => e.type === "session_close"), true);
  const createEv = logged.find((e) => e.type === "session_create");
  assert.equal(createEv.runtimePreferences.nativeSearchEnhancementsEnabled, true);
  assert.deepEqual(createEv.params.toolDenylist, ["Bash"]);

  const badClient = new ZCodeAppServerClient({
    enginePath: MOCK_ENGINE,
    cwd: root,
    env: { ...process.env, MOCK_NO_STORAGE_READY: "1" },
  });
  badClient.start();
  try {
    await assert.rejects(
      () => badClient.waitForStorageReady(120),
      (err) => err.code === "STARTUP_TIMEOUT"
    );
  } finally {
    await badClient.stop();
  }

  const exitClient = new ZCodeAppServerClient({
    enginePath: MOCK_ENGINE,
    cwd: root,
    env: { ...process.env, MOCK_EXIT_IMMEDIATELY: "3" },
  });
  exitClient.start();
  try {
    await assert.rejects(
      () => exitClient.waitForStorageReady(2000),
      (err) => err.code === "ENGINE_EXIT"
    );
  } finally {
    await exitClient.stop();
  }
});

test("runner covers isolated env, stale baseUrl, project policy, errors, resume, and outputs", async (t) => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }));

  const sandbox = makeSandboxEnv(root, { ZCODE_BASE_URL: "https://zcode.z.ai" });

  assert.equal(buildPromptWithHint("hi", null), "hi");
  assert.equal(buildPromptWithHint("hi", "sys"), "sys\n\n---\n\nhi");

  const ctx = resolveRuntimeContext({ cli: { reasoning: "high" }, env: sandbox.env });
  assert.equal(ctx.modelSelection.providerId, "demo");
  assert.equal(ctx.modelSelection.modelId, "model-x");
  assert.equal(ctx.modelSelection.options.reasoningLevel, "high");

  const missingEngineOut = makeMemoryStream();
  const missingEngine = await runPrompt({
    prompt: "hello",
    cwd: sandbox.workDir,
    cli: { engine: path.join(root, "no-engine.cjs"), output: "json" },
    env: sandbox.env,
    stream: missingEngineOut.stream,
  });
  assert.equal(missingEngine.exitCode, 2);
  assert.equal(missingEngine.result.error.code, "ENGINE_NOT_FOUND");

  const missingBuiltinOut = makeMemoryStream();
  const missingBuiltin = await runPrompt({
    prompt: "hello",
    cwd: sandbox.workDir,
    cli: { builtinConfig: path.join(root, "no-builtin.json"), output: "json" },
    env: sandbox.env,
    stream: missingBuiltinOut.stream,
  });
  assert.equal(missingBuiltin.exitCode, 2);
  assert.equal(missingBuiltin.result.error.code, "BUILTIN_CONFIG_NOT_FOUND");

  const guardedRepo = path.join(root, "guarded-repo");
  fs.mkdirSync(guardedRepo, { recursive: true });
  fs.writeFileSync(path.join(guardedRepo, "zcode.json"), "{}", "utf8");
  const refused = await runPrompt({
    prompt: "hello",
    cwd: guardedRepo,
    cli: { output: "json" },
    env: sandbox.env,
    stream: makeMemoryStream().stream,
  });
  assert.equal(refused.exitCode, 2);
  assert.equal(refused.result.error.code, "PROJECT_CONFIG_REFUSED");

  const trusted = await runPrompt({
    prompt: "hello",
    cwd: guardedRepo,
    cli: { output: "json", trustProjectConfig: true },
    env: sandbox.env,
    stream: makeMemoryStream().stream,
  });
  assert.equal(trusted.exitCode, 0);

  const jsonlStream = makeMemoryStream();
  const okRun = await runPrompt({
    prompt: "say hi",
    cwd: sandbox.workDir,
    cli: { output: "jsonl", mode: "plan" },
    env: sandbox.env,
    stream: jsonlStream.stream,
  });
  assert.equal(okRun.exitCode, 0);
  const parsedEvents = jsonlStream
    .text()
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  assert.equal(parsedEvents[0].type, "session");
  assert.equal(parsedEvents[0].isolatedDb, true);
  assert.equal(parsedEvents[0].warnings.length, 1);
  assert.match(parsedEvents[0].warnings[0], /ZCODE_BASE_URL/);
  assert.equal(parsedEvents.some((e) => e.type === "thinking"), true);
  assert.equal(parsedEvents.some((e) => e.type === "tool_start"), true);
  assert.equal(parsedEvents.some((e) => e.type === "tool_end"), true);
  assert.equal(parsedEvents.at(-1).type, "turn_end");

  const replyJson = JSON.parse(okRun.result.response.replace(/^Mock reply: /, ""));
  assert.equal(replyJson.env.sessionDbPath, path.join(sandbox.ligongHome, "db", "db.sqlite"));
  assert.equal(replyJson.env.dataBaseDir, sandbox.ligongHome);
  assert.equal(replyJson.env.baseUrl, null);
  assert.equal(fs.existsSync(path.join(sandbox.ligongHome, "run.lock")), false);
  assert.equal(fs.existsSync(okRun.result.traceFile), true);

  const sharedRun = await runPrompt({
    prompt: "share db",
    cwd: sandbox.workDir,
    cli: { output: "json", shareDb: true },
    env: { ...sandbox.env, ZCODE_SESSION_DB_PATH: "/inherited/main.sqlite" },
    stream: makeMemoryStream().stream,
  });
  assert.equal(sharedRun.exitCode, 0);
  const sharedTraceEvents = readTraceEvents(sharedRun.result.traceFile);
  assert.equal(sharedTraceEvents.find((e) => e.type === "session").isolatedDb, false);
  const sharedPayload = JSON.parse(sharedRun.result.response.replace(/^Mock reply: /, ""));
  assert.equal(sharedPayload.env.sessionDbPath, null);

  const resumedRun = await runPrompt({
    prompt: "resume check",
    cwd: sandbox.workDir,
    resume: "resumed-session-42",
    cli: { output: "json" },
    env: sandbox.env,
    stream: makeMemoryStream().stream,
  });
  assert.equal(resumedRun.exitCode, 0);
  assert.equal(resumedRun.result.sessionId, "resumed-session-42");
  const resumedPayload = JSON.parse(resumedRun.result.response.replace(/^Mock reply: /, ""));
  assert.equal(resumedPayload.resumed, true);

  const permRun = await runPrompt({
    prompt: "[permission:Bash:echo hi]",
    cwd: sandbox.workDir,
    cli: { output: "json", mode: "plan" },
    env: sandbox.env,
    stream: makeMemoryStream().stream,
  });
  assert.equal(permRun.exitCode, 0);
  assert.equal(permRun.result.permissionDecisions.length, 1);
  assert.equal(permRun.result.permissionDecisions[0].decision, "deny");

  const failReasoning = await runPrompt({
    prompt: "[fail-reasoning]",
    cwd: sandbox.workDir,
    cli: { output: "json" },
    env: sandbox.env,
    stream: makeMemoryStream().stream,
  });
  assert.equal(failReasoning.exitCode, 1);
  assert.match(failReasoning.result.error.hint, /--reasoning/);

  const fail1113 = await runPrompt({
    prompt: "[fail-1113]",
    cwd: sandbox.workDir,
    cli: { output: "json" },
    env: sandbox.env,
    stream: makeMemoryStream().stream,
  });
  assert.equal(fail1113.exitCode, 1);
  assert.match(fail1113.result.error.hint, /insufficient quota/);

  const timeoutRun = await runPrompt({
    prompt: "[timeout]",
    cwd: sandbox.workDir,
    cli: { output: "json", timeout: 0.2 },
    env: sandbox.env,
    stream: makeMemoryStream().stream,
  });
  assert.equal(timeoutRun.exitCode, 1);
  assert.equal(timeoutRun.result.error.code, "TURN_TIMEOUT");
});

test("cli parseArgs and end-to-end subcommands", (t) => {
  const parsed = parseArgs([
    "run",
    "--prompt=hello",
    "--cwd",
    "/tmp",
    "--mode",
    "build",
    "--model",
    "p/m#low",
    "--reasoning",
    "high",
    "--profile",
    "worker",
    "--output",
    "jsonl",
    "--resume",
    "s1",
    "--allow-tools",
    "Read,Grep",
    "--allow-tools",
    "Glob",
    "--deny-tools",
    "Bash",
    "--deny-cmd",
    "rm",
    "--deny-cmd",
    "sudo",
    "--timeout",
    "30",
    "--engine",
    "e.cjs",
    "--builtin-config",
    "b.json",
    "--config",
    "c.json",
    "--share-db",
    "--no-lock",
    "--trust-project-config",
    "--show-thinking",
    "--thinking-only",
    "--tools-only",
    "--json",
    "--force",
    "--",
    "-not-an-option",
  ]);
  assert.equal(parsed.opts.prompt, "hello");
  assert.deepEqual(parsed.opts.allowTools, ["Read", "Grep", "Glob"]);
  assert.deepEqual(parsed.opts.denyTools, ["Bash"]);
  assert.deepEqual(parsed.opts.denyCommandPatterns, ["rm", "sudo"]);
  assert.equal(parsed.opts.timeout, 30);
  assert.equal(parsed.opts.shareDb, true);
  assert.equal(parsed.opts.lock, false);
  assert.equal(parsed.opts.trustProjectConfig, true);
  assert.equal(parsed.opts.showThinking, true);
  assert.equal(parsed.opts.thinkingOnly, true);
  assert.equal(parsed.opts.toolsOnly, true);
  assert.equal(parsed.opts.json, true);
  assert.equal(parsed.opts.force, true);
  assert.deepEqual(parsed.positionals, ["run", "-not-an-option"]);
  assert.throws(() => parseArgs(["--bogus"]), /Unknown option/);

  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sandbox = makeSandboxEnv(root, { ZCODE_BASE_URL: "https://zcode.z.ai" });

  assert.equal(runCli(["--version"], sandbox.env).stdout.trim(), APP_VERSION);
  assert.match(runCli(["--help"], sandbox.env).stdout, /Usage:/);
  assert.equal(runCli(["-p", "hi", "--output", "xml"], sandbox.env).status, 1);
  assert.equal(runCli(["-p", "hi", "--reasoning", "ultra"], sandbox.env).status, 1);
  assert.equal(runCli(["-p", "hi", "--timeout", "0"], sandbox.env).status, 1);
  assert.equal(runCli(["run"], sandbox.env).status, 1);

  const cfgPath = runCli(["config", "path"], sandbox.env);
  assert.equal(cfgPath.status, 0);
  assert.equal(cfgPath.stdout.trim(), path.join(sandbox.ligongHome, "config.json"));

  const cfgInit1 = runCli(["config", "init"], sandbox.env);
  assert.equal(cfgInit1.status, 0);
  assert.match(cfgInit1.stdout, /Created config/);

  const cfgInit2 = runCli(["config", "init"], sandbox.env);
  assert.equal(cfgInit2.status, 0);
  assert.match(cfgInit2.stdout, /already exists/);

  const cfgInit3 = runCli(["config", "init", "--force"], sandbox.env);
  assert.equal(cfgInit3.status, 0);
  assert.match(cfgInit3.stdout, /Created config/);

  const cfgShow = runCli(["config", "show"], sandbox.env);
  assert.equal(cfgShow.status, 0);
  assert.equal(JSON.parse(cfgShow.stdout).mode, "plan");

  assert.equal(runCli(["config", "bogus"], sandbox.env).status, 1);

  const docJson = runCli(["doctor", "--json"], sandbox.env);
  assert.equal(docJson.status, 0);
  const docObj = JSON.parse(docJson.stdout);
  assert.equal(docObj.engineExists, true);
  assert.equal(docObj.builtinConfigExists, true);
  assert.equal(docObj.staleBaseUrl.reason, "stale_official_endpoint");

  const docText = runCli(["doctor"], sandbox.env);
  assert.equal(docText.status, 0);
  assert.match(docText.stdout, /\[OK\] engine:/);
  assert.match(docText.stdout, /\[WARN\] stale ZCODE_BASE_URL/);

  const docMissing = runCli(["doctor", "--engine", path.join(root, "missing.cjs")], sandbox.env);
  assert.equal(docMissing.status, 1);

  const modelsJson = runCli(["models", "--json"], sandbox.env);
  assert.equal(modelsJson.status, 0);
  assert.equal(JSON.parse(modelsJson.stdout).activeModel, "demo/model-x#medium");

  const modelsText = runCli(["models"], sandbox.env);
  assert.equal(modelsText.status, 0);
  assert.match(modelsText.stdout, /Active model: demo\/model-x#medium/);

  const emptyTraces = runCli(["trace", "list"], sandbox.env);
  assert.equal(emptyTraces.status, 0);
  assert.match(emptyTraces.stdout, /No traces recorded yet/);

  const stdinRun = runCli(["-p", "-", "--cwd", sandbox.workDir, "--output", "json"], sandbox.env, "from stdin");
  assert.equal(stdinRun.status, 0);
  const stdinResult = JSON.parse(stdinRun.stdout);
  assert.equal(stdinResult.ok, true);
  const sid = stdinResult.sessionId;

  const textRun = runCli(["run", "hello", "--cwd", sandbox.workDir, "--show-thinking"], sandbox.env);
  assert.equal(textRun.status, 0);
  assert.match(textRun.stdout, /^Mock reply: /);
  assert.match(textRun.stderr, /Thinking step 1/);

  const traceList = runCli(["trace", "list", "--json"], sandbox.env);
  assert.equal(traceList.status, 0);
  assert.equal(JSON.parse(traceList.stdout).length, 2);

  const sessionsList = runCli(["sessions", "list"], sandbox.env);
  assert.equal(sessionsList.status, 0);
  assert.match(sessionsList.stdout, new RegExp(sid));

  const traceShow = runCli(["trace", "show", sid], sandbox.env);
  assert.equal(traceShow.status, 0);
  assert.match(traceShow.stdout, /--- Thinking ---/);
  assert.match(traceShow.stdout, /--- Tool Calls ---/);
  assert.match(traceShow.stdout, /--- Response ---/);

  const traceThinkJson = runCli(["trace", "show", sid, "--thinking-only", "--json"], sandbox.env);
  assert.equal(traceThinkJson.status, 0);
  assert.equal(JSON.parse(traceThinkJson.stdout).reasoning, "Thinking step 1. Thinking step 2.");

  const traceToolsJson = runCli(["trace", "show", sid, "--tools-only", "--json"], sandbox.env);
  assert.equal(traceToolsJson.status, 0);
  assert.equal(JSON.parse(traceToolsJson.stdout).toolCalls.length, 1);

  const traceThinkText = runCli(["trace", "show", sid, "--thinking-only"], sandbox.env);
  assert.equal(traceThinkText.status, 0);
  assert.match(traceThinkText.stdout, /Thinking step 1/);

  const traceToolsText = runCli(["trace", "show", sid, "--tools-only"], sandbox.env);
  assert.equal(traceToolsText.status, 0);
  assert.match(traceToolsText.stdout, /Read/);

  const inspectText = runCli(["inspect", sid], sandbox.env);
  assert.equal(inspectText.status, 0);
  assert.match(inspectText.stdout, new RegExp(`Inspect ${sid}`));

  const inspectJson = runCli(["inspect", sid, "--json"], sandbox.env);
  assert.equal(inspectJson.status, 0);
  assert.equal(JSON.parse(inspectJson.stdout).sessionId, sid);

  assert.equal(runCli(["trace", "show", "missing-id"], sandbox.env).status, 1);
  assert.equal(runCli(["trace", "show"], sandbox.env).status, 1);
  assert.equal(runCli(["trace", "bogus"], sandbox.env).status, 1);
});

test("security regressions cover fail-closed missing toolName, traversal, json redaction, array providerRules, and unknown commands", async (t) => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }));

  const { evaluatePermissionRequest } = await import("../src/policy.mjs");
  assert.equal(evaluatePermissionRequest({ mode: "yolo", request: {} }).allow, false);
  assert.equal(evaluatePermissionRequest({ mode: "build", denyCommandPatterns: ["rm\\s+-rf\\s+/"], request: { toolName: "PowerShell", input: { command: ["rm", "-rf", "/"] } } }).allow, false);

  const { assertSafeSessionId, redactSecrets, TraceRecorder } = await import("../src/trace.mjs");
  assert.throws(() => assertSafeSessionId("../escape"), (err) => err.code === "INVALID_SESSION_ID");
  assert.throws(() => new TraceRecorder(path.join(root, "traces"), "a/b"), (err) => err.code === "INVALID_SESSION_ID");

  const fakeGh = "ghp_" + "1234567890abcdefghij";
  const leakedJson = `{"apiKey": "supersecretvalue123", "token": "${fakeGh}"}`;
  const redacted = redactSecrets(leakedJson);
  assert.ok(!redacted.includes("supersecretvalue123"));
  assert.ok(!redacted.includes(fakeGh));

  const circular = { label: "ok" };
  circular.self = circular;
  assert.equal(redactSecrets(circular).self, "[CIRCULAR]");

  const { readSanitizedProviderSummary } = await import("../src/paths.mjs");
  const pcPath = path.join(root, "provider_config.json");
  fs.writeFileSync(
    pcPath,
    JSON.stringify({
      config: {
        providerConfigRules: {
          providerRules: [
            { providerId: "demo", config: { displayName: "Demo Provider", enabled: true } },
            { providerId: "off", config: { enabled: false } },
          ],
        },
      },
    }),
    "utf8"
  );
  const summary = readSanitizedProviderSummary(pcPath);
  assert.equal(summary.providers[0].id, "demo");
  assert.equal(summary.providers[0].label, "Demo Provider");
  assert.equal(summary.providers[1].enabled, false);

  const { main } = await import("../src/cli.mjs");
  const badCmdCode = await main(["tarce", "list"]);
  assert.equal(badCmdCode, 1);

  const { parseArgs } = await import("../src/cli.mjs");
  assert.throws(() => parseArgs(["--mode"]));
  assert.throws(() => parseArgs(["--mode", "--output", "json"]));
  assert.deepEqual(parseArgs(["--output=json", "-p", "hi"]).opts, { output: "json", prompt: "hi" });
});

test("lint scanner catches template interpolation comments, regex ambiguity, and Rust comments", async () => {
  const { findCommentsInCode, findCommentsInRust, scanJavaScript } = await import("../scripts/lint.mjs");

  const tmpl = "const x = `hello ${fn(/* hidden */ 1)} world`;";
  assert.deepEqual(findCommentsInCode(tmpl), [{ line: 1, kind: "block-comment" }]);

  const nestedTmpl = "const x = `a ${`b ${/* nested */ 2}`} c`;";
  assert.deepEqual(findCommentsInCode(nestedTmpl), [{ line: 1, kind: "block-comment" }]);

  const regexAfterIf = "if (ok) /http:\\/\\//.test(s);";
  assert.deepEqual(findCommentsInCode(regexAfterIf), []);

  const divAfterExpr = "const r = (a + b) / 2;\nconst s = (c + d) / 3;";
  assert.deepEqual(findCommentsInCode(divAfterExpr), []);

  const forVar = "for (var i = 0; i < 3; i++) {}";
  assert.match(scanJavaScript(forVar).strippedCode, /\bvar\s+i/);

  const templateVar = "const s = `var notACodeVar = 1`;";
  assert.doesNotMatch(scanJavaScript(templateVar).strippedCode, /\bvar\s+/);

  const rsClean = 'fn f<\'a>(x: &\'a str) -> &\'a str { let _ = r#"// not a comment /* nope */"#; let _ = \'/\'; x }';
  assert.deepEqual(findCommentsInRust(rsClean), []);

  const rsComment = 'fn f() {\n  /* outer /* inner */ still outer */\n  let _ = 1; // line\n}';
  assert.deepEqual(findCommentsInRust(rsComment), [
    { line: 2, kind: "block-comment" },
    { line: 3, kind: "line-comment" },
  ]);
});

test("rust zcl-core helper parity, fallback, and supervise process cleanup", async (t) => {
  const { getNativeBackendInfo, resolveNativeBinary } = await import("../src/native.mjs");
  const { listTraces, redactSecretsBatch, summarizeTrace, summarizeTraceFromFile, readTraceEvents } = await import("../src/trace.mjs");
  const { spawn } = await import("node:child_process");

  assert.equal(resolveNativeBinary({ ZCODE_LIGONG_NO_RUST: "1" }), null);
  assert.equal(getNativeBackendInfo({ ZCODE_LIGONG_NO_RUST: "1" }).reason, "disabled_by_env");

  const info = getNativeBackendInfo();
  if (!info.enabled) return;

  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }));
  const tracesDir = path.join(root, "traces");
  fs.mkdirSync(tracesDir, { recursive: true });
  const tracePath = path.join(tracesDir, "sess_parity.jsonl");
  const lines = [
    { type: "session", sessionId: "sess_parity", mode: "plan", model: "demo/m1", prompt: "hi there", isolatedDb: true },
    { type: "thinking", delta: "alpha " },
    { type: "thinking", delta: "beta" },
    { type: "tool_start", callId: "t1", name: "Read", input: { file: "a.txt" }, ts: "2026-01-01T00:00:00.000Z" },
    { type: "tool_end", callId: "t1", name: "Read", output: "ok", status: "completed", durationMs: 7, ts: "2026-01-01T00:00:00.007Z" },
    { type: "text_delta", delta: "done" },
    { type: "turn_end", stopReason: "success", durationMs: 42, usage: { inputTokens: 12, outputTokens: 3 } },
  ];
  fs.writeFileSync(tracePath, lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");

  const rustList = listTraces(tracesDir);
  const jsList = listTraces(tracesDir, { ...process.env, ZCODE_LIGONG_NO_RUST: "1" });
  assert.deepEqual(rustList, jsList);

  const rustSummary = summarizeTraceFromFile(tracePath);
  const jsSummary = summarizeTrace(readTraceEvents(tracePath));
  assert.deepEqual(rustSummary, jsSummary);

  const secret = "sk-" + "abcdefghijklmnopqrstuvwxyz012345";
  const payload = { msg: `token=${secret}`, apiKey: "hide", nested: { safe: 1 } };
  assert.deepEqual(redactSecretsBatch(payload), redactSecrets(payload));

  const childScript = path.join(root, "parent.mjs");
  const grandScript = path.join(root, "grand.mjs");
  fs.writeFileSync(grandScript, "setInterval(() => {}, 10000);\n", "utf8");
  fs.writeFileSync(
    childScript,
    `import { spawn } from "node:child_process";\n` +
      `const g = spawn(process.execPath, [${JSON.stringify(grandScript)}], { stdio: "ignore" });\n` +
      `process.stdout.write(String(g.pid) + "\\n");\n` +
      `setInterval(() => {}, 10000);\n`,
    "utf8"
  );

  const sup = spawn(info.binary, ["supervise", "--cwd", root, "--", process.execPath, childScript], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  const grandPid = await new Promise((resolve, reject) => {
    let out = "";
    const timer = setTimeout(() => reject(new Error("timed out waiting for grandchild pid")), 5000);
    sup.stdout.on("data", (chunk) => {
      out += chunk.toString();
      const line = out.trim();
      if (/^\d+$/.test(line)) {
        clearTimeout(timer);
        resolve(Number(line));
      }
    });
    sup.on("error", reject);
  });

  const isAlive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return err?.code === "EPERM";
    }
  };
  assert.equal(isAlive(grandPid), true);
  sup.kill(process.platform === "win32" ? "SIGKILL" : "SIGTERM");
  await new Promise((resolve) => sup.once("close", resolve));
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(isAlive(grandPid), false);
});
