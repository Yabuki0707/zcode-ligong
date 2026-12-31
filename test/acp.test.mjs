import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";

import { startAcpServer } from "../src/acp.mjs";
import { APP_NAME, APP_VERSION } from "../src/constants.mjs";

function makeFakeSecret() {
  return ["sk", "abcdefghijklmnop1234"].join("-");
}

function makeFakeBearer() {
  return "Bearer " + ["tok", "1234567890ABCDEFGHIJ"].join("_");
}

function createHarness({ deps = {}, env = {} } = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const messages = [];
  const waiters = [];
  let buffer = "";

  output.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    let idx = buffer.indexOf("\n");
    while (idx !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (line) {
        const msg = JSON.parse(line);
        messages.push(msg);
        for (let i = waiters.length - 1; i >= 0; i--) {
          if (waiters[i].predicate(msg)) {
            const w = waiters.splice(i, 1)[0];
            w.resolve(msg);
          }
        }
      }
      idx = buffer.indexOf("\n");
    }
  });

  const serverPromise = startAcpServer({ input, output, env, deps });

  const send = (payload) => {
    input.write(typeof payload === "string" ? `${payload}\n` : `${JSON.stringify(payload)}\n`);
  };

  const waitFor = (predicate) => {
    const existing = messages.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve) => {
      waiters.push({ predicate, resolve });
    });
  };

  const request = async (id, method, params) => {
    const msg = { jsonrpc: "2.0", id, method };
    if (params !== undefined) msg.params = params;
    send(msg);
    return waitFor((m) => m.id === id);
  };

  const close = async () => {
    input.end();
    await serverPromise;
    return messages;
  };

  return { input, output, messages, serverPromise, send, waitFor, request, close };
}

async function runSession(lines, options = {}) {
  const harness = createHarness(options);
  for (const line of lines) {
    harness.send(line);
  }
  const messages = await harness.close();
  return { messages };
}

test("initialize returns ACP v1 capabilities, agentInfo, and auxiliary positioning metadata", async () => {
  const { messages } = await runSession([
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } },
    { jsonrpc: "2.0", method: "notifications/unknown", params: { ok: true } },
    "",
    "   ",
  ]);

  assert.equal(messages.length, 1);
  assert.deepEqual(messages[0], {
    jsonrpc: "2.0",
    id: 1,
    result: {
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: {
          image: false,
          audio: false,
          embeddedContext: true,
        },
      },
      agentInfo: {
        name: APP_NAME,
        version: APP_VERSION,
      },
      _meta: {
        role: "auxiliary",
        note: "Thin optional ACP bridge for ACP clients (e.g. acpx). Direct CLI invocation (zcl / zcode-ligong) with JSONL output and SKILL.md is the recommended approach.",
      },
    },
  });
});

test("session/new creates adapter sessionId and defaults cwd and mode", async () => {
  const calls = [];
  const { messages } = await runSession(
    [
      { jsonrpc: "2.0", id: 1, method: "session/new", params: {} },
      { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/workspace/demo" } },
      { jsonrpc: "2.0", id: 3, method: "session/new", params: { cwd: 123 } },
    ],
    {
      deps: {
        runPrompt: async (opts) => {
          calls.push(opts);
          return { exitCode: 0, result: { ok: true } };
        },
      },
    }
  );

  assert.equal(messages.length, 3);
  assert.match(messages[0].result.sessionId, /^acp_[0-9a-f]+$/);
  assert.match(messages[1].result.sessionId, /^acp_[0-9a-f]+$/);
  assert.notEqual(messages[0].result.sessionId, messages[1].result.sessionId);
  assert.equal(messages[2].error.code, -32602);
  assert.equal(calls.length, 0);
});

test("session/load validates sessionId via assertSafeSessionId and maps resumeSessionId", async () => {
  const captured = [];
  const harness = createHarness({
    deps: {
      runPrompt: async (opts) => {
        captured.push(opts);
        opts.stream.write(JSON.stringify({ type: "turn_end", sessionId: opts.resume }) + "\n");
        return { exitCode: 0, result: { ok: true, sessionId: opts.resume } };
      },
    },
  });

  const invalid1 = await harness.request(1, "session/load", { sessionId: "../escape" });
  assert.equal(invalid1.error.code, -32602);

  const invalid2 = await harness.request(2, "session/load", { sessionId: "bad/id" });
  assert.equal(invalid2.error.code, -32602);

  const invalid3 = await harness.request(3, "session/load", { sessionId: "" });
  assert.equal(invalid3.error.code, -32602);

  const loaded = await harness.request(4, "session/load", {
    sessionId: "sess_loaded-1",
    cwd: "/workspace/loaded",
  });
  assert.deepEqual(loaded.result, { sessionId: "sess_loaded-1" });

  const promptRes = await harness.request(5, "session/prompt", {
    sessionId: "sess_loaded-1",
    prompt: [{ type: "text", text: "resume please" }],
  });
  assert.deepEqual(promptRes.result, { stopReason: "end_turn" });

  await harness.close();

  assert.equal(captured.length, 1);
  assert.equal(captured[0].resume, "sess_loaded-1");
  assert.equal(captured[0].cwd, "/workspace/loaded");
  assert.equal(captured[0].cli.mode, "plan");
});

test("session/set_mode validates sessionId and modeId and passes selected mode to runPrompt", async () => {
  const captured = [];
  const harness = createHarness({
    deps: {
      runPrompt: async (opts) => {
        captured.push(opts);
        return { exitCode: 0, result: { ok: true } };
      },
    },
  });

  const created = await harness.request(1, "session/new", { cwd: "/workspace/mode" });
  const sessionId = created.result.sessionId;

  const missingSession = await harness.request(2, "session/set_mode", {
    sessionId: "acp_missing",
    modeId: "build",
  });
  assert.equal(missingSession.error.code, -32602);

  const badMode = await harness.request(3, "session/set_mode", {
    sessionId,
    modeId: "invalid_mode",
  });
  assert.equal(badMode.error.code, -32602);

  const okMode = await harness.request(4, "session/set_mode", {
    sessionId,
    modeId: "build",
  });
  assert.deepEqual(okMode.result, {});

  const promptRes = await harness.request(5, "session/prompt", {
    sessionId,
    prompt: [{ type: "text", text: "run build" }],
  });
  assert.deepEqual(promptRes.result, { stopReason: "end_turn" });

  await harness.close();

  assert.equal(captured.length, 1);
  assert.equal(captured[0].cli.mode, "build");
  assert.equal(captured[0].cli.output, "jsonl");
});

test("session/prompt streams JSONL events, handles embedded resources, redacts secrets, and maintains resumeSessionId", async () => {
  const secret = makeFakeSecret();
  const bearer = makeFakeBearer();
  const calls = [];

  const harness = createHarness({
    env: { DEMO_FLAG: "1" },
    deps: {
      runPrompt: async (opts) => {
        calls.push(opts);
        if (calls.length === 1) {
          const line1 = JSON.stringify({ type: "thinking", delta: `plan with ${secret}` });
          const line2 = JSON.stringify({ type: "text_delta", delta: `answer ${bearer}` });
          const half = Math.floor(line1.length / 2);
          opts.stream.write("not-json-noise\n");
          opts.stream.write(line1.slice(0, half));
          opts.stream.write(line1.slice(half) + "\n" + line2 + "\n");
          opts.stream.write(
            JSON.stringify({
              type: "tool_start",
              callId: "call-1",
              name: "Read",
              input: { path: "a.txt", apiKey: secret },
            }) + "\n"
          );
          opts.stream.write(
            JSON.stringify({
              type: "tool_end",
              callId: "call-1",
              name: "Read",
              status: "completed",
              output: `file contents ${secret}`,
            }) + "\n"
          );
          opts.stream.write(
            JSON.stringify({
              type: "turn_end",
              sessionId: "sess-engine-42",
              stopReason: "success",
            })
          );
          return { exitCode: 0, result: { ok: true, stopReason: "success" } };
        }
        opts.stream.write(
          JSON.stringify({
            type: "tool_end",
            callId: "call-2",
            name: "Bash",
            status: "error",
            output: `failed ${bearer}`,
          }) + "\n"
        );
        opts.stream.write(JSON.stringify({ type: "text_delta", delta: "done" }) + "\n");
        opts.stream.write(JSON.stringify({ type: "turn_end", sessionId: "sess-engine-42" }) + "\n");
        return { exitCode: 0, result: { ok: true } };
      },
    },
  });

  const created = await harness.request(1, "session/new", { cwd: "/workspace/stream" });
  const sessionId = created.result.sessionId;

  const first = await harness.request(2, "session/prompt", {
    sessionId,
    prompt: [
      { type: "text", text: "Review this file" },
      { type: "resource", resource: { uri: "file:///repo/a.txt", text: "const x = 1;" } },
    ],
  });
  assert.deepEqual(first.result, { stopReason: "end_turn" });

  const second = await harness.request(3, "session/prompt", {
    sessionId,
    prompt: [{ type: "text", text: "Follow up" }],
  });
  assert.deepEqual(second.result, { stopReason: "end_turn" });

  const messages = await harness.close();

  assert.equal(calls.length, 2);
  assert.equal(calls[0].resume, null);
  assert.equal(calls[0].cwd, "/workspace/stream");
  assert.equal(calls[0].env.DEMO_FLAG, "1");
  assert.match(calls[0].prompt, /Review this file/);
  assert.match(calls[0].prompt, /file:\/\/\/repo\/a\.txt/);
  assert.match(calls[0].prompt, /const x = 1;/);
  assert.equal(calls[1].resume, "sess-engine-42");

  const updates = messages.filter((m) => m.method === "session/update");
  assert.equal(updates.length, 6);

  assert.equal(updates[0].params.sessionId, sessionId);
  assert.equal(updates[0].params.update.sessionUpdate, "agent_thought_chunk");
  assert.equal(updates[0].params.update.content.text.includes(secret), false);
  assert.equal(updates[0].params.update.content.text.includes("[REDACTED_KEY]"), true);

  assert.equal(updates[1].params.update.sessionUpdate, "agent_message_chunk");
  assert.equal(updates[1].params.update.content.text.includes(bearer), false);
  assert.equal(updates[1].params.update.content.text.includes("Bearer [REDACTED_TOKEN]"), true);

  assert.equal(updates[2].params.update.sessionUpdate, "tool_call");
  assert.equal(updates[2].params.update.toolCallId, "call-1");
  assert.equal(updates[2].params.update.title, "Read");
  assert.equal(updates[2].params.update.status, "in_progress");
  assert.equal(updates[2].params.update.rawInput.apiKey, "[REDACTED]");

  assert.equal(updates[3].params.update.sessionUpdate, "tool_call_update");
  assert.equal(updates[3].params.update.toolCallId, "call-1");
  assert.equal(updates[3].params.update.status, "completed");
  assert.equal(updates[3].params.update.rawOutput.includes(secret), false);
  assert.equal(updates[3].params.update.rawOutput.includes("[REDACTED_KEY]"), true);

  assert.equal(updates[4].params.update.sessionUpdate, "tool_call_update");
  assert.equal(updates[4].params.update.toolCallId, "call-2");
  assert.equal(updates[4].params.update.status, "failed");
  assert.equal(updates[4].params.update.rawOutput.includes(bearer), false);
  assert.equal(updates[4].params.update.rawOutput.includes("Bearer [REDACTED_TOKEN]"), true);

  assert.equal(updates[5].params.update.sessionUpdate, "agent_message_chunk");
  assert.equal(updates[5].params.update.content.text, "done");
});

test("session/prompt maps failure, refusal, and max_tokens and redacts error messages", async () => {
  const secret = makeFakeSecret();
  let step = 0;

  const harness = createHarness({
    deps: {
      runPrompt: async () => {
        step += 1;
        if (step === 1) {
          return { exitCode: 3, result: { ok: false, error: { code: "MAX_TOKENS_EXCEEDED", message: "limit" } } };
        }
        if (step === 2) {
          return { exitCode: 2, result: { ok: false, error: { code: "PROJECT_CONFIG_REFUSED", message: "refused" } } };
        }
        if (step === 3) {
          return { exitCode: 1, result: { ok: false, error: { code: "TURN_FAILED", message: `bad ${secret}` } } };
        }
        throw new Error(`crash ${secret}`);
      },
    },
  });

  const created = await harness.request(1, "session/new", {});
  const sessionId = created.result.sessionId;

  const maxTokensRes = await harness.request(2, "session/prompt", {
    sessionId,
    prompt: [{ type: "text", text: "one" }],
  });
  assert.deepEqual(maxTokensRes.result, { stopReason: "max_tokens" });

  const refusalRes = await harness.request(3, "session/prompt", {
    sessionId,
    prompt: [{ type: "text", text: "two" }],
  });
  assert.deepEqual(refusalRes.result, { stopReason: "refusal" });

  const failRes = await harness.request(4, "session/prompt", {
    sessionId,
    prompt: [{ type: "text", text: "three" }],
  });
  assert.equal(failRes.error.code, -32603);
  assert.equal(failRes.error.message.includes(secret), false);
  assert.equal(failRes.error.message.includes("[REDACTED_KEY]"), true);

  const throwRes = await harness.request(5, "session/prompt", {
    sessionId,
    prompt: [{ type: "text", text: "four" }],
  });
  assert.equal(throwRes.error.code, -32603);
  assert.equal(throwRes.error.message.includes(secret), false);
  assert.equal(throwRes.error.message.includes("[REDACTED_KEY]"), true);

  await harness.close();
});

test("session/cancel cancels an active turn and handles idle sessions gracefully", async () => {
  let releaseTurn;
  let turnStartedResolve;
  const turnStarted = new Promise((resolve) => {
    turnStartedResolve = resolve;
  });

  const harness = createHarness({
    deps: {
      runPrompt: async ({ stream }) => {
        stream.write(JSON.stringify({ type: "text_delta", delta: "starting" }) + "\n");
        turnStartedResolve();
        await new Promise((resolve) => {
          releaseTurn = resolve;
        });
        stream.write(JSON.stringify({ type: "text_delta", delta: "should-not-emit" }) + "\n");
        return { exitCode: 0, result: { ok: true } };
      },
    },
  });

  const created = await harness.request(1, "session/new", {});
  const sessionId = created.result.sessionId;

  const idleCancel = await harness.request(2, "session/cancel", { sessionId });
  assert.deepEqual(idleCancel.result, {});

  harness.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "acp_unknown" } });

  harness.send({
    jsonrpc: "2.0",
    id: 3,
    method: "session/prompt",
    params: { sessionId, prompt: [{ type: "text", text: "long task" }] },
  });

  await turnStarted;
  harness.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
  releaseTurn();

  const promptRes = await harness.waitFor((m) => m.id === 3);
  assert.deepEqual(promptRes.result, { stopReason: "cancelled" });

  const messages = await harness.close();
  const textUpdates = messages.filter(
    (m) => m.method === "session/update" && m.params.update.sessionUpdate === "agent_message_chunk"
  );
  assert.equal(textUpdates.length, 1);
  assert.equal(textUpdates[0].params.update.content.text, "starting");
});

test("handles malformed JSON, invalid requests, unknown methods, and invalid params without stopping", async () => {
  const { messages } = await runSession([
    "{not valid json",
    JSON.stringify([1, 2, 3]),
    { jsonrpc: "2.0", id: 1, method: "does/not/exist" },
    { jsonrpc: "2.0", id: 2, method: "session/prompt", params: { sessionId: "acp_nope", prompt: [] } },
    { jsonrpc: "2.0", id: 3, method: "initialize" },
  ]);

  assert.equal(messages.length, 5);
  assert.equal(messages[0].id, null);
  assert.equal(messages[0].error.code, -32700);
  assert.equal(messages[1].error.code, -32600);
  assert.equal(messages[2].id, 1);
  assert.equal(messages[2].error.code, -32601);
  assert.equal(messages[3].id, 2);
  assert.equal(messages[3].error.code, -32602);
  assert.equal(messages[4].id, 3);
  assert.equal(messages[4].result.protocolVersion, 1);
});

test("resolves cleanly when input stream emits an error", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const serverPromise = startAcpServer({ input, output });
  input.emit("error", new Error("broken pipe"));
  await serverPromise;
});
