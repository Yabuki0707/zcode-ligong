import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";

import { APP_NAME, APP_VERSION } from "../src/constants.mjs";
import { startMcpServer } from "../src/mcp.mjs";

function makeFakeSecret() {
  return ["sk", "abcdefghijklmnop1234"].join("-");
}

function makeFakeBearer() {
  return "Bearer " + ["tok", "1234567890ABCDEFGHIJ"].join("_");
}

function createMockContext(tracesDir = "/virtual/traces") {
  return {
    cfg: {
      ligongPaths: { tracesDir },
    },
  };
}

async function runSession(lines, { deps = {}, env = {} } = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  let rawOutput = "";
  output.on("data", (chunk) => {
    rawOutput += chunk.toString("utf8");
  });

  const serverPromise = startMcpServer({ input, output, env, deps });

  for (const line of lines) {
    input.write(typeof line === "string" ? `${line}\n` : `${JSON.stringify(line)}\n`);
  }
  input.end();

  await serverPromise;

  const rawLines = rawOutput.split(/\r?\n/).filter((line) => line.length > 0);
  const messages = rawLines.map((line) => JSON.parse(line));
  return { rawOutput, rawLines, messages };
}

test("initialize returns protocol version, capabilities, serverInfo, and auxiliary instructions", async () => {
  const { messages } = await runSession([
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", method: "notifications/unknown_event", params: { ok: true } },
    "",
    "   ",
    { jsonrpc: "2.0", id: 2, method: "ping" },
  ]);

  assert.equal(messages.length, 2);

  const init = messages[0];
  assert.equal(init.jsonrpc, "2.0");
  assert.equal(init.id, 1);
  assert.equal(init.result.protocolVersion, "2024-11-05");
  assert.deepEqual(init.result.capabilities, { tools: {} });
  assert.deepEqual(init.result.serverInfo, { name: APP_NAME, version: APP_VERSION });
  assert.match(init.result.instructions, /Auxiliary optional MCP bridge/i);
  assert.match(init.result.instructions, /zcl \/ zcode-ligong/i);
  assert.match(init.result.instructions, /SKILL\.md/i);

  assert.deepEqual(messages[1], { jsonrpc: "2.0", id: 2, result: {} });
});

test("tools/list exposes the four expected tools and schemas", async () => {
  const { messages } = await runSession([{ jsonrpc: "2.0", id: "list-1", method: "tools/list" }]);

  assert.equal(messages.length, 1);
  const tools = messages[0].result.tools;
  assert.deepEqual(
    tools.map((t) => t.name),
    ["zcode_run", "zcode_resume", "zcode_inspect", "zcode_trace_list"]
  );

  const runTool = tools.find((t) => t.name === "zcode_run");
  assert.deepEqual(runTool.inputSchema.required, ["prompt"]);
  for (const key of [
    "prompt",
    "cwd",
    "mode",
    "model",
    "reasoning",
    "profile",
    "slot",
    "maxToolCalls",
    "maxTokens",
    "allowTools",
    "denyTools",
    "allowPaths",
    "denyPaths",
    "expectJson",
    "timeout",
  ]) {
    assert.ok(Object.hasOwn(runTool.inputSchema.properties, key), `missing zcode_run prop ${key}`);
  }

  const resumeTool = tools.find((t) => t.name === "zcode_resume");
  assert.deepEqual(resumeTool.inputSchema.required, ["sessionId", "prompt"]);
  for (const key of ["sessionId", "prompt", "cwd", "slot", "maxToolCalls", "maxTokens", "timeout"]) {
    assert.ok(Object.hasOwn(resumeTool.inputSchema.properties, key), `missing zcode_resume prop ${key}`);
  }

  const inspectTool = tools.find((t) => t.name === "zcode_inspect");
  assert.deepEqual(inspectTool.inputSchema.required, ["sessionId"]);
  for (const key of ["sessionId", "thinkingOnly", "toolsOnly"]) {
    assert.ok(Object.hasOwn(inspectTool.inputSchema.properties, key), `missing zcode_inspect prop ${key}`);
  }

  const listTool = tools.find((t) => t.name === "zcode_trace_list");
  assert.ok(Object.hasOwn(listTool.inputSchema.properties, "limit"));
});

test("zcode_run forwards options, isolates stdout from non-JSON stream writes, and redacts secrets", async () => {
  const captured = [];
  const secret = makeFakeSecret();
  const bearer = makeFakeBearer();

  const { rawLines, messages } = await runSession(
    [
      {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: {
          name: "zcode_run",
          arguments: {
            prompt: "audit repository",
            cwd: "/workspace/demo",
            mode: "plan",
            model: "demo/m1#high",
            reasoning: "high",
            profile: "reviewer",
            slot: "slot-a",
            maxToolCalls: 8,
            maxTokens: 4096,
            allowTools: ["Read", "Grep"],
            denyTools: ["Bash"],
            allowPaths: ["src"],
            denyPaths: [".env"],
            expectJson: true,
            timeout: 60,
          },
        },
      },
    ],
    {
      env: { TEST_ENV: "1" },
      deps: {
        runPrompt: async (opts) => {
          captured.push(opts);
          opts.stream.write("NOT VALID JSON STDOUT CONTAMINATION\n");
          opts.stream.write('{"partial":true}\n');
          return {
            exitCode: 0,
            result: {
              ok: true,
              sessionId: "sess-run-1",
              response: `Done with ${secret} and ${bearer}`,
              apiKey: "should-be-redacted",
            },
          };
        },
      },
    }
  );

  assert.equal(rawLines.length, 1);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].prompt, "audit repository");
  assert.equal(captured[0].cwd, "/workspace/demo");
  assert.equal(captured[0].resume, null);
  assert.equal(captured[0].env.TEST_ENV, "1");
  assert.deepEqual(captured[0].cli, {
    output: "json",
    showThinking: false,
    mode: "plan",
    model: "demo/m1#high",
    reasoning: "high",
    profile: "reviewer",
    slot: "slot-a",
    maxToolCalls: 8,
    maxTokens: 4096,
    allowTools: ["Read", "Grep"],
    denyTools: ["Bash"],
    allowPaths: ["src"],
    denyPaths: [".env"],
    expectJson: true,
    timeout: 60,
  });

  const res = messages[0].result;
  assert.equal(res.isError, false);
  assert.equal(res.content[0].type, "text");
  const payload = JSON.parse(res.content[0].text);
  assert.equal(payload.ok, true);
  assert.equal(payload.sessionId, "sess-run-1");
  assert.equal(payload.apiKey, "[REDACTED]");
  assert.equal(payload.response.includes(secret), false);
  assert.equal(payload.response.includes(bearer), false);
  assert.equal(payload.response.includes("[REDACTED_KEY]"), true);
  assert.equal(payload.response.includes("Bearer [REDACTED_TOKEN]"), true);
});

test("zcode_run returns isError true when runPrompt fails or throws", async () => {
  const secret = makeFakeSecret();
  const { messages } = await runSession(
    [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "zcode_run", arguments: { prompt: "fail nicely" } },
      },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "zcode_run", arguments: { prompt: "throw error" } },
      },
    ],
    {
      deps: {
        runPrompt: async ({ prompt }) => {
          if (prompt === "fail nicely") {
            return {
              exitCode: 1,
              result: {
                ok: false,
                error: { code: "TURN_FAILED", message: `bad ${secret}` },
              },
            };
          }
          const err = new Error(`boom ${secret}`);
          err.code = "ENGINE_CRASH";
          throw err;
        },
      },
    }
  );

  assert.equal(messages[0].result.isError, true);
  const failPayload = JSON.parse(messages[0].result.content[0].text);
  assert.equal(failPayload.ok, false);
  assert.equal(failPayload.error.code, "TURN_FAILED");
  assert.equal(failPayload.error.message.includes(secret), false);

  assert.equal(messages[1].result.isError, true);
  const throwPayload = JSON.parse(messages[1].result.content[0].text);
  assert.equal(throwPayload.ok, false);
  assert.equal(throwPayload.error.code, "ENGINE_CRASH");
  assert.equal(throwPayload.error.message.includes(secret), false);
});

test("zcode_resume forwards sessionId, prompt, and optional fields", async () => {
  let received = null;
  const { messages } = await runSession(
    [
      {
        jsonrpc: "2.0",
        id: 20,
        method: "tools/call",
        params: {
          name: "zcode_resume",
          arguments: {
            sessionId: "sess-existing-1",
            prompt: "continue task",
            cwd: "/workspace/demo",
            slot: "slot-b",
            maxToolCalls: 4,
            maxTokens: 2048,
            timeout: 30,
          },
        },
      },
    ],
    {
      deps: {
        runPrompt: async (opts) => {
          received = opts;
          opts.stream.write("discard me\n");
          return {
            exitCode: 0,
            result: { ok: true, sessionId: opts.resume, response: "resumed ok" },
          };
        },
      },
    }
  );

  assert.equal(received.resume, "sess-existing-1");
  assert.equal(received.prompt, "continue task");
  assert.equal(received.cwd, "/workspace/demo");
  assert.deepEqual(received.cli, {
    output: "json",
    showThinking: false,
    slot: "slot-b",
    maxToolCalls: 4,
    maxTokens: 2048,
    timeout: 30,
  });
  assert.equal(messages[0].result.isError, false);
  assert.deepEqual(JSON.parse(messages[0].result.content[0].text), {
    ok: true,
    sessionId: "sess-existing-1",
    response: "resumed ok",
  });
});

test("zcode_inspect handles full, thinkingOnly, toolsOnly, redaction, and missing trace", async () => {
  const secret = makeFakeSecret();
  const mockSummary = {
    sessionId: "sess-123",
    mode: "plan",
    reasoning: `thinking with ${secret}`,
    response: "final answer",
    toolCalls: [{ callId: "t1", name: "Read", input: { path: "a.txt" }, output: "ok" }],
    errors: [],
  };

  const { messages } = await runSession(
    [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "zcode_inspect", arguments: { sessionId: "sess-123" } },
      },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "zcode_inspect", arguments: { sessionId: "sess-123", thinkingOnly: true } },
      },
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "zcode_inspect", arguments: { sessionId: "sess-123", toolsOnly: true } },
      },
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "zcode_inspect", arguments: { sessionId: "missing-id" } },
      },
    ],
    {
      deps: {
        resolveRuntimeContext: () => createMockContext("/traces"),
        resolveTraceFile: (_dir, id) => (id === "sess-123" ? "/traces/sess-123.jsonl" : null),
        summarizeTraceFromFile: () => mockSummary,
      },
    }
  );

  assert.equal(messages[0].result.isError, false);
  const full = JSON.parse(messages[0].result.content[0].text);
  assert.equal(full.ok, true);
  assert.equal(full.sessionId, "sess-123");
  assert.equal(full.reasoning.includes(secret), false);
  assert.equal(full.reasoning.includes("[REDACTED_KEY]"), true);
  assert.equal(full.toolCalls.length, 1);

  assert.equal(messages[1].result.isError, false);
  const thinkOnly = JSON.parse(messages[1].result.content[0].text);
  assert.equal(thinkOnly.ok, true);
  assert.equal(thinkOnly.sessionId, "sess-123");
  assert.equal(thinkOnly.response, undefined);
  assert.equal(thinkOnly.reasoning.includes("[REDACTED_KEY]"), true);

  assert.equal(messages[2].result.isError, false);
  const toolsOnly = JSON.parse(messages[2].result.content[0].text);
  assert.deepEqual(toolsOnly, {
    ok: true,
    sessionId: "sess-123",
    toolCalls: mockSummary.toolCalls,
  });

  assert.equal(messages[3].result.isError, true);
  const missing = JSON.parse(messages[3].result.content[0].text);
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, "TRACE_NOT_FOUND");
});

test("zcode_trace_list respects limit and redacts secrets", async () => {
  const secret = makeFakeSecret();
  const sample = [
    { sessionId: "s1", promptPreview: `check ${secret}` },
    { sessionId: "s2", promptPreview: "second" },
    { sessionId: "s3", promptPreview: "third" },
  ];

  const { messages } = await runSession(
    [
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "zcode_trace_list" } },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "zcode_trace_list", arguments: { limit: 2 } },
      },
    ],
    {
      deps: {
        resolveRuntimeContext: () => createMockContext("/traces"),
        listTraces: () => sample,
      },
    }
  );

  const all = JSON.parse(messages[0].result.content[0].text);
  assert.equal(messages[0].result.isError, false);
  assert.equal(all.ok, true);
  assert.equal(all.total, 3);
  assert.equal(all.traces.length, 3);
  assert.equal(all.traces[0].promptPreview.includes(secret), false);
  assert.equal(all.traces[0].promptPreview.includes("[REDACTED_KEY]"), true);

  const limited = JSON.parse(messages[1].result.content[0].text);
  assert.equal(limited.total, 3);
  assert.deepEqual(
    limited.traces.map((t) => t.sessionId),
    ["s1", "s2"]
  );
});

test("handles unknown tool, unknown method, invalid params, invalid request, and malformed JSON without stopping", async () => {
  const { messages } = await runSession([
    "{not valid json",
    JSON.stringify([1, 2, 3]),
    { jsonrpc: "2.0", id: 1, method: "does/not/exist" },
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "unknown_tool", arguments: {} } },
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "zcode_run", arguments: {} } },
    { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "zcode_resume", arguments: { sessionId: "s1" } } },
    { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "zcode_trace_list", arguments: { limit: 0 } } },
    { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "zcode_run", arguments: { prompt: "x", mode: "bad" } } },
    { jsonrpc: "2.0", id: 7, method: "ping" },
  ]);

  assert.equal(messages.length, 9);
  assert.equal(messages[0].error.code, -32700);
  assert.equal(messages[0].id, null);
  assert.equal(messages[1].error.code, -32600);
  assert.equal(messages[2].id, 1);
  assert.equal(messages[2].error.code, -32601);
  assert.equal(messages[3].id, 2);
  assert.equal(messages[3].error.code, -32602);
  assert.match(messages[3].error.message, /Unknown tool/);
  assert.equal(messages[4].id, 3);
  assert.equal(messages[4].error.code, -32602);
  assert.equal(messages[5].id, 4);
  assert.equal(messages[5].error.code, -32602);
  assert.equal(messages[6].id, 5);
  assert.equal(messages[6].error.code, -32602);
  assert.equal(messages[7].id, 6);
  assert.equal(messages[7].error.code, -32602);
  assert.deepEqual(messages[8], { jsonrpc: "2.0", id: 7, result: {} });
});

test("resolves cleanly when input stream emits an error", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const serverPromise = startMcpServer({ input, output });
  input.emit("error", new Error("broken pipe"));
  await serverPromise;
});
