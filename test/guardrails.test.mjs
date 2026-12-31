import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { parseArgs, parseDurationMs } from "../src/cli.mjs";
import {
  assertSafeSlotName,
  getLigongPaths,
  resolveEffectiveConfig,
} from "../src/config.mjs";
import { formatErrorHint } from "../src/format.mjs";
import { evaluatePermissionRequest } from "../src/policy.mjs";
import { ZCodeAppServerClient } from "../src/protocol.mjs";
import { runPrompt, validateJsonOutput } from "../src/runner.mjs";
import { readTraceEvents, TraceRecorder } from "../src/trace.mjs";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, "..");
const BIN_PATH = path.join(REPO_ROOT, "bin", "zcode-ligong.mjs");

function makeTempDir(prefix = "zcl-guard-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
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

function writeCustomMockEngine(dir) {
  const enginePath = path.join(dir, "guard-mock-engine.cjs");
  const script = `
const fs = require("node:fs");
const readline = require("node:readline");

const eventLogPath = process.env.MOCK_EVENT_LOG || "";
function logEvent(entry) {
  if (!eventLogPath) return;
  fs.appendFileSync(eventLogPath, JSON.stringify({ ts: Date.now(), ...entry }) + "\\n", "utf8");
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}

let reqId = 1;
const pending = new Map();
function askClient(method, params) {
  const id = "srv-" + reqId++;
  return new Promise((resolve) => {
    pending.set(id, resolve);
    send({ id, method, params });
  });
}

const sessionTurns = new Map();
let counter = 1;

function emit(sessionId, type, payload) {
  send({ method: "session/event", params: { sessionId, type, payload } });
}

async function handleTurn(sessionId, params) {
  const turnNum = (sessionTurns.get(sessionId) || 0) + 1;
  sessionTurns.set(sessionId, turnNum);
  const content = String(params.content || "");
  logEvent({ type: "turn_start", sessionId, turnNum, content });

  if (content.includes("[tool-storm:")) {
    const m = content.match(/\\[tool-storm:(\\d+)\\]/);
    const n = Number(m[1]);
    for (let i = 1; i <= n; i++) {
      emit(sessionId, "tool_start", { toolCallId: "t" + i, toolName: "Read", input: { file_path: "src/a.txt" } });
      emit(sessionId, "tool_end", { toolCallId: "t" + i, toolName: "Read", output: "ok" });
    }
    emit(sessionId, "turn.completed", { resultType: "success", usage: { inputTokens: 10, outputTokens: 5 }, duration: 10 });
    return;
  }

  if (content.includes("[token-burst-stream]")) {
    emit(sessionId, "model.streaming", { kind: "text", delta: "hi", usage: { inputTokens: 300, outputTokens: 250 } });
    setTimeout(() => {
      emit(sessionId, "turn.completed", { resultType: "success", usage: { inputTokens: 300, outputTokens: 250 }, duration: 10 });
    }, 30);
    return;
  }

  if (content.includes("[token-burst-update]")) {
    emit(sessionId, "session.updated", { usage: { inputTokens: 100, outputTokens: 150 } });
    setTimeout(() => {
      emit(sessionId, "turn.completed", { resultType: "success", usage: { inputTokens: 100, outputTokens: 150 }, duration: 10 });
    }, 30);
    return;
  }

  if (content.includes("[token-burst-complete]")) {
    emit(sessionId, "model.streaming", { kind: "text", delta: "done" });
    emit(sessionId, "turn.completed", { resultType: "success", usage: { inputTokens: 80, outputTokens: 50 }, duration: 10 });
    return;
  }

  if (content.includes("[perm-file:")) {
    const m = content.match(/\\[perm-file:([^:]+):([^\\]]+)\\]/);
    const decision = await askClient("interaction/requestPermission", {
      sessionId,
      toolName: m[1],
      input: { file_path: m[2] },
    });
    logEvent({ type: "perm_decision", toolName: m[1], filePath: m[2], decision });
    emit(sessionId, "model.streaming", {
      kind: "text",
      delta: JSON.stringify({
        allow: decision.decision === "allow" && !Object.hasOwn(decision, "approved"),
        reason: decision.reason,
      }),
    });
    emit(sessionId, "turn.completed", { resultType: "success", usage: { inputTokens: 5, outputTokens: 5 }, duration: 5 });
    return;
  }

  if (content.includes("[json-valid]")) {
    emit(sessionId, "model.streaming", { kind: "text", delta: '{"ok":true,"items":[1,2]}' });
    emit(sessionId, "turn.completed", { resultType: "success", usage: { inputTokens: 10, outputTokens: 10 }, duration: 5 });
    return;
  }

  if (content.includes("[json-fenced]")) {
    emit(sessionId, "model.streaming", { kind: "text", delta: "\`\`\`json\\n{\\"ok\\":true}\\n\`\`\`" });
    emit(sessionId, "turn.completed", { resultType: "success", usage: { inputTokens: 10, outputTokens: 10 }, duration: 5 });
    return;
  }

  if (content.includes("[json-repair-ok]")) {
    emit(sessionId, "model.streaming", { kind: "text", delta: "Sure! Here is JSON: not valid" });
    emit(sessionId, "turn.completed", { resultType: "success", usage: { inputTokens: 12, outputTokens: 8 }, duration: 5 });
    return;
  }

  if (content.includes("[json-repair-fail]")) {
    emit(sessionId, "model.streaming", { kind: "text", delta: "definitely not json" });
    emit(sessionId, "turn.completed", { resultType: "success", usage: { inputTokens: 12, outputTokens: 8 }, duration: 5 });
    return;
  }

  if (content.includes("[json-repair-tool-exceed]")) {
    emit(sessionId, "tool_start", { toolCallId: "j1", toolName: "Read", input: { file_path: "a.txt" } });
    emit(sessionId, "tool_end", { toolCallId: "j1", toolName: "Read", output: "ok" });
    emit(sessionId, "model.streaming", { kind: "text", delta: "not json" });
    emit(sessionId, "turn.completed", { resultType: "success", usage: { inputTokens: 10, outputTokens: 5 }, duration: 5 });
    return;
  }

  if (content.includes("Return ONLY valid JSON")) {
    const mode = process.env.MOCK_REPAIR_MODE || "ok";
    if (mode === "tool-exceed") {
      emit(sessionId, "tool_start", { toolCallId: "r1", toolName: "Read", input: { file_path: "b.txt" } });
      emit(sessionId, "tool_end", { toolCallId: "r1", toolName: "Read", output: "ok" });
      emit(sessionId, "model.streaming", { kind: "text", delta: '{"repaired":true}' });
      emit(sessionId, "turn.completed", { resultType: "success", usage: { inputTokens: 5, outputTokens: 5 }, duration: 5 });
      return;
    }
    if (mode === "fail") {
      emit(sessionId, "model.streaming", { kind: "text", delta: "still not json" });
      emit(sessionId, "turn.completed", { resultType: "success", usage: { inputTokens: 8, outputTokens: 6 }, duration: 5 });
      return;
    }
    emit(sessionId, "model.streaming", { kind: "text", delta: '{"repaired":true}' });
    emit(sessionId, "turn.completed", { resultType: "success", usage: { inputTokens: 8, outputTokens: 6 }, duration: 5 });
    return;
  }

  const delayMs = Number(process.env.MOCK_DELAY_MS || "0");
  const finish = () => {
    emit(sessionId, "model.streaming", {
      kind: "text",
      delta: JSON.stringify({
        sessionId,
        db: process.env.ZCODE_SESSION_DB_PATH || null,
        dataBaseDir: process.env.ZCODE_DATA_BASE_DIR || null,
      }),
    });
    emit(sessionId, "turn.completed", { resultType: "success", usage: { inputTokens: 10, outputTokens: 5 }, duration: 10 });
  };
  if (delayMs > 0) setTimeout(finish, delayMs);
  else finish();
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id !== undefined && msg.method === undefined) {
    const fn = pending.get(String(msg.id));
    if (fn) {
      pending.delete(String(msg.id));
      fn(msg.result);
    }
    return;
  }
  const { id, method, params = {} } = msg;
  if (method === "session/create") {
    const sessionId = "guard-sess-" + process.pid + "-" + counter++;
    send({ id, result: { value: { sessionId, mode: params.mode || "plan" } } });
    return;
  }
  if (method === "session/subscribe") {
    send({ id, result: { ok: true } });
    return;
  }
  if (method === "session/send") {
    send({ id, result: { accepted: true } });
    setTimeout(() => { handleTurn(params.sessionId, params); }, 5);
    return;
  }
  if (method === "session/stop") {
    logEvent({ type: "session_stop", params });
    send({ id, result: { stopped: true } });
    return;
  }
  if (method === "session/close") {
    logEvent({ type: "session_close", params });
    send({ id, result: { closed: true } });
    return;
  }
  send({ id, result: { ok: true } });
});

send({ method: "startup/storageState", params: { phase: "ready" } });
`;
  fs.writeFileSync(enginePath, script, "utf8");
  return enginePath;
}

function makeSandboxEnv(root, enginePath, extra = {}) {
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
      ZCODE_LIGONG_ENGINE: enginePath,
      ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: builtinPath,
      ...extra,
    },
  };
}

function readEventLog(logPath) {
  if (!fs.existsSync(logPath)) return [];
  return fs
    .readFileSync(logPath, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

function runCli(args, env) {
  return spawnSync(process.execPath, [BIN_PATH, ...args], {
    env,
    encoding: "utf8",
    timeout: 15000,
  });
}

test("slots validate safe names, isolate lock and DB paths, and stay backward compatible", (t) => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  assert.equal(assertSafeSlotName("worker-1"), "worker-1");
  assert.equal(assertSafeSlotName("a.b_c-2"), "a.b_c-2");
  assert.equal(assertSafeSlotName("A".repeat(64)), "A".repeat(64));

  for (const bad of ["", "-leading", ".hidden", "a..b", "a/b", "a\\b", "has space", "A".repeat(65)]) {
    assert.throws(() => assertSafeSlotName(bad), (err) => err.code === "INVALID_SLOT", `expected reject for "${bad}"`);
  }

  const defaultPaths = getLigongPaths({ ZCODE_LIGONG_HOME: root });
  assert.equal(defaultPaths.lockFile, path.join(root, "run.lock"));
  assert.equal(defaultPaths.dbFile, path.join(root, "db", "db.sqlite"));

  const slotPaths = getLigongPaths({ ZCODE_LIGONG_HOME: root }, "alpha_1");
  assert.equal(slotPaths.lockFile, path.join(root, "locks", "alpha_1.lock"));
  assert.equal(slotPaths.dbFile, path.join(root, "db", "alpha_1.sqlite"));

  const cfgDefault = resolveEffectiveConfig({ env: { ZCODE_LIGONG_HOME: root } });
  assert.equal(cfgDefault.slot, null);
  assert.equal(cfgDefault.ligongPaths.lockFile, path.join(root, "run.lock"));

  const cfgSlot = resolveEffectiveConfig({ cli: { slot: "beta-2" }, env: { ZCODE_LIGONG_HOME: root } });
  assert.equal(cfgSlot.slot, "beta-2");
  assert.equal(cfgSlot.ligongPaths.lockFile, path.join(root, "locks", "beta-2.lock"));
  assert.equal(cfgSlot.ligongPaths.dbFile, path.join(root, "db", "beta-2.sqlite"));

  fs.writeFileSync(
    path.join(root, "config.json"),
    JSON.stringify({
      slot: "from-user",
      profiles: { p: { slot: "from-profile" } },
    }),
    "utf8"
  );
  assert.equal(resolveEffectiveConfig({ env: { ZCODE_LIGONG_HOME: root } }).slot, "from-user");
  assert.equal(resolveEffectiveConfig({ cli: { profile: "p" }, env: { ZCODE_LIGONG_HOME: root } }).slot, "from-profile");
  assert.equal(resolveEffectiveConfig({ env: { ZCODE_LIGONG_HOME: root, ZCODE_LIGONG_SLOT: "from-env" } }).slot, "from-env");
});

test("slots allow parallel isolated runs and record slot in trace and result", async (t) => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }));

  const engine = writeCustomMockEngine(root);
  const sandbox = makeSandboxEnv(root, engine, { MOCK_DELAY_MS: "80" });

  const [r1, r2] = await Promise.all([
    runPrompt({
      prompt: "slot run 1",
      cwd: sandbox.workDir,
      cli: { slot: "slot-a", output: "json" },
      env: sandbox.env,
      stream: makeMemoryStream().stream,
    }),
    runPrompt({
      prompt: "slot run 2",
      cwd: sandbox.workDir,
      cli: { slot: "slot-b", output: "json" },
      env: sandbox.env,
      stream: makeMemoryStream().stream,
    }),
  ]);

  assert.equal(r1.exitCode, 0);
  assert.equal(r2.exitCode, 0);
  assert.equal(r1.result.slot, "slot-a");
  assert.equal(r2.result.slot, "slot-b");

  const p1 = JSON.parse(r1.result.response);
  const p2 = JSON.parse(r2.result.response);
  assert.equal(p1.db, path.join(sandbox.ligongHome, "db", "slot-a.sqlite"));
  assert.equal(p2.db, path.join(sandbox.ligongHome, "db", "slot-b.sqlite"));

  const ev1 = readTraceEvents(r1.result.traceFile);
  assert.equal(ev1.find((e) => e.type === "session").slot, "slot-a");
  assert.equal(fs.existsSync(path.join(sandbox.ligongHome, "locks", "slot-a.lock")), false);
  assert.equal(fs.existsSync(path.join(sandbox.ligongHome, "locks", "slot-b.lock")), false);

  const invalidSlot = await runPrompt({
    prompt: "bad slot",
    cwd: sandbox.workDir,
    cli: { slot: "../escape", output: "json" },
    env: sandbox.env,
    stream: makeMemoryStream().stream,
  });
  assert.equal(invalidSlot.exitCode, 1);
  assert.equal(invalidSlot.result.error.code, "INVALID_SLOT");
});

test("circuit breakers enforce maxToolCalls and maxTokens with session/stop and exit code 3", async (t) => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }));

  const engine = writeCustomMockEngine(root);
  const eventLog = path.join(root, "cb.log");
  const sandbox = makeSandboxEnv(root, engine, { MOCK_EVENT_LOG: eventLog });

  const exactTools = await runPrompt({
    prompt: "[tool-storm:2]",
    cwd: sandbox.workDir,
    cli: { maxToolCalls: 2, output: "json" },
    env: sandbox.env,
    stream: makeMemoryStream().stream,
  });
  assert.equal(exactTools.exitCode, 0);
  assert.equal(exactTools.result.toolCalls.length, 2);

  const tooManyTools = await runPrompt({
    prompt: "[tool-storm:3]",
    cwd: sandbox.workDir,
    cli: { maxToolCalls: 2, output: "json" },
    env: sandbox.env,
    stream: makeMemoryStream().stream,
  });
  assert.equal(tooManyTools.exitCode, 3);
  assert.equal(tooManyTools.result.ok, false);
  assert.equal(tooManyTools.result.error.code, "MAX_TOOL_CALLS_EXCEEDED");

  const burstUpdate = await runPrompt({
    prompt: "[token-burst-update]",
    cwd: sandbox.workDir,
    cli: { maxTokens: 200, output: "json" },
    env: sandbox.env,
    stream: makeMemoryStream().stream,
  });
  assert.equal(burstUpdate.exitCode, 3);
  assert.equal(burstUpdate.result.ok, false);
  assert.equal(burstUpdate.result.error.code, "MAX_TOKENS_EXCEEDED");

  const burstStream = await runPrompt({
    prompt: "[token-burst-stream]",
    cwd: sandbox.workDir,
    cli: { maxTokens: 500, output: "json" },
    env: sandbox.env,
    stream: makeMemoryStream().stream,
  });
  assert.equal(burstStream.exitCode, 3);
  assert.equal(burstStream.result.error.code, "MAX_TOKENS_EXCEEDED");

  const burstComplete = await runPrompt({
    prompt: "[token-burst-complete]",
    cwd: sandbox.workDir,
    cli: { maxTokens: 100, output: "json" },
    env: sandbox.env,
    stream: makeMemoryStream().stream,
  });
  assert.equal(burstComplete.exitCode, 3);
  assert.equal(burstComplete.result.error.code, "MAX_TOKENS_EXCEEDED");

  const stops = readEventLog(eventLog).filter((e) => e.type === "session_stop");
  assert.equal(stops.length >= 4, true);

  assert.match(formatErrorHint({ code: "MAX_TOOL_CALLS_EXCEEDED" }), /--max-tool-calls/);
  assert.match(formatErrorHint({ code: "MAX_TOKENS_EXCEEDED" }), /--max-tokens/);
  assert.match(formatErrorHint({ code: "INVALID_JSON_OUTPUT" }), /valid JSON/i);

  assert.throws(() => resolveEffectiveConfig({ cli: { maxToolCalls: 0 }, env: { ZCODE_LIGONG_HOME: root } }));
  assert.throws(() => resolveEffectiveConfig({ cli: { maxTokens: -5 }, env: { ZCODE_LIGONG_HOME: root } }));
  assert.throws(() => resolveEffectiveConfig({ cli: { maxToolCalls: 1.5 }, env: { ZCODE_LIGONG_HOME: root } }));
});

test("policy file-path guardrails enforce deny-wins, globs, field extraction, and cwd escape fail-closed", () => {
  const cwd = path.resolve(path.join(os.tmpdir(), "zcl-proj"));

  assert.equal(
    evaluatePermissionRequest({
      mode: "build",
      cwd,
      allowPaths: ["src/**"],
      denyPaths: ["src/secrets/**"],
      request: { toolName: "Read", input: { file_path: "src/index.mjs" } },
    }).allow,
    true
  );

  assert.equal(
    evaluatePermissionRequest({
      mode: "build",
      cwd,
      allowPaths: ["src/**"],
      denyPaths: ["src/secrets/**"],
      request: { toolName: "Read", input: { file_path: "src/secrets/key.pem" } },
    }).allow,
    false
  );

  assert.equal(
    evaluatePermissionRequest({
      mode: "build",
      cwd,
      allowPaths: ["src/**"],
      request: { toolName: "Edit", input: { filePath: "README.md" } },
    }).allow,
    false
  );

  assert.equal(
    evaluatePermissionRequest({
      mode: "build",
      cwd,
      allowPaths: ["src/**"],
      request: { toolName: "Write", input: { target: "src/sub/file.js" } },
    }).allow,
    true
  );

  assert.equal(
    evaluatePermissionRequest({
      mode: "build",
      cwd,
      allowPaths: ["src/**"],
      request: { toolName: "MultiEdit", input: { files: ["src/a.js", "outside/b.js"] } },
    }).allow,
    false
  );

  assert.equal(
    evaluatePermissionRequest({
      mode: "build",
      cwd,
      allowPaths: ["src/**"],
      request: { toolName: "MultiEdit", input: { files: [{ file_path: "src/a.js" }, { path: "src/b.js" }] } },
    }).allow,
    true
  );

  assert.equal(
    evaluatePermissionRequest({
      mode: "build",
      cwd,
      allowPaths: ["src/**"],
      request: { toolName: "NotebookEdit", input: { notebook_path: "src/nb.ipynb" } },
    }).allow,
    true
  );

  assert.equal(
    evaluatePermissionRequest({
      mode: "build",
      cwd,
      allowPaths: ["src/**"],
      request: { toolName: "Glob", input: { pattern: "src/**/*.mjs" } },
    }).allow,
    true
  );

  assert.equal(
    evaluatePermissionRequest({
      mode: "build",
      cwd,
      allowPaths: ["src/**"],
      request: { toolName: "Glob", input: { pattern: "../secret/*.key" } },
    }).allow,
    false
  );

  assert.equal(
    evaluatePermissionRequest({
      mode: "build",
      cwd,
      allowPaths: ["src/**", "../other/**"],
      request: { toolName: "Read", input: { file_path: "../other/file.txt" } },
    }).allow,
    false
  );

  assert.equal(
    evaluatePermissionRequest({
      mode: "build",
      cwd,
      allowPaths: ["src/**"],
      request: { toolName: "Read", input: { file_path: "src/../src/ok.mjs" } },
    }).allow,
    true
  );

  assert.equal(
    evaluatePermissionRequest({
      mode: "build",
      cwd,
      denyPaths: ["secrets"],
      request: { toolName: "Read", input: { path: "secrets-public/info.txt" } },
    }).allow,
    true
  );

  assert.equal(
    evaluatePermissionRequest({
      mode: "build",
      cwd,
      denyPaths: ["secrets"],
      request: { toolName: "Read", input: { path: "secrets/token.txt" } },
    }).allow,
    false
  );

  assert.equal(
    evaluatePermissionRequest({
      mode: "build",
      cwd,
      denyPaths: ["**/.env*"],
      request: { toolName: "Read", input: { path: "packages/app/.env.local" } },
    }).allow,
    false
  );

  assert.equal(
    evaluatePermissionRequest({
      mode: "build",
      cwd,
      allowPaths: ["src/?.js"],
      request: { toolName: "Read", input: { path: "src/a.js" } },
    }).allow,
    true
  );

  assert.equal(
    evaluatePermissionRequest({
      mode: "build",
      cwd,
      allowPaths: ["src/?.js"],
      request: { toolName: "Read", input: { path: "src/ab.js" } },
    }).allow,
    false
  );

  assert.equal(
    evaluatePermissionRequest({
      mode: "build",
      cwd,
      allowPaths: ["src/**"],
      request: { toolName: "Read", input: {} },
    }).allow,
    false
  );
});

test("protocol and runner wire allowPaths and denyPaths into permission requests", async (t) => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }));

  const engine = writeCustomMockEngine(root);
  const sandbox = makeSandboxEnv(root, engine);

  const client = new ZCodeAppServerClient({
    enginePath: engine,
    cwd: sandbox.workDir,
    env: sandbox.env,
    mode: "build",
    allowPaths: ["src/**"],
    denyPaths: ["src/secret.env"],
  });
  client.start();
  try {
    await client.waitForStorageReady(5000);
    const created = await client.createSession({ workspacePath: sandbox.workDir, mode: "build" });
    await client.subscribe(created.sessionId);

    const okTurn = await client.sendTurn({ sessionId: created.sessionId, content: "[perm-file:Read:src/ok.mjs]", timeoutMs: 5000 });
    assert.equal(JSON.parse(okTurn.response).allow, true);

    const denyTurn = await client.sendTurn({ sessionId: created.sessionId, content: "[perm-file:Read:src/secret.env]", timeoutMs: 5000 });
    assert.equal(JSON.parse(denyTurn.response).allow, false);

    const outTurn = await client.sendTurn({ sessionId: created.sessionId, content: "[perm-file:Read:README.md]", timeoutMs: 5000 });
    assert.equal(JSON.parse(outTurn.response).allow, false);
  } finally {
    await client.stop();
  }
});

test("expect-json validates JSON, strips code fences, repairs once, and fails with INVALID_JSON_OUTPUT", async (t) => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }));

  assert.equal(validateJsonOutput('{"a":1}').valid, true);
  assert.equal(validateJsonOutput('```json\n{"a":1}\n```').valid, true);
  assert.equal(validateJsonOutput('```\n[1,2,3]\n```').valid, true);
  assert.equal(validateJsonOutput('```json {"a":1} ```').valid, true);
  assert.equal(validateJsonOutput("").valid, false);
  assert.equal(validateJsonOutput("```json\n```").valid, false);
  assert.equal(validateJsonOutput("not json").valid, false);

  const engine = writeCustomMockEngine(root);
  const logPath = path.join(root, "json.log");
  const sandbox = makeSandboxEnv(root, engine, { MOCK_EVENT_LOG: logPath });

  const valid = await runPrompt({
    prompt: "[json-valid]",
    cwd: sandbox.workDir,
    cli: { expectJson: true, output: "json" },
    env: sandbox.env,
    stream: makeMemoryStream().stream,
  });
  assert.equal(valid.exitCode, 0);
  assert.equal(valid.result.jsonValidated, true);
  assert.equal(valid.result.jsonRepaired, false);

  const fenced = await runPrompt({
    prompt: "[json-fenced]",
    cwd: sandbox.workDir,
    cli: { expectJson: true, output: "json" },
    env: sandbox.env,
    stream: makeMemoryStream().stream,
  });
  assert.equal(fenced.exitCode, 0);
  assert.equal(fenced.result.jsonValidated, true);
  assert.equal(fenced.result.jsonRepaired, false);

  const repaired = await runPrompt({
    prompt: "[json-repair-ok]",
    cwd: sandbox.workDir,
    cli: { expectJson: true, output: "json" },
    env: { ...sandbox.env, MOCK_REPAIR_MODE: "ok" },
    stream: makeMemoryStream().stream,
  });
  assert.equal(repaired.exitCode, 0);
  assert.equal(repaired.result.jsonValidated, true);
  assert.equal(repaired.result.jsonRepaired, true);
  assert.deepEqual(JSON.parse(repaired.result.response), { repaired: true });
  assert.equal(repaired.result.usage.inputTokens, 20);
  assert.equal(repaired.result.usage.outputTokens, 14);
  assert.equal(readTraceEvents(repaired.result.traceFile).some((e) => e.type === "json_repair"), true);

  const failedRepair = await runPrompt({
    prompt: "[json-repair-fail]",
    cwd: sandbox.workDir,
    cli: { expectJson: true, output: "json" },
    env: { ...sandbox.env, MOCK_REPAIR_MODE: "fail" },
    stream: makeMemoryStream().stream,
  });
  assert.equal(failedRepair.exitCode, 1);
  assert.equal(failedRepair.result.ok, false);
  assert.equal(failedRepair.result.error.code, "INVALID_JSON_OUTPUT");
  assert.equal(failedRepair.result.jsonValidated, true);
  assert.equal(failedRepair.result.jsonRepaired, true);

  const repairBreaker = await runPrompt({
    prompt: "[json-repair-tool-exceed]",
    cwd: sandbox.workDir,
    cli: { expectJson: true, maxToolCalls: 1, output: "json" },
    env: { ...sandbox.env, MOCK_REPAIR_MODE: "tool-exceed" },
    stream: makeMemoryStream().stream,
  });
  assert.equal(repairBreaker.exitCode, 3);
  assert.equal(repairBreaker.result.error.code, "MAX_TOOL_CALLS_EXCEEDED");
});

test("cli parses new flags and wires trace search and trace stats", async (t) => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  assert.equal(parseDurationMs("30m"), 30 * 60 * 1000);
  assert.equal(parseDurationMs("24h"), 24 * 60 * 60 * 1000);
  assert.equal(parseDurationMs("7d"), 7 * 24 * 60 * 60 * 1000);
  assert.equal(parseDurationMs("45s"), 45 * 1000);
  assert.throws(() => parseDurationMs("bad"), /Invalid duration/);
  assert.throws(() => parseDurationMs("0m"), /Invalid positive duration/);

  const parsed = parseArgs([
    "run",
    "-p",
    "hi",
    "--slot",
    "s1",
    "--max-tool-calls",
    "5",
    "--max-tokens",
    "1000",
    "--allow-paths",
    "src/**,test/**",
    "--deny-paths",
    "**/.env",
    "--expect-json",
  ]);
  assert.equal(parsed.opts.slot, "s1");
  assert.equal(parsed.opts.maxToolCalls, 5);
  assert.equal(parsed.opts.maxTokens, 1000);
  assert.deepEqual(parsed.opts.allowPaths, ["src/**", "test/**"]);
  assert.deepEqual(parsed.opts.denyPaths, ["**/.env"]);
  assert.equal(parsed.opts.expectJson, true);

  const engine = writeCustomMockEngine(root);
  const sandbox = makeSandboxEnv(root, engine);
  const tracesDir = path.join(sandbox.ligongHome, "traces");

  const r1 = new TraceRecorder(tracesDir, "trace-a");
  r1.record({ type: "session", sessionId: "trace-a", mode: "plan", model: "demo/alpha", profile: "reviewer", prompt: "audit auth" });
  r1.record({ type: "tool_start", callId: "c1", name: "Read", input: {} });
  r1.record({ type: "permission", toolName: "Bash", decision: "deny", reason: "blocked" });
  r1.record({ type: "turn_end", stopReason: "success", durationMs: 100, usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 40 } });
  await r1.close();

  const r2 = new TraceRecorder(tracesDir, "trace-b");
  r2.record({ type: "session", sessionId: "trace-b", mode: "build", model: "demo/beta", profile: "worker", prompt: "fix bug" });
  r2.record({ type: "tool_start", callId: "c2", name: "Edit", input: {} });
  r2.record({ type: "error", code: "FAIL", message: "boom" });
  await r2.close();

  const searchJson = runCli(["trace", "search", "--denied", "--tool", "Read", "--model", "alpha", "--status", "success", "--query", "auth", "--since", "24h", "--limit", "5", "--json"], sandbox.env);
  assert.equal(searchJson.status, 0, searchJson.stderr);
  const found = JSON.parse(searchJson.stdout);
  assert.equal(found.length, 1);
  assert.equal(found[0].sessionId, "trace-a");
  assert.equal(found[0].deniedCount, 1);

  const searchText = runCli(["trace", "search", "--query", "bug"], sandbox.env);
  assert.equal(searchText.status, 0, searchText.stderr);
  assert.match(searchText.stdout, /trace-b/);

  const statsJson = runCli(["trace", "stats", "--since", "24h", "--group-by", "profile", "--json"], sandbox.env);
  assert.equal(statsJson.status, 0, statsJson.stderr);
  const stats = JSON.parse(statsJson.stdout);
  assert.equal(stats.totalRuns, 2);
  assert.equal(stats.succeeded, 1);
  assert.equal(stats.failed, 1);
  assert.equal(stats.totalInputTokens, 100);
  assert.equal(stats.totalOutputTokens, 50);
  assert.equal(stats.totalCacheReadTokens, 40);
  assert.equal(stats.totalDenied, 1);
  assert.equal(stats.groups.length, 2);

  const statsText = runCli(["trace", "stats"], sandbox.env);
  assert.equal(statsText.status, 0, statsText.stderr);
  assert.match(statsText.stdout, /Runs:\s+2/);
  assert.match(statsText.stdout, /--- By model ---/);

  const badGroup = runCli(["trace", "stats", "--group-by", "bogus"], sandbox.env);
  assert.equal(badGroup.status, 1);

  const badLimit = runCli(["trace", "search", "--limit", "0"], sandbox.env);
  assert.equal(badLimit.status, 1);

  const badMaxTools = runCli(["run", "-p", "hi", "--max-tool-calls", "0"], sandbox.env);
  assert.equal(badMaxTools.status, 1);
});
