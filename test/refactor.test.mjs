import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { startAcpServer } from "../src/acp.mjs";
import { stripDetachFlag } from "../src/cli.mjs";
import { ZCodeAppServerClient } from "../src/protocol.mjs";
import { runPrompt } from "../src/runner.mjs";
import { classifyExecutionStatus } from "../src/shared/values.mjs";
import { extractUsageTotalTokens, mergeUsage } from "../src/shared/usage.mjs";

const MOCK_SERVER_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "mock-app-server.mjs"
);

function createSink() {
  let text = "";
  const stream = new Writable({
    write(chunk, _enc, cb) {
      text += chunk.toString("utf8");
      cb();
    },
  });
  return { stream, text: () => text };
}

test("stripDetachFlag removes --detach flag without clobbering prompt values", () => {
  assert.deepEqual(stripDetachFlag(["-p", "hello", "--detach", "--mode", "plan"]), [
    "-p",
    "hello",
    "--mode",
    "plan",
  ]);
  assert.deepEqual(stripDetachFlag(["--detach", "-p", "--detach", "--slot", "s1"]), [
    "-p",
    "--detach",
    "--slot",
    "s1",
  ]);
  assert.deepEqual(stripDetachFlag(["--detach", "--", "--detach"]), ["--", "--detach"]);
});

test("shared usage and status helpers normalize fields consistently", () => {
  assert.equal(extractUsageTotalTokens({ promptTokens: 120, completionTokens: 30 }), 150);
  assert.equal(extractUsageTotalTokens({ totalTokens: 90 }), 90);
  assert.deepEqual(
    mergeUsage({ inputTokens: 10, outputTokens: 5 }, { inputTokens: 20, outputTokens: 15 }),
    { inputTokens: 30, outputTokens: 20 }
  );
  assert.equal(classifyExecutionStatus("ok"), 1);
  assert.equal(classifyExecutionStatus("success"), 1);
  assert.equal(classifyExecutionStatus("denied"), 2);
  assert.equal(classifyExecutionStatus("error"), 2);
  assert.equal(classifyExecutionStatus("incomplete"), 0);
});

test("ACP session/cancel aborts the AbortSignal passed to runPrompt", async () => {
  let capturedSignal = null;
  let startedResolve;
  const started = new Promise((resolve) => {
    startedResolve = resolve;
  });

  const input = new PassThrough();
  const output = new PassThrough();
  const messages = [];
  let buf = "";
  output.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let idx = buf.indexOf("\n");
    while (idx !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line) messages.push(JSON.parse(line));
      idx = buf.indexOf("\n");
    }
  });

  const server = startAcpServer({
    input,
    output,
    deps: {
      runPrompt: async ({ signal }) => {
        capturedSignal = signal;
        startedResolve();
        await new Promise((resolve) => {
          if (signal.aborted) return resolve();
          signal.addEventListener("abort", resolve, { once: true });
        });
        return { exitCode: 1, result: { ok: false, error: { code: "TURN_CANCELLED", message: "cancelled" } } };
      },
    },
  });

  input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/new", params: {} }) + "\n");
  await new Promise((resolve) => setTimeout(resolve, 20));
  const sessionId = messages.find((m) => m.id === 1).result.sessionId;

  input.write(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "session/prompt",
      params: { sessionId, prompt: [{ type: "text", text: "wait" }] },
    }) + "\n"
  );
  await started;
  assert.equal(capturedSignal.aborted, false);

  input.write(JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } }) + "\n");
  input.end();
  await server;

  assert.equal(capturedSignal.aborted, true);
  assert.deepEqual(messages.find((m) => m.id === 2).result, { stopReason: "cancelled" });
});

test("ZCodeAppServerClient.sendTurn honors AbortSignal and cancels immediately", async () => {
  const controller = new AbortController();
  const client = new ZCodeAppServerClient({
    enginePath: MOCK_SERVER_PATH,
    cwd: os.tmpdir(),
    env: { ...process.env },
    mode: "plan",
  });
  client.start();
  try {
    await client.waitForStorageReady(5000);
    const { sessionId } = await client.createSession({
      workspacePath: os.tmpdir(),
      mode: "plan",
    });
    await client.subscribe(sessionId);
    controller.abort();
    const res = await client.sendTurn({
      sessionId,
      content: "hello",
      timeoutMs: 5000,
      signal: controller.signal,
    });
    assert.equal(res.ok, false);
    assert.equal(res.error.code, "TURN_CANCELLED");
    assert.equal(res.stopReason, "cancelled");
  } finally {
    await client.stop();
  }
});

test("runPrompt aborts on MAX_COST_EXCEEDED before running gate command", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zcl-cost-gate-"));
  const ligongHome = path.join(tmpDir, "home");
  const mainHome = path.join(tmpDir, "main");
  const workDir = path.join(tmpDir, "work");
  const builtinPath = path.join(tmpDir, "zcode-builtin.json");
  const pricingPath = path.join(tmpDir, "pricing.json");
  const markerFile = path.join(tmpDir, "gate-ran.txt");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(path.join(mainHome, "v2"), { recursive: true });
  fs.writeFileSync(builtinPath, "{}", "utf8");
  fs.writeFileSync(
    pricingPath,
    JSON.stringify({ "demo/model": { inputPerM: 1000, outputPerM: 1000 } }),
    "utf8"
  );
  const sink = createSink();
  const gateCmd = `node -e "require('node:fs').writeFileSync(${JSON.stringify(markerFile)}, 'ran')"`;

  try {
    const out = await runPrompt({
      prompt: "hello",
      cwd: workDir,
      cli: {
        engine: MOCK_SERVER_PATH,
        builtinConfig: builtinPath,
        model: "demo/model",
        output: "json",
        pricing: pricingPath,
        maxCostUsd: 0.0001,
        gate: gateCmd,
        lock: false,
      },
      env: {
        ...process.env,
        ZCODE_LIGONG_HOME: ligongHome,
        ZCODE_MAIN_HOME: mainHome,
        ZCODE_LIGONG_NO_RUST: "1",
      },
      stream: sink.stream,
    });
    assert.equal(out.exitCode, 3);
    assert.equal(out.result.error.code, "MAX_COST_EXCEEDED");
    assert.equal(fs.existsSync(markerFile), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
